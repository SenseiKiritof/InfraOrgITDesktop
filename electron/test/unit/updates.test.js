const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const { test } = require("node:test");
const {
  archiveName,
  assetTarget,
  checkForUpdates,
  compareVersions,
  downloadFile,
  installPlan,
  manifestChecksum,
  parseChecksum,
  parseManifest,
  verifyChecksum,
  verifyManifestSignature,
} = require("../../updates");

function release(version, overrides = {}) {
  const target = "osx-arm64";
  const name = `InfraOrgIT-Desktop-${version}-${target}.zip`;
  return {
    tag_name: `v${version}`,
    html_url: `https://github.com/SenseiKiritof/InfraOrgITDesktop/releases/tag/v${version}`,
    body: "Note",
    published_at: "2026-11-17T10:00:00Z",
    assets: [
      {
        name,
        browser_download_url: `https://example.test/${name}`,
        size: 10,
      },
      {
        name: `${name}.sha256`,
        browser_download_url: `https://example.test/${name}.sha256`,
      },
      {
        name: "checksums.txt",
        browser_download_url: "https://example.test/checksums.txt",
      },
      {
        name: "checksums.txt.sig",
        browser_download_url: "https://example.test/checksums.txt.sig",
      },
    ],
    ...overrides,
  };
}

function fakeFetch(payload, status = 200) {
  return async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  });
}

test("compareVersions handles tags and ordering", () => {
  assert.equal(compareVersions("v0.3.1", "0.3.1"), 0);
  assert.equal(compareVersions("0.4.0", "0.3.9"), 1);
  assert.equal(compareVersions("0.3.0", "0.3.1"), -1);
  assert.equal(compareVersions("nope", "0.3.1"), null);
});

test("assetTarget picks the published package", () => {
  assert.equal(assetTarget("darwin", "arm64"), "osx-arm64");
  assert.equal(assetTarget("darwin", "x64"), "osx-x64");
  assert.equal(assetTarget("win32", "x64"), "win-x64");
  assert.equal(assetTarget("linux", "x64"), "linux-x64");
  assert.equal(assetTarget("linux", "arm64"), null);
  assert.equal(
    archiveName("0.4.0", "linux-x64"),
    "InfraOrgIT-Desktop-0.4.0-linux-x64.tar.gz",
  );
});

test("checkForUpdates reports a newer release with archive and signed manifest", async () => {
  const result = await checkForUpdates({
    currentVersion: "0.3.1",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: fakeFetch(release("0.4.0")),
  });
  assert.equal(result.status, "update");
  assert.equal(result.latestVersion, "0.4.0");
  assert.equal(result.archive.name, "InfraOrgIT-Desktop-0.4.0-osx-arm64.zip");
  assert.equal(result.manifest.name, "checksums.txt");
  assert.equal(result.signature.name, "checksums.txt.sig");
});

test("checkForUpdates refuses a release without a signed manifest", async () => {
  const unsigned = release("0.4.0");
  unsigned.assets = unsigned.assets.filter(
    (asset) => !asset.name.startsWith("checksums.txt"),
  );
  const result = await checkForUpdates({
    currentVersion: "0.3.1",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: fakeFetch(unsigned),
  });
  assert.equal(result.status, "error");
  assert.match(result.message, /manifest firmato/);
  assert.equal(result.archive, undefined);
});

test("checkForUpdates keeps the current install", async () => {
  const result = await checkForUpdates({
    currentVersion: "0.4.0",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: fakeFetch(release("0.4.0")),
  });
  assert.equal(result.status, "current");
  assert.equal(result.archive, undefined);
});

