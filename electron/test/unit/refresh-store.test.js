const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { RefreshTokenStore } = require("../../auth/refresh-store");

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "infraorgit-auth-"));
}

function encode(value) {
  return Buffer.from(`enc:${Buffer.from(value, "utf8").toString("base64")}`);
}

function fakeSafeStorage(backend = "keychain", { shouldReEncrypt = false } = {}) {
  return {
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => backend,
    encryptStringAsync: async (value) => encode(value),
    decryptStringAsync: async (buffer) => {
      const value = buffer.toString("utf8");
      if (!value.startsWith("enc:")) throw new Error("bad ciphertext");
      return {
        shouldReEncrypt,
        result: Buffer.from(value.slice(4), "base64").toString("utf8"),
      };
    },
  };
}

const logger = { warn: () => {} };

async function openStore(options) {
  const store = new RefreshTokenStore(options);
  await store.initialize();
  await store.load();
  return store;
}

test("refresh token store persists only encrypted refresh tokens", async () => {
  const directory = tempDir();
  const file = path.join(directory, "desktop-auth.bin");
  const safeStorage = fakeSafeStorage();
  const store = await openStore({ file, safeStorage, logger });
  assert.equal(store.set("https://infra.example.com", "refresh-1"), true);
  assert.equal(store.set("https://other.example.com", "refresh-2"), true);
  await store.writing;

  const raw = fs.readFileSync(file, "utf8");
  assert.ok(!raw.includes("refresh-1"));
  assert.ok(!raw.includes("refresh-2"));
  if (process.platform !== "win32")
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const reloaded = await openStore({ file, safeStorage, logger });
  assert.equal(reloaded.get("https://infra.example.com"), "refresh-1");
  assert.equal(reloaded.get("https://other.example.com"), "refresh-2");
  assert.equal(reloaded.get("https://missing.example.com"), null);

  reloaded.delete("https://infra.example.com");
  await reloaded.writing;
  const afterDelete = await openStore({ file, safeStorage, logger });
  assert.equal(afterDelete.get("https://infra.example.com"), null);
  assert.equal(afterDelete.get("https://other.example.com"), "refresh-2");
  fs.rmSync(directory, { recursive: true, force: true });
});

test("refresh token store keeps the session in memory when the OS store is unavailable", async () => {
  const directory = tempDir();
  const file = path.join(directory, "desktop-auth.bin");
  const store = await openStore({
    file,
    safeStorage: fakeSafeStorage("basic_text"),
    logger,
  });
  assert.equal(store.set("https://infra.example.com", "refresh-1"), true);
  assert.equal(store.get("https://infra.example.com"), "refresh-1");
  await store.writing;
  assert.equal(fs.existsSync(file), false);
  fs.rmSync(directory, { recursive: true, force: true });
});

test("refresh token store survives a damaged archive without crashing", async () => {
  const directory = tempDir();
  const file = path.join(directory, "desktop-auth.bin");
  fs.writeFileSync(file, "not encrypted");
  const store = await openStore({
    file,
    safeStorage: fakeSafeStorage(),
    logger,
  });
  assert.equal(store.get("https://infra.example.com"), null);
  assert.equal(store.set("https://infra.example.com", "refresh-1"), true);
  await store.writing;
  fs.rmSync(directory, { recursive: true, force: true });
});

test("refresh token store ignores invalid tokens and non-http keys", async () => {
  const directory = tempDir();
  const file = path.join(directory, "desktop-auth.bin");
  const safeStorage = fakeSafeStorage();
  const payload = JSON.stringify({
    version: 1,
    tokens: {
      "file:///tmp/evil": "refresh-evil",
      "https://infra.example.com": "",
      "https://valid.example.com": "refresh-valid",
    },
  });
  fs.writeFileSync(file, encode(payload));
  const store = await openStore({ file, safeStorage, logger });
  assert.equal(store.get("file:///tmp/evil"), null);
  assert.equal(store.get("https://infra.example.com"), null);
  assert.equal(store.get("https://valid.example.com"), "refresh-valid");
  fs.rmSync(directory, { recursive: true, force: true });
});

test("refresh token store writes in call order even when encryption resolves out of order", async () => {
  const directory = tempDir();
  const file = path.join(directory, "desktop-auth.bin");
  const safeStorage = fakeSafeStorage();
  let calls = 0;
  safeStorage.encryptStringAsync = (value) => {
    const delay = calls++ === 0 ? 30 : 0;
    return new Promise((resolve) => setTimeout(() => resolve(encode(value)), delay));
  };
  const store = await openStore({ file, safeStorage, logger });
  store.set("https://a.example.com", "refresh-a");
  store.set("https://b.example.com", "refresh-b");
  await store.writing;
  // The slow first encryption must not land after the fast second one: wait
  // for it explicitly so a missing write queue shows up as a stale file
  // instead of a passing assertion.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.ok(
    !fs.existsSync(`${file}.${process.pid}.tmp`),
    "nessuna scrittura deve restare in sospeso",
  );

  const reloaded = await openStore({ file, safeStorage: fakeSafeStorage(), logger });
  assert.equal(reloaded.get("https://a.example.com"), "refresh-a");
  assert.equal(reloaded.get("https://b.example.com"), "refresh-b");
  fs.rmSync(directory, { recursive: true, force: true });
});

test("refresh token store rewrites the archive when safeStorage asks to re-encrypt", async () => {
  const directory = tempDir();
  const file = path.join(directory, "desktop-auth.bin");
  const payload = JSON.stringify({
    version: 1,
    tokens: { "https://infra.example.com": "refresh-1" },
  });
  fs.writeFileSync(file, encode(payload));
  const safeStorage = fakeSafeStorage("keychain", { shouldReEncrypt: true });
  let writes = 0;
  const encrypt = safeStorage.encryptStringAsync;
  safeStorage.encryptStringAsync = async (value) => {
    writes += 1;
    return encrypt(value);
  };
  const store = await openStore({ file, safeStorage, logger });
  await store.writing;
  assert.equal(writes, 1);
  assert.equal(store.get("https://infra.example.com"), "refresh-1");
  fs.rmSync(directory, { recursive: true, force: true });
});
