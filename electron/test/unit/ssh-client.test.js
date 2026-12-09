const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const {
  connectTarget,
  downloadFile,
  fingerprintOf,
  listDirectory,
  normalizeFingerprint,
  openShell,
  remoteJoin,
  runCommand,
  tmuxCommand,
  tmuxSessionName,
  uploadFile,
  verifyHostKey,
} = require("../../ssh-client");

const key = Buffer.from("host-key-bytes");
const fingerprint = fingerprintOf(key);

test("host key fingerprints accept the OpenSSH and SSH.NET forms", () => {
  assert.equal(normalizeFingerprint(`SHA256:${fingerprint}`), fingerprint);
  assert.equal(normalizeFingerprint(`${fingerprint}===`), fingerprint);
  assert.equal(verifyHostKey(`SHA256:${fingerprint}`, key), true);
  assert.equal(verifyHostKey(fingerprint, key), true);
  assert.equal(verifyHostKey("SHA256:wrong", key), false);
  assert.equal(verifyHostKey(null, key), true);
});

test("jump chain is connected nearest-first through forwardOut", async () => {
  const forwarded = [];
  class FakeClient {
    constructor() {
      this.handlers = {};
    }
    once(name, handler) {
      this.handlers[name] = handler;
      return this;
    }
    connect(options) {
      this.options = options;
      queueMicrotask(() => this.handlers.ready?.());
    }
    forwardOut(source, sourcePort, host, port, callback) {
      forwarded.push({ host, port });
      callback(null, { host, port });
    }
    end() {}
  }

  const target = {
    host: "10.0.0.10",
    port: 22,
    username: "deploy",
    hostKeyFingerprint: null,
    jumps: [
      { host: "10.0.0.5", port: 2222, username: "bastion" },
      { host: "10.0.0.6", port: 22, username: "second" },
    ],
  };
  const connection = await connectTarget(target, FakeClient);
  assert.ok(connection.client);
  assert.deepEqual(forwarded, [
    { host: "10.0.0.6", port: 22 },
    { host: "10.0.0.10", port: 22 },
  ]);
  connection.dispose();
});

test("downloaded credentials authenticate only the target hop", async () => {
  const clients = [];
  class FakeClient {
    constructor() {
      this.handlers = {};
      clients.push(this);
    }
    once(name, handler) {
      this.handlers[name] = handler;
      return this;
    }
    connect(options) {
      this.options = options;
      queueMicrotask(() => this.handlers.ready?.());
    }
    forwardOut(_source, _sourcePort, _host, _port, callback) {
      callback(null, {});
    }
    end() {}
  }

  const target = {
    host: "10.0.0.10",
    port: 22,
    username: "deploy",
    hostKeyFingerprint: null,
    jumps: [{ host: "10.0.0.5", port: 22, username: "bastion" }],
    credential: {
      authType: "PrivateKey",
      secret: "PRIVATE-KEY",
      passphrase: "passphrase",
    },
  };
  const connection = await connectTarget(target, FakeClient);
  assert.equal(clients[0].options.password, undefined);
  assert.equal(clients[0].options.privateKey, undefined);
  assert.equal(clients[1].options.privateKey, "PRIVATE-KEY");
  assert.equal(clients[1].options.passphrase, "passphrase");
  assert.equal(clients[1].options.agent, undefined);
  connection.dispose();

  clients.length = 0;
  const passwordTarget = {
    ...target,
    credential: { authType: "Password", secret: "s3cret" },
  };
  const passwordConnection = await connectTarget(passwordTarget, FakeClient);
  assert.equal(clients[1].options.password, "s3cret");
  passwordConnection.dispose();
});

