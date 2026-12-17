const { test } = require("node:test");
const assert = require("node:assert/strict");
const { isAbortError, safeUrl } = require("../../shell/view-recovery");

test("safeUrl keeps origin and path, drops query and hash", () => {
  assert.equal(
    safeUrl("https://localhost:8443/realms/infraorgit/auth?state=abc#frag"),
    "https://localhost:8443/realms/infraorgit/auth",
  );
  assert.equal(safeUrl("not a url"), "");
});

test("isAbortError recognises ERR_ABORTED navigation rejections only", () => {
  assert.equal(isAbortError(new Error("ERR_ABORTED (-3) loading 'https://x'")), true);
  assert.equal(isAbortError("ERR_ABORTED (-3) loading 'https://x'"), true);
  assert.equal(
    isAbortError(new Error("ERR_CONNECTION_REFUSED (-102) loading 'https://x'")),
    false,
  );
  assert.equal(isAbortError(null), false);
});
