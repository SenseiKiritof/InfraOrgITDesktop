const test = require("node:test");
const assert = require("node:assert/strict");

const { pickIdentity } = require("../../scripts/sign-mac");

const OUTPUT = `
  1) FA4FC08D1C14677E6F200DFB1A33B5CB4A90F3C4 "Apple Development: tonifede98@gmail.com (QZ26H5W7FB)"
  2) 8ABCC229410610C87DF35897A5BCC0C07AFC7E85 "Developer ID Application: Federico Toni (66UQHJT3QR)"
     2 valid identities found
`;

test("pickIdentity prefers Developer ID Application over Apple Development", () => {
  assert.equal(
    pickIdentity(OUTPUT),
    "Developer ID Application: Federico Toni (66UQHJT3QR)",
  );
});

test("pickIdentity falls back to Apple Development", () => {
  const output = `  1) FA4FC08D "Apple Development: tonifede98@gmail.com (QZ26H5W7FB)"`;
  assert.equal(
    pickIdentity(output),
    "Apple Development: tonifede98@gmail.com (QZ26H5W7FB)",
  );
});

test("pickIdentity returns null without a usable identity", () => {
  assert.equal(pickIdentity("     0 valid identities found"), null);
  assert.equal(pickIdentity(""), null);
  assert.equal(pickIdentity(null), null);
});

test("pickIdentity ignores localhost and unrelated identities", () => {
  const output = `
  1) 8ABCC229410610C87DF35897A5BCC0C07AFC7E85 "localhost"
     1 valid identities found
`;
  assert.equal(pickIdentity(output), null);
});