test("sftp transfer reports byte progress", async () => {
  const events = [];
  const sftp = {
    fastGet(_remote, _local, options, callback) {
      options.step(4, null, 10);
      options.step(10, null, 10);
      callback(null);
    },
    fastPut(local, _remote, options, callback) {
      events.push({ existsDuringUpload: require("node:fs").existsSync(local) });
      options.step(3, null, 3);
      callback(null);
    },
  };

  await downloadFile(sftp, "/remote/file", "/tmp/file", {
    onProgress: (transferred, total) => events.push({ transferred, total }),
  });
  await uploadFile(sftp, "/remote/file", Buffer.from("abc"), {
    onProgress: (transferred, total) => events.push({ transferred, total }),
  });

  assert.deepEqual(events, [
    { transferred: 4, total: 10 },
    { transferred: 10, total: 10 },
    { existsDuringUpload: true },
    { transferred: 3, total: 3 },
  ]);
});

test("sftp listing normalizes paths, directories and timestamps", async () => {
  assert.equal(remoteJoin("/", "etc"), "/etc");
  assert.equal(remoteJoin("/var/", "log"), "/var/log");
  const sftp = {
    realpath(_path, callback) {
      callback(null, "/home/deploy");
    },
    readdir(path, callback) {
      assert.equal(path, "/home/deploy");
      callback(null, [
        { filename: "app.log", attrs: { size: 12, mtime: 1_700_000_000, isDirectory: () => false } },
        { filename: "logs", attrs: { mode: 0o040755, size: 0, mtime: null } },
        { filename: ".", attrs: {} },
      ]);
    },
  };
  const result = await listDirectory(sftp, null);
  assert.equal(result.path, "/home/deploy");
  assert.deepEqual(result.items.map((item) => item.name), ["logs", "app.log"]);
  assert.equal(result.items[0].isDirectory, true);
  assert.equal(result.items[1].size, 12);
  assert.match(result.items[1].modifiedUtc, /^2023-/);
});

test("command execution returns combined output and the exit code", async () => {
  class FakeClient {
    constructor() {
      this.handlers = {};
    }
    once(name, handler) {
      this.handlers[name] = handler;
      return this;
    }
    connect() {
      queueMicrotask(() => this.handlers.ready?.());
    }
    exec(script, callback) {
      this.script = script;
      const stream = new EventEmitter();
      stream.stderr = new EventEmitter();
      stream.signal = () => {};
      callback(null, stream);
      queueMicrotask(() => {
        stream.emit("data", Buffer.from("standard "));
        stream.stderr.emit("data", Buffer.from("error"));
        stream.emit("close", 0);
      });
    }
    end() {}
  }

  const result = await runCommand(
    { host: "10.0.0.10", port: 22, username: "deploy", jumps: [] },
    "echo hello",
    {},
    FakeClient,
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, "standard error");
  assert.equal(result.timedOut, false);
});

test("shell uses the requested terminal size and forwards resize", async () => {
  const resized = [];
  const closed = [];
  const written = [];
  class FakeClient {
    constructor() {
      this.handlers = {};
    }
    once(name, handler) {
      this.handlers[name] = handler;
      return this;
    }
    connect() {
      queueMicrotask(() => this.handlers.ready?.());
    }
    shell(options, callback) {
      this.shellOptions = options;
      callback(null, {
        write(chunk) {
          written.push(chunk);
          return true;
        },
        setWindow(rows, cols) {
          resized.push({ rows, cols });
        },
        end() {
          closed.push(true);
        },
      });
    }
    end() {}
  }

  const shell = await openShell(
    {
      host: "10.0.0.10",
      port: 22,
      username: "deploy",
      jumps: [],
    },
    { cols: 120, rows: 40 },
    FakeClient,
  );
  assert.equal(shell.stream !== undefined, true);
  shell.resize(132, 43);
  assert.deepEqual(resized, [{ rows: 43, cols: 132 }]);
  shell.close();
  assert.deepEqual(closed, [true]);

  assert.equal(written.length, 1);
  const command = written[0];
  assert.equal(command.startsWith(" "), true);
  assert.equal(command.endsWith("\n"), true);
  assert.match(command, /tmux has-session -t infraorgit-console-deploy/);
  assert.match(command, /tmux new-session -d -s infraorgit-console-deploy/);
  assert.match(command, /tmux set-option -g mouse on/);
  assert.match(command, /exec tmux attach -t infraorgit-console-deploy/);
});