test("checkForUpdates survives missing assets and HTTP errors", async () => {
  const missing = await checkForUpdates({
    currentVersion: "0.3.1",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: fakeFetch(release("0.4.0", { assets: [] })),
  });
  assert.equal(missing.status, "error");
  assert.match(missing.message, /non contiene/);

  const notFound = await checkForUpdates({
    currentVersion: "0.3.1",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: fakeFetch({}, 404),
  });
  assert.equal(notFound.status, "error");
  assert.match(notFound.message, /Nessuna release/);

  const limited = await checkForUpdates({
    currentVersion: "0.3.1",
    platform: "darwin",
    arch: "arm64",
    fetchImpl: fakeFetch({}, 403),
  });
  assert.equal(limited.status, "error");
  assert.match(limited.message, /Limite/);
});

test("checksum parsing and verification", async () => {  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "infraorgit-checksum-"));
  const file = path.join(dir, "package.zip");
  fs.writeFileSync(file, "payload");
  const hash = crypto.createHash("sha256").update("payload").digest("hex");
  assert.equal(parseChecksum(`${hash}  package.zip`), hash);
  assert.equal(parseChecksum("invalid"), null);
  await verifyChecksum(file, `${hash}  package.zip`);
  await assert.rejects(
    () => verifyChecksum(file, `${"0".repeat(64)}  package.zip`),
    /checksum/,
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

function streamingResponse(chunks, headers = {}) {
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers });
}

function downloadDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "infraorgit-download-"));
}

