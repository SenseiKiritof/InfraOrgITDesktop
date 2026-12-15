const test = require("node:test");
const assert = require("node:assert/strict");

const {
  reconcileCredentialVersions,
} = require("../../shell/credential-rotation");

function fakeVault(entries) {
  const store = new Map(entries.map((entry) => [entry.credentialId, entry]));
  return {
    get: (_url, id) => store.get(id) || null,
    remove: (_url, id) => store.delete(id),
    has: (id) => store.has(id),
    list: () => [...store.values()],
  };
}

const instance = "https://infra.example.com";

test("removes and flags a credential whose version changed", () => {
  const vault = fakeVault([{ credentialId: 7, version: 2 }]);

  const { items, changedIds } = reconcileCredentialVersions(vault, instance, [
    { id: 7, name: "deploy", version: 3 },
    { id: 8, name: "other", version: 1 },
  ]);

  assert.deepEqual(changedIds, [7]);
  assert.deepEqual(
    items.map((item) => ({
      id: item.id,
      cached: item.cached,
      versionChanged: item.versionChanged,
    })),
    [
      { id: 7, cached: false, versionChanged: true },
      { id: 8, cached: false, versionChanged: false },
    ],
  );
  assert.equal(vault.has(7), false);
});

test("keeps a cached credential whose version matches", () => {
  const vault = fakeVault([{ credentialId: 7, version: 3 }]);

  const { items, changedIds } = reconcileCredentialVersions(vault, instance, [
    { id: 7, version: 3 },
  ]);

  assert.deepEqual(changedIds, []);
  assert.equal(items[0].cached, true);
  assert.equal(items[0].versionChanged, false);
  assert.equal(vault.has(7), true);
});

test("treats a missing version on either side as unknown, not changed", () => {
  const vault = fakeVault([
    { credentialId: 1, version: 0 },
    { credentialId: 2, version: 4 },
  ]);

  const { items, changedIds } = reconcileCredentialVersions(vault, instance, [
    { id: 1, version: 9 },
    { id: 2, version: 0 },
  ]);

  assert.deepEqual(changedIds, []);
  assert.equal(items.every((item) => !item.versionChanged), true);
  assert.equal(items.every((item) => item.cached), true);
  assert.equal(vault.has(1), true);
  assert.equal(vault.has(2), true);
});

test("keeps an offline list unchanged when there is no vault", () => {
  const { items, changedIds } = reconcileCredentialVersions(null, instance, [
    { id: 5, version: 2 },
  ]);

  assert.deepEqual(changedIds, []);
  assert.deepEqual(items, [
    { id: 5, version: 2, cached: false, versionChanged: false },
  ]);
});