test("shell attaches to the API console session when provided", async () => {
  const written = [];
  class FakeClient {
    constructor() {
      this.handlers = {};
    }
    once(name, handler) {
      this.handlers[name] = handler;
      return this;
    }
    connect() {
      queueMicrotask(() => this.handlers.ready?.());
    }
    shell(_options, callback) {
      callback(null, {
        write(chunk) {
          written.push(chunk);
          return true;
        },
        setWindow() {},
        end() {},
      });
    }
    end() {}
  }

  await openShell(
    { host: "10.0.0.10", port: 22, username: "deploy", jumps: [] },
    { tmuxSession: "infraorgit-console-mario-rossi" },
    FakeClient,
  );
  assert.equal(written.length, 1);
  assert.match(written[0], /exec tmux attach -t infraorgit-console-mario-rossi/);
});

test("shell still opens when the tmux bootstrap cannot be written", async () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  class FakeClient {
    constructor() {
      this.handlers = {};
    }
    once(name, handler) {
      this.handlers[name] = handler;
      return this;
    }
    connect() {
      queueMicrotask(() => this.handlers.ready?.());
    }
    shell(_options, callback) {
      callback(null, {
        write() {
          throw new Error("channel closed");
        },
        setWindow() {},
        end() {},
      });
    }
    end() {}
  }

  try {
    const shell = await openShell(
      { host: "10.0.0.10", port: 22, username: "deploy", jumps: [] },
      {},
      FakeClient,
    );
    assert.equal(shell.stream !== undefined, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /channel closed/);
  } finally {
    console.warn = original;
  }
});

test("tmux session names are stable and sanitized", () => {
  assert.equal(tmuxSessionName("Mario Rossi"), "infraorgit-console-mario-rossi");
  assert.equal(tmuxSessionName("mario.rossi"), "infraorgit-console-mario-rossi");
  assert.equal(tmuxSessionName("DOMAIN\\mario"), "infraorgit-console-domain-mario");
  assert.equal(tmuxSessionName("mario:rossi"), "infraorgit-console-mario-rossi");
  assert.equal(tmuxSessionName("José Núñez"), "infraorgit-console-jos-n-ez");
  assert.equal(tmuxSessionName("a  --  b"), "infraorgit-console-a-b");
  assert.equal(tmuxSessionName("-mario-"), "infraorgit-console-mario");
  assert.equal(tmuxSessionName("mario_rossi"), "infraorgit-console-mario_rossi");
  assert.equal(tmuxSessionName(""), "infraorgit-console-local");
  assert.equal(tmuxSessionName(undefined), "infraorgit-console-local");
  assert.equal(tmuxSessionName(null), "infraorgit-console-local");
  assert.equal(tmuxSessionName("   "), "infraorgit-console-local");

  const long = tmuxSessionName("a".repeat(80));
  assert.equal(long.length, 48);
  assert.equal(long, `infraorgit-console-${"a".repeat(48 - "infraorgit-console-".length)}`);

  const longDash = tmuxSessionName(`${"a".repeat(31)}-b`);
  assert.equal(longDash.length <= 48, true);
  assert.equal(longDash.endsWith("-"), false);
});

test("tmux command starts with a space and is idempotent on an existing session", () => {
  const command = tmuxCommand("infraorgit-console-mario");
  assert.equal(command.startsWith(" "), true);
  assert.match(command, /tmux has-session -t infraorgit-console-mario/);
  assert.match(command, /tmux new-session -d -s infraorgit-console-mario/);
  assert.match(command, /tmux set-option -g mouse on/);
  assert.match(command, /exec tmux attach -t infraorgit-console-mario/);
  assert.match(command, /tmux non installato/);
});