test("downloadFile streams with content-length progress up to 100%", async () => {
  const dir = downloadDir();
  const file = path.join(dir, "package.zip");
  const payload = Buffer.alloc(8192, 5);
  const events = [];
  await downloadFile("https://example.test/package.zip", file, {
    fetchImpl: async () =>
      streamingResponse([payload.subarray(0, 4096), payload.subarray(4096)], {
        "content-length": String(payload.length),
      }),
    onProgress: (event) => events.push(event),
  });
  assert.deepEqual(fs.readFileSync(file), payload);
  assert.ok(events.length >= 2, "the download must report progress");
  for (let index = 1; index < events.length; index += 1)
    assert.ok(events[index].received >= events[index - 1].received);
  const last = events.at(-1);
  assert.equal(last.received, payload.length);
  assert.equal(last.total, payload.length);
  assert.equal(last.percent, 100);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("downloadFile uses totalBytes and reports null percent without a size", async () => {
  const dir = downloadDir();
  const file = path.join(dir, "package.zip");
  const payload = Buffer.alloc(1024, 1);
  const sized = [];
  await downloadFile("https://example.test/package.zip", file, {
    totalBytes: payload.length * 2,
    fetchImpl: async () => streamingResponse([payload]),
    onProgress: (event) => sized.push(event),
  });
  assert.equal(sized.at(-1).total, payload.length * 2);
  assert.equal(sized.at(-1).percent, 50);

  const unsized = [];
  await downloadFile("https://example.test/package.zip", file, {
    fetchImpl: async () => streamingResponse([payload]),
    onProgress: (event) => unsized.push(event),
  });
  assert.equal(unsized.at(-1).total, null);
  assert.equal(unsized.at(-1).percent, null);
  assert.deepEqual(fs.readFileSync(file), payload);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("downloadFile falls back to arrayBuffer and cleans up a failed stream", async () => {
  const dir = downloadDir();
  const file = path.join(dir, "package.zip");
  await downloadFile("https://example.test/package.zip", file, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => Buffer.from("payload"),
    }),
  });
  assert.equal(fs.readFileSync(file, "utf8"), "payload");

  const broken = new ReadableStream({
    start(controller) {
      controller.enqueue(Buffer.alloc(16, 1));
      controller.error(new Error("rete interrotta"));
    },
  });
  await assert.rejects(
    () =>
      downloadFile("https://example.test/package.zip", file, {
        fetchImpl: async () => new Response(broken, { status: 200 }),
      }),
    /rete interrotta/,
  );
  assert.equal(fs.existsSync(file), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("signed manifest verification and archive lookup", () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 3072,
  });
  const hash = "a".repeat(64);
  const name = "InfraOrgIT-Desktop-0.4.0-osx-arm64.zip";
  const manifest = `${hash}  ${name}\n`;
  const signature = crypto.sign("sha256", Buffer.from(manifest), privateKey);
  assert.equal(verifyManifestSignature(manifest, signature, publicKey), true);
  assert.equal(
    verifyManifestSignature(`${manifest}\n`, signature, publicKey),
    false,
  );
  assert.equal(verifyManifestSignature(manifest, Buffer.alloc(0), publicKey), false);
  assert.equal(manifestChecksum(manifest, name), hash);
  assert.equal(manifestChecksum(manifest, "other.zip"), null);
  assert.equal(parseManifest(`b${"0".repeat(63)} *${name}`).get(name), `b${"0".repeat(63)}`);
});

test("embedded update public key is RSA-3072", () => {
  const key = crypto.createPublicKey(
    fs.readFileSync(path.join(__dirname, "../../update-public.pem")),
  );
  assert.equal(key.asymmetricKeyType, "rsa");
  assert.equal(key.asymmetricKeyDetails.modulusLength, 3072);
});

test("installPlan waits for the app and replaces the bundle", () => {
  const mac = installPlan({
    platform: "darwin",
    archivePath: "/tmp/pkg.zip",
    appRoot: "/Users/test/Applications/InfraOrgIT.app",
    pid: 123,
  });
  assert.equal(mac.command, "/bin/sh");
  assert.match(mac.script, /kill -0 123/);
  assert.match(mac.script, /sleep 1/);
  assert.match(mac.script, /ditto -x -k/);
  assert.match(mac.script, /InfraOrgIT\.app\.new/);
  assert.match(mac.script, /InfraOrgIT\.app\.old/);
  assert.match(mac.script, /open/);
  assert.ok(
    mac.script.indexOf("ditto -x -k") <
      mac.script.indexOf('mv \'/Users/test/Applications/InfraOrgIT.app\''),
    "extraction must finish before the live bundle is moved",
  );

  const linux = installPlan({
    platform: "linux",
    archivePath: "/tmp/pkg.tar.gz",
    appRoot: "/opt/InfraOrgIT",
    pid: 0,
    relaunch: false,
  });
  assert.match(linux.script, /tar -xzf/);
  assert.match(linux.script, /InfraOrgIT\.new/);
  assert.doesNotMatch(linux.script, /nohup/);

  const win = installPlan({
    platform: "win32",
    archivePath: "C:\\Temp\\pkg.zip",
    appRoot: "C:\\Apps\\InfraOrgIT-win32-x64",
    pid: 0,
  });
  assert.equal(win.command, "powershell.exe");
  assert.match(win.script, /Expand-Archive/);
  assert.match(win.script, /Move-Item/);
});

test(
  "installPlan script replaces a macOS bundle",
  { skip: process.platform !== "darwin" },
  () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "infraorgit-install-"));
    const sourceApp = path.join(dir, "source", "InfraOrgIT.app");
    const targetApp = path.join(dir, "target", "InfraOrgIT.app");
    fs.mkdirSync(sourceApp, { recursive: true });
    fs.mkdirSync(targetApp, { recursive: true });
    fs.writeFileSync(path.join(sourceApp, "marker.txt"), "new");
    fs.writeFileSync(path.join(targetApp, "marker.txt"), "old");
    const archive = path.join(dir, "package.zip");
    execFileSync("ditto", [
      "-c",
      "-k",
      "--keepParent",
      sourceApp,
      archive,
    ]);

    const plan = installPlan({
      platform: "darwin",
      archivePath: archive,
      appRoot: targetApp,
      pid: 0,
      relaunch: false,
      tempDir: path.join(dir, "extract"),
    });
    const script = path.join(dir, "install.sh");
    fs.writeFileSync(script, plan.script, { mode: 0o755 });
    const run = spawnSync("/bin/sh", [script], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(path.join(targetApp, "marker.txt"), "utf8"), "new");
    fs.rmSync(dir, { recursive: true, force: true });
  },
);
