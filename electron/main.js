const {
  app,
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  net,
  powerMonitor,
  safeStorage,
  session,
  shell,
} = require("electron");
const { spawn } = require("node:child_process");
const crypto = require("crypto");
const fs = require("fs");
const nodeNet = require("node:net");
const os = require("node:os");
const path = require("path");

const { DeviceAuthClient } = require("./auth/device-client");
const { RefreshTokenStore } = require("./auth/refresh-store");
const { DesktopAuth } = require("./auth/desktop-auth");
const { DeviceIdentity } = require("./auth/device-identity");
const { planDeviceLogin } = require("./auth/login-policy");
const { InstanceStore, localStartupFlag } = require("./shell/instances");
const { CredentialVault } = require("./shell/credential-vault");
const {
  reconcileCredentialVersions,
} = require("./shell/credential-rotation");
const { OfflineCache } = require("./shell/offline-cache");
const { Outbox } = require("./shell/outbox");
const { SettingsStore, THEMES } = require("./shell/settings");
const {
  PAGE_UNRESPONSIVE,
  safeUrl,
  isAbortError,
} = require("./shell/view-recovery");
const { runLocalCheck } = require("./local-checks");
const {
  TunnelManager,
  canRelay,
  chooseTransport,
  relayCaBundle,
  relayUrl,
  transportFor,
} = require("./tunnels");
const {
  connectTarget,
  createDirectory,
  deleteFile,
  downloadFile,
  forwardOut,
  listDirectory,
  openShell,
  openSftp,
  remoteJoin,
  renameFile,
  runCommand,
  uploadFile,
} = require("./ssh-client");
const { TunnelProjection } = require("./tunnel-projection");
const { startStandalone } = require("./standalone");
const updates = require("./updates");
const {
  DownloadTracker,
  fileNameFromUrl,
  sanitizeFileName,
  uniqueFilePath,
} = require("./downloads");

const IS_TEST = process.env.PROTO_TEST === "1";
const INSTANCE_PRELOAD = path.join(__dirname, "preload.js");
const MANAGER_PRELOAD = path.join(__dirname, "manager-preload.js");
const AUTH_RENEW_INTERVAL =
  Number(process.env.DESKTOP_AUTH_RENEW_MS) || 6 * 60 * 60 * 1000;
// Device flow is the default sign-in: system browser, offline token, 7-day
// desktop session. DESKTOP_LOGIN_MODE=web keeps the embedded Keycloak login.
const LOGIN_MODE = process.env.DESKTOP_LOGIN_MODE === "web" ? "web" : "device";
const LOGIN_PLACEHOLDER = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html>
<html><head><meta charset="utf-8"><title>InfraOrgIT</title>
<style>
html,body{height:100%;margin:0;background:#0b1220;color:#e2e8f0;
font:15px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;
display:grid;place-items:center}
main{max-width:34rem;text-align:center;padding:2rem}
h1{font-size:1.15rem;margin:0 0 .6rem}
p{margin:.25rem 0;color:#94a3b8}
</style></head>
<body><main><h1>InfraOrgIT</h1>
<p>Completa l'accesso nel browser…</p>
<p>Complete the sign-in in the browser…</p>
</main></body></html>`)}`;
const SESSION_KEEPALIVE_INTERVAL =
  Number(process.env.DESKTOP_SESSION_KEEPALIVE_MS) || 4 * 60 * 1000;
const OUTBOX_SYNC_INTERVAL =
  Number(process.env.DESKTOP_OUTBOX_SYNC_MS) || 5 * 60 * 1000;
const OUTBOX_BATCH = 200;

const windows = new Map();
const runtime = new Map();
const tokens = new Map();
const remoteConsoles = new Map();
const remoteTargets = new Map();
const remoteTransports = new Map();
const authRenewals = new Map();
const deviceLoginAttempted = new Set();
const deviceRegistrations = new Map();
const accountThemes = new Map();
const downloadTracker = new DownloadTracker();
const downloadSessions = new Set();
const MAX_BLOB_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_TTL_MS = 60_000;
let downloadStateTimer = null;
let lastThemeUrl = "";
let authRenewTimer = null;
let tabOrder = [];
let activeUrl = null;
let mainWindow = null;
let attachedUrl = null;
let contentBounds = null;
let instanceStore = null;
let settingsStore = null;
let tokenStore = null;
let offlineCache = null;
let outbox = null;
let outboxSyncing = false;
let deviceIdentity = null;
let credentialVault = null;
let desktopAuth = null;
let tunnels = null;
let standaloneServers = new Map();
let localStartupTask = null;
let tunnelProjection = null;
let quitting = false;
let shuttingDown = false;
let startupComplete = false;

if (process.env.DESKTOP_USER_DATA) {
  app.setPath("userData", path.resolve(process.env.DESKTOP_USER_DATA));
}

app.setName("InfraOrgIT");

if (IS_TEST && !process.env.DESKTOP_USER_DATA) {
  const testData = path.join(__dirname, "test", ".run", "user-data");
  if (process.env.PROTO_CLEAN === "1") fs.rmSync(testData, { recursive: true, force: true });
  app.setPath("userData", testData);
}

const allowLoopbackCertificates =
  process.env.DESKTOP_ALLOW_INSECURE_LOCALHOST !== "0" &&
  (!app.isPackaged || process.env.DESKTOP_ALLOW_INSECURE_LOCALHOST === "1");

function isLoopback(hostname) {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

function allowLocalCertificate(url) {
  try {
    const target = new URL(url);
    return isLoopback(target.hostname);
  } catch {
    return false;
  }
}

function applyLoopbackPolicy(targetSession) {
  if (!allowLoopbackCertificates) return;
  targetSession.setCertificateVerifyProc((request, callback) => {
    const hostname = request.hostname || "";
    callback(isLoopback(hostname) ? 0 : -3);
  });
}

app.on(
  "certificate-error",
  (event, _webContents, url, _error, _certificate, callback) => {
    if (allowLoopbackCertificates && allowLocalCertificate(url)) {
      event.preventDefault();
      callback(true);
      return;
    }
    callback(false);
  },
);

const partitionFor = (url) =>
  `persist:instance-${crypto
    .createHash("sha256")
    .update(url)
    .digest("hex")
    .slice(0, 16)}`;

function publishDownload(entry, immediate = false) {
  if (!entry) return;
  sendToView(entry.instanceUrl, {
    type: "desktop.download.status",
    id: entry.id,
    state: entry.state,
    fileName: entry.fileName,
    receivedBytes: entry.receivedBytes,
    totalBytes: entry.totalBytes,
  });
  if (immediate) {
    downloadTracker.prune();
    if (downloadStateTimer) clearTimeout(downloadStateTimer);
    downloadStateTimer = null;
    sendState();
    return;
  }
  if (downloadStateTimer) return;
  downloadStateTimer = setTimeout(() => {
    downloadStateTimer = null;
    downloadTracker.prune();
    sendState();
  }, 400);
  downloadStateTimer.unref?.();
}

/** Un listener per partizione: i download nativi restano visibili al manager. */
function trackDownloads(instance, targetSession) {
  const partition = partitionFor(instance.url);
  if (downloadSessions.has(partition)) return;
  downloadSessions.add(partition);
  targetSession.on("will-download", (_event, item) => {
    const fileName = sanitizeFileName(
      fileNameFromUrl(item.getURL()) || item.getFilename(),
    );
    const savePath = uniqueFilePath(downloadDirectory(), fileName);
    item.setSavePath(savePath);
    const entry = downloadTracker.add({
      fileName,
      totalBytes: item.getTotalBytes(),
      instanceUrl: instance.url,
    });
    publishDownload(entry);
    let progressAt = 0;
    item.on("updated", (_updatedEvent, state) => {
      const now = Date.now();
      if (now - progressAt < 400) return;
      progressAt = now;
      publishDownload(
        downloadTracker.update(entry.id, {
          state: state === "interrupted" ? "failed" : "progressing",
          receivedBytes: item.getReceivedBytes(),
          totalBytes: item.getTotalBytes() || entry.totalBytes,
          savePath: item.getSavePath() || savePath,
        }),
      );
    });
    item.once("done", (_doneEvent, state) => {
      publishDownload(
        downloadTracker.finish(
          entry.id,
          state === "completed"
            ? "completed"
            : state === "cancelled"
              ? "cancelled"
              : "failed",
          {
            receivedBytes: item.getReceivedBytes(),
            totalBytes: item.getTotalBytes() || entry.totalBytes,
            savePath: item.getSavePath() || savePath,
          },
        ),
        true,
      );
      setTimeout(() => {
        downloadTracker.remove(entry.id);
        sendState();
      }, DOWNLOAD_TTL_MS).unref?.();
    });
  });
}

async function saveBlobDownload(record, message) {
  const fileName = sanitizeFileName(message.filename);
  const base64 = typeof message.base64 === "string" ? message.base64 : "";
  const bytes = Buffer.from(base64.replace(/\s/g, ""), "base64");
  if (bytes.length === 0 || bytes.length > MAX_BLOB_BYTES) return;
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(downloadDirectory(), fileName),
  });
  if (result.canceled || !result.filePath) return;
  await fs.promises.writeFile(result.filePath, bytes);
  const entry = downloadTracker.add({
    fileName,
    totalBytes: bytes.length,
    instanceUrl: record.url,
  });
  publishDownload(
    downloadTracker.finish(entry.id, "completed", {
      receivedBytes: bytes.length,
      savePath: result.filePath,
    }),
    true,
  );
}

function sessionFor(instance) {
  const partition = partitionFor(instance.url);
  const target = session.fromPartition(partition);
  applyLoopbackPolicy(target);
  trackDownloads(instance, target);
  return { partition, session: target };
}

function sessionFetch(targetSession) {
  return (input, init) => targetSession.fetch(input, init);
}

function recordFor(url) {
  return windows.get(url) || null;
}

function sameOrigin(left, right) {
  try {
    return new URL(left).origin === new URL(right).origin;
  } catch {
    return false;
  }
}

function runtimeFor(url) {
  if (!runtime.has(url)) {
    runtime.set(url, {
      serverCount: null,
      sessionTunnelCount: null,
      targets: null,
      targetsAt: 0,
      targetsError: null,
      targetsCached: false,
      policy: null,
      policyAt: 0,
      policyError: null,
      policyCached: false,
      offline: false,
      cachedAt: null,
      loading: false,
      prepared: false,
      accountLoaded: false,
      lastAuthSent: "",
      lastCountAt: 0,
    });
  }
  return runtime.get(url);
}

function activeThemePreference() {
  const url = activeUrl || lastThemeUrl;
  if (url && accountThemes.has(url)) return accountThemes.get(url);
  return settingsStore?.theme || "system";
}

function themeState() {
  const preference = activeThemePreference();
  const resolved =
    preference === "system"
      ? nativeTheme.shouldUseDarkColors
        ? "dark"
        : "light"
      : preference;
  return { preference, resolved };
}

function downloadDirectory() {
  const fallback = app.getPath("downloads");
  const configured = settingsStore?.downloadDirectory || "";
  if (!configured) return fallback;
  try {
    fs.mkdirSync(configured, { recursive: true });
    return configured;
  } catch {
    console.warn("Cartella download non disponibile, uso Downloads.");
    return fallback;
  }
}

function setDownloadDirectory(value) {
  const directory = String(value || "").trim();
  if (!directory) {
    settingsStore.setDownloadDirectory("");
    sendState();
    return downloadDirectory();
  }
  if (!path.isAbsolute(directory))
    throw new Error("La cartella download deve essere un percorso assoluto.");
  fs.mkdirSync(directory, { recursive: true });
  settingsStore.setDownloadDirectory(directory);
  sendState();
  return directory;
}

function authSnapshot(url) {
  return desktopAuth?.snapshot(url) || {
    status: "unknown",
    requiresLogin: true,
    tunnelAccess: false,
    saved: false,
  };
}

function localTunnelCount(url) {
  return tunnels ? tunnels.active(url).length : 0;
}

function publicTargets(url) {
  const data = runtimeFor(url);
  return data.targets;
}

let updateState = {
  status: "idle",
  currentVersion: app.getVersion(),
  message: "",
};
let updateCheck = null;
const UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;

function broadcastUpdate() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("updates:state", updateState);
}

async function runUpdateCheck() {
  if (updateCheck) return updateCheck;
  updateState = {
    ...updateState,
    status: "checking",
    currentVersion: app.getVersion(),
    message: "Controllo aggiornamenti…",
  };
  broadcastUpdate();
  sendState();
  updateCheck = updates
    .checkForUpdates({
      currentVersion: app.getVersion(),
      platform: process.platform,
      arch: process.arch,
    })
    .then((next) => {
      updateState = next;
      return next;
    })
    .catch((error) => {
      updateState = {
        ...updateState,
        status: "error",
        message: error?.message || "Controllo aggiornamenti non riuscito.",
      };
      return updateState;
    })
    .finally(() => {
      updateCheck = null;
      broadcastUpdate();
      sendState();
    });
  return updateCheck;
}

function startUpdateScheduler() {
  setTimeout(() => void runUpdateCheck(), 5000).unref?.();
  setInterval(() => void runUpdateCheck(), UPDATE_INTERVAL_MS).unref?.();
}

async function installUpdateNow() {
  if (!app.isPackaged)
    throw new Error(
      "L'installazione automatica è disponibile solo nell'app pacchettizzata.",
    );
  if (updateState.status !== "update" || !updateState.archive)
    throw new Error("Nessun aggiornamento da installare.");
  const dir = await fs.promises.mkdtemp(
    path.join(app.getPath("temp"), "infraorgit-update-"),
  );
  const archivePath = path.join(dir, updateState.archive.name);
  const manifestPath = path.join(dir, updateState.manifest.name);
  const signaturePath = path.join(dir, updateState.signature.name);
  updateState = {
    ...updateState,
    status: "downloading",
    progress: { received: 0, total: updateState.archive.size, percent: 0 },
    message: "Download del pacchetto…",
  };
  broadcastUpdate();
  sendState();
  try {
    await updates.downloadFile(updateState.manifest.url, manifestPath);
    await updates.downloadFile(updateState.signature.url, signaturePath);
    const manifestText = await fs.promises.readFile(manifestPath, "utf8");
    const signature = await fs.promises.readFile(signaturePath);
    if (!updates.verifyManifestSignature(manifestText, signature))
      throw new Error("Firma del manifest non valida: aggiornamento bloccato.");
    const expected = updates.manifestChecksum(
      manifestText,
      updateState.archive.name,
    );
    if (!expected)
      throw new Error(
        `Il manifest firmato non contiene ${updateState.archive.name}.`,
      );
    await updates.downloadFile(updateState.archive.url, archivePath, {
      totalBytes: updateState.archive.size,
      onProgress: ({ received, total, percent }) => {
        updateState = {
          ...updateState,
          status: "downloading",
          progress: { received, total, percent },
          message:
            percent === null
              ? "Download del pacchetto…"
              : `Download del pacchetto… ${percent}%`,
        };
        broadcastUpdate();
        sendState();
      },
    });
    updateState = {
      ...updateState,
      status: "verifying",
      progress: null,
      message: "Verifica del pacchetto…",
    };
    broadcastUpdate();
    sendState();
    await updates.verifyChecksum(archivePath, expected);
    const appRoot = updates.appRootFor(process.platform, app.getPath("exe"));
    if (!appRoot) throw new Error("Percorso dell'app non riconosciuto.");
    const plan = updates.installPlan({
      platform: process.platform,
      archivePath,
      appRoot,
      pid: process.pid,
    });
    updateState = {
      ...updateState,
      status: "installing",
      progress: { percent: 100 },
      message: "Installazione e riavvio…",
    };
    broadcastUpdate();
    sendState();
    let args = plan.args;
    if (process.platform !== "win32") {
      const scriptPath = path.join(dir, "install.sh");
      await fs.promises.writeFile(scriptPath, plan.script, { mode: 0o755 });
      args = [scriptPath];
    }
    const child = spawn(plan.command, args, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    setTimeout(() => app.quit(), 800);
    return updateState;
  } catch (error) {
    updateState = {
      ...updateState,
      status: "error",
      progress: null,
      message: error?.message || "Installazione non riuscita.",
    };
    broadcastUpdate();
    sendState();
    throw error;
  }
}

function localDataDirectory(local) {
  const root = path.join(app.getPath("userData"), "standalone");
  return local.id === "default"
    ? root
    : path.join(root, "instances", local.id);
}

// Set once at startup: the synchronous isEncryptionAvailable() is deprecated.
let credentialStorageProtected = false;

function protectedCredentialStorage() {
  return credentialStorageProtected;
}

function publicState() {
  downloadTracker.prune();
  const instances = instanceStore.list().map((instance) => {
    const data = runtimeFor(instance.url);
    const localCount = localTunnelCount(instance.url);
    return {
      ...instance,
      active: instance.url === activeUrl,
      hasTab: windows.has(instance.url),
      loading: data.loading,
      serverCount: data.serverCount,
      localTunnelCount: localCount,
      sessionTunnelCount: data.sessionTunnelCount,
      tunnelCount: localCount + (data.sessionTunnelCount || 0),
      targetsError: data.targetsError,
      offline: data.offline,
      cachedAt: data.cachedAt,
      pendingEvents: outbox
        ? outbox.count(
            instance.url,
            authSnapshot(instance.url).user?.username ||
              offlineCache?.get(instance.url)?.username ||
              "",
          )
        : 0,
      connectionPolicy: data.policy || "Auto",
      auth: authSnapshot(instance.url),
    };
  });
  const targets = {};
  for (const [url, data] of runtime.entries()) {
    if (data.targets) targets[url] = data.targets;
  }
  return {
    instances,
    tabs: tabOrder
      .filter((url) => windows.has(url))
      .map((url) => {
        const instance = instanceStore.get(url);
        const data = runtimeFor(url);
        return {
          url,
          name: instance?.name || url,
          environment: instance?.environment || "",
          active: url === activeUrl,
          loading: data.loading,
          error: recordFor(url)?.lastError || null,
          auth: authSnapshot(url),
        };
      }),
    activeUrl,
    theme: themeState(),
    downloadDirectory: downloadDirectory(),
    downloadDirectoryCustom: Boolean(settingsStore?.downloadDirectory),
    standaloneEnabled: Boolean(settingsStore?.standaloneEnabled),
    localInstances: (settingsStore?.localInstances ?? []).map((local) => {
      const server = standaloneServers.get(local.id);
      return {
        id: local.id,
        name: local.name,
        running: Boolean(server),
        url: server?.url ?? null,
        keyStorage: server?.keyStorage ?? null,
        dataRoot: server?.dataRoot ?? localDataDirectory(local),
      };
    }),
    standaloneRunning: standaloneServers.size > 0,
    standaloneKeyStorage:
      [...standaloneServers.values()].some(
        (server) => server.keyStorage === "file",
      )
        ? "file"
        : null,
    allowUnprotectedCredentialKey: Boolean(
      settingsStore?.allowUnprotectedCredentialKey,
    ),
    credentialKeyProtected: protectedCredentialStorage(),
    platform: process.platform,
    tunnels: tunnels ? tunnels.list() : [],
    downloads: downloadTracker.list(),
    updates: updateState,
    targets,
    version: app.getVersion(),
  };
}

function sendState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("shell:state", publicState());
}

function sendCommand(command) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send("shell:command", command);
}

function sendToView(url, message) {
  const record = recordFor(url);
  if (!record || record.view.webContents.isDestroyed()) return;
  record.view.webContents.send("desktop-message", JSON.stringify(message));
}

function activeTunnels() {
  return tunnels.list().filter((tunnel) => tunnel.status === "Active");
}

function broadcastTunnels() {
  const items = activeTunnels();
  for (const url of windows.keys()) {
    sendToView(url, { type: "tunnels.state", items });
  }
  sendState();
}

function queueClientEvent(instanceUrl, value) {
  if (!outbox) return null;
  const username =
    authSnapshot(instanceUrl).user?.username ||
    offlineCache?.get(instanceUrl)?.username ||
    "";
  try {
    return outbox.append({ instanceUrl, username, ...value });
  } catch (error) {
    console.warn("client event not queued", error.message);
    return null;
  }
}

function queueTunnelProjectionEvent(row, payload, detail = "") {
  if (!payload || !["start", "stop", "error"].includes(payload.kind))
    return false;
  queueClientEvent(row.url, {
    kind: `tunnel.${payload.kind}`,
    outcome: payload.kind === "error" ? "Error" : "Ok",
    occurredAt: new Date().toISOString(),
    serverId: payload.serverId,
    targetHost: payload.targetHost,
    targetPort: payload.targetPort,
    localPort: payload.localPort,
    errorCode: payload.errorCode,
    detail: detail || payload.detail || "",
  });
  return true;
}

async function authorizedRequest(
  instanceUrl,
  path,
  { method = "GET", body = null } = {},
) {
  const instance = instanceStore.get(instanceUrl);
  if (!instance) throw new Error("Istanza non trovata.");
  const record = recordFor(instanceUrl);
  const ses = record?.session || sessionFor(instance).session;
  const fetcher = sessionFetch(ses);
  const headers = { Accept: "application/json" };
  if (body !== null) headers["Content-Type"] = "application/json";

  let token = null;
  try {
    token = await desktopAuth.ensureAccessToken(instanceUrl, fetcher);
  } catch {
    token = null;
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  } else {
    let csrf = desktopAuth.csrfToken(instanceUrl) || "";
    if (!csrf) {
      await desktopAuth
        .readAccount(instanceUrl, fetcher, { emit: false })
        .catch(() => null);
      csrf = desktopAuth.csrfToken(instanceUrl) || "";
    }
    if (!csrf) throw new Error("Sessione desktop non disponibile.");
    if (method !== "GET") {
      headers["X-CSRF-Token"] = csrf;
      headers.Origin = new URL(instanceUrl).origin;
    }
  }

  const response = await fetcher(
    `${instanceUrl.replace(/\/$/, "")}${path}`,
    {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      credentials: "include",
      signal: AbortSignal.timeout(15_000),
    },
  );
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(
      data?.detail || data?.title || `API desktop: HTTP ${response.status}`,
    );
    error.status = response.status;
    error.code = data?.code || "";
    throw error;
  }
  return data;
}

async function postClientEvents(instanceUrl, events) {
  const body = await authorizedRequest(
    instanceUrl,
    "/api/client-events",
    { method: "POST", body: { events } },
  );
  return {
    accepted: Array.isArray(body.accepted) ? body.accepted : [],
    duplicates: Array.isArray(body.duplicates) ? body.duplicates : [],
  };
}

async function ensureDevice(instanceUrl, retry = true) {
  if (!deviceIdentity) throw new Error("Identità dispositivo non disponibile.");
  const known = deviceRegistrations.get(instanceUrl);
  if (known) return known;
  try {
    const device = await authorizedRequest(instanceUrl, "/api/devices", {
      method: "POST",
      body: {
        name: deviceIdentity.name,
        publicKeyPem: deviceIdentity.publicKeyPem,
        fingerprint: deviceIdentity.fingerprint,
      },
    });
    deviceRegistrations.set(instanceUrl, device.id);
    return device.id;
  } catch (error) {
    if (error.status === 403 && /revocat/i.test(String(error.message || ""))) {
      credentialVault?.clearInstance(instanceUrl);
      deviceRegistrations.delete(instanceUrl);
      if (retry) {
        deviceIdentity.reset();
        return ensureDevice(instanceUrl, false);
      }
    }
    throw error;
  }
}

async function listCredentials(instanceUrl) {
  try {
    await ensureDevice(instanceUrl);
    const items = await authorizedRequest(
      instanceUrl,
      "/api/server-credentials/downloadable",
    );
    const reconciled = reconcileCredentialVersions(
      credentialVault,
      instanceUrl,
      items,
    );
    return {
      offline: false,
      changedCount: reconciled.changedIds.length,
      items: reconciled.items,
    };
  } catch (error) {
    const currentUser =
      authSnapshot(instanceUrl).user?.username ||
      offlineCache?.get(instanceUrl)?.username ||
      "";
    return {
      offline: true,
      items: (currentUser
        ? credentialVault?.list(instanceUrl, currentUser) || []
        : []
      ).map((item) => ({
        id: item.credentialId,
        name: item.name,
        username: item.username,
        authType: item.authType,
        owner: item.owner,
        allowOffline: item.allowOffline,
        cached: true,
        message: error.message,
      })),
    };
  }
}

async function downloadCredential(instanceUrl, credentialId) {
  const id = Number(credentialId);
  if (!Number.isInteger(id) || id <= 0)
    throw new Error("Credenziale non valida.");
  try {
    const deviceId = await ensureDevice(instanceUrl);
    const response = await authorizedRequest(
      instanceUrl,
      `/api/server-credentials/${id}/download`,
      { method: "POST", body: { deviceId } },
    );
    if (!response?.payload)
      throw new Error("Risposta credenziale non valida.");
    const secret = deviceIdentity.decrypt(response.payload);
    const entry = credentialVault.put({
      instanceUrl,
      credentialId: id,
      name: secret.name,
      username: secret.username,
      authType: secret.authType,
      owner: secret.owner,
      downloadedBy:
        authSnapshot(instanceUrl).user?.username ||
        offlineCache?.get(instanceUrl)?.username ||
        "",
      allowOffline: Boolean(secret.allowOffline),
      version: Number(secret.credentialVersion) || 0,
      payload: response.payload,
      downloadedAt: new Date().toISOString(),
    });
    return {
      id,
      name: entry.name,
      username: entry.username,
      authType: entry.authType,
      owner: entry.owner,
      allowOffline: entry.allowOffline,
      cached: true,
    };
  } catch (error) {
    if (
      error.status === 403 &&
      /revocat/i.test(String(error.message || ""))
    ) {
      credentialVault?.clearInstance(instanceUrl);
      deviceRegistrations.delete(instanceUrl);
    }
    throw error;
  }
}

function forgetCredential(instanceUrl, credentialId) {
  return credentialVault?.remove(instanceUrl, credentialId) || false;
}

function clearLocalCredentials(instanceUrl) {
  const cleared = credentialVault?.list(instanceUrl).length || 0;
  credentialVault?.clearInstance(instanceUrl);
  return { cleared };
}

async function flushOutbox() {
  if (outboxSyncing || !outbox) return;
  outboxSyncing = true;
  try {
    const groups = new Map();
    for (const entry of outbox.list()) {
      if (!instanceStore.get(entry.instanceUrl)) continue;
      if (!groups.has(entry.instanceUrl)) groups.set(entry.instanceUrl, []);
      groups.get(entry.instanceUrl).push(entry);
    }
    for (const [instanceUrl, entries] of groups) {
      const username =
        authSnapshot(instanceUrl).user?.username ||
        offlineCache?.get(instanceUrl)?.username ||
        "";
      if (!username) continue;
      const eligible = entries.filter((entry) => entry.username === username);
      if (eligible.length === 0) continue;
      for (let offset = 0; offset < eligible.length; offset += OUTBOX_BATCH) {
        const chunk = eligible.slice(offset, offset + OUTBOX_BATCH);
        try {
          const result = await postClientEvents(
            instanceUrl,
            chunk.map((entry) => ({
              eventId: entry.eventId,
              kind: entry.kind,
              occurredAt: entry.occurredAt,
              outcome: entry.outcome,
              serverId: entry.serverId,
              targetHost: entry.targetHost,
              targetPort: entry.targetPort,
              localPort: entry.localPort,
              durationMs: entry.durationMs,
              errorCode: entry.errorCode,
              detail: entry.detail,
            })),
          );
          outbox.remove([...result.accepted, ...result.duplicates]);
          sendState();
        } catch (error) {
          outbox.fail(
            chunk.map((entry) => entry.eventId),
            error.message,
          );
          break;
        }
      }
    }
  } finally {
    outboxSyncing = false;
  }
}

async function postTunnelProjection(row, kind, payload) {
  if (IS_TEST || !row?.url) return false;
  const instance = instanceStore.get(row.url);
  if (!instance) return false;
  const record = recordFor(row.url);
  const ses = record?.session || sessionFor(instance).session;
  const fetcher = sessionFetch(ses);
  let csrf = desktopAuth?.csrfToken(row.url) || "";
  if (!csrf && desktopAuth) {
    await desktopAuth
      .readAccount(row.url, fetcher, { emit: false })
      .catch(() => null);
    csrf = desktopAuth.csrfToken(row.url) || "";
  }
  if (!csrf)
    return queueTunnelProjectionEvent(
      row,
      payload,
      "Nessuna sessione desktop per la proiezione.",
    );

  const path =
    kind === "event" ? "/api/tunnels/events" : "/api/tunnels/sessions";
  try {
    const response = await fetcher(
      `${instance.url.replace(/\/$/, "")}${path}`,
      {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-CSRF-Token": csrf,
          Origin: new URL(instance.url).origin,
        },
        body: JSON.stringify(payload),
        credentials: "include",
        signal: AbortSignal.timeout(15_000),
      },
    );
    if (!response.ok) {
      console.warn("tunnel projection rejected", response.status, path);
      return queueTunnelProjectionEvent(
        row,
        payload,
        `Proiezione rifiutata: HTTP ${response.status}`,
      );
    }
    return true;
  } catch (error) {
    console.warn("tunnel projection failed", error.message);
    return queueTunnelProjectionEvent(row, payload, error.message);
  }
}

function localCredentialFor(instance, server) {
  const credentialId = Number(server?.credentialId);
  if (!Number.isInteger(credentialId) || credentialId <= 0 || !credentialVault)
    return null;
  const entry = credentialVault.get(instance.url, credentialId);
  if (!entry) return null;
  const currentUser =
    authSnapshot(instance.url).user?.username ||
    offlineCache?.get(instance.url)?.username ||
    "";
  if (entry.downloadedBy && currentUser && entry.downloadedBy !== currentUser)
    return null;
  try {
    const secret = deviceIdentity.decrypt(entry.payload);
    return {
      credentialId,
      authType: secret.authType,
      secret: secret.secret,
      passphrase: secret.passphrase,
    };
  } catch (error) {
    console.warn("credential decrypt failed", instance.url, error.message);
    return null;
  }
}

async function loadRemoteTarget(instance, serverId, scope = null) {
  const key = `${instance.url}\u001f${serverId}\u001f${scope || "admin"}`;
  const cached = remoteTargets.get(key);
  if (cached && Date.now() - cached.at < 30_000)
    return withLocalCredential(instance, cached.target);
  const record = recordFor(instance.url);
  const ses = record?.session || sessionFor(instance).session;
  const target = await desktopAuth.fetchRemoteTarget(
    instance.url,
    serverId,
    sessionFetch(ses),
    tokens.get(instance.url) || null,
    scope,
  );
  if (!target?.host)
    throw new Error("Server non disponibile per la console desktop.");
  remoteTargets.set(key, { target, at: Date.now() });
  return withLocalCredential(instance, target);
}

function withLocalCredential(instance, target) {
  const credential = localCredentialFor(instance, target);
  return credential ? { ...target, credential } : target;
}

async function resolveRemoteTransport(instance, serverId, scope = null) {
  const key = `${instance.url}\u001f${serverId}\u001f${scope || "admin"}`;
  const cached = remoteTransports.get(key);
  if (cached && Date.now() - cached.at < 30_000) return cached.transport;

  const policy = (await loadConnectionPolicy(instance)) || "Auto";
  let transport;
  if (policy === "Server") transport = "server";
  else {
    let target;
    try {
      target = await loadRemoteTarget(instance, serverId, scope);
    } catch (error) {
      if (policy === "Client") throw error;
      transport = "server";
    }
    if (!transport)
      transport =
        policy === "Client"
          ? "client"
          : target.clientAuth === false && !target.credential
            ? "server"
            : (await isReachable(target))
              ? "client"
              : "server";
  }
  remoteTransports.set(key, { transport, at: Date.now() });
  return transport;
}

async function postRemoteJson(instance, path, body) {
  const record = recordFor(instance.url);
  const ses = record?.session || sessionFor(instance).session;
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json",
    Origin: new URL(instance.url).origin,
  };
  const cookies = await ses.cookies.get({ url: instance.url });
  if (cookies.length > 0) {
    let csrf = desktopAuth?.csrfToken(instance.url) || "";
    if (!csrf && desktopAuth) {
      await desktopAuth
        .readAccount(instance.url, sessionFetch(ses), { emit: false })
        .catch(() => null);
      csrf = desktopAuth.csrfToken(instance.url) || "";
    }
    if (!csrf) throw new Error("Sessione desktop senza token CSRF.");
    headers["X-CSRF-Token"] = csrf;
  } else {
    const token =
      tokens.get(instance.url) ||
      (await desktopAuth.ensureAccessToken(instance.url, sessionFetch(ses)));
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await sessionFetch(ses)(
    `${instance.url.replace(/\/$/, "")}${path}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      credentials: "include",
    },
  );
  const payload =
    response.status === 204
      ? null
      : await response.json().catch(() => ({}));
  if (!response.ok)
    throw new Error(
      payload?.detail ||
        payload?.title ||
        `API desktop: HTTP ${response.status}`,
    );
  return payload;
}

function sendRemoteConsoleEvent(record, payload) {
  sendToView(record.instance.url, payload);
}

async function finishRemoteConsole(record, error) {
  if (record.closed) return;
  record.closed = true;
  remoteConsoles.delete(record.id);
  sendRemoteConsoleEvent(record, {
    type: "closed",
    id: record.id,
    error: error?.message || null,
  });
  if (record.executionId === null) return;
  try {
    await postRemoteJson(
      record.instance,
      `/api/remote/console-sessions/${record.executionId}/complete`,
      {
        exitCode: error ? null : 0,
        output: record.output,
        timedOut: false,
      },
    );
  } catch (failure) {
    console.warn("console audit completion failed", failure.message);
  }
}

async function openRemoteConsole(instance, serverId, cols, rows) {
  const target = await loadRemoteTarget(instance, serverId);
  const id = crypto.randomUUID();
  const started = await postRemoteJson(
    instance,
    "/api/remote/console-sessions",
    { serverId, correlationId: id },
  );
  const executionId = started?.executionId ?? null;
  let shell;
  try {
    shell = await openShell(target, {
      cols,
      rows,
      tmuxSessionPrefix: target.consoleSessionPrefix,
    });
  } catch (error) {
    if (executionId !== null) {
      await postRemoteJson(
        instance,
        `/api/remote/console-sessions/${executionId}/complete`,
        { exitCode: null, output: error.message, timedOut: false },
      ).catch(() => null);
    }
    throw error;
  }

  if (target.hostKeyFingerprint == null && shell.fingerprint) {
    void postRemoteJson(instance, "/api/remote/host-key", {
      serverId,
      fingerprint: `SHA256:${shell.fingerprint}`,
    }).catch((error) =>
      console.warn("host key projection failed", error.message),
    );
  }

  const record = {
    id,
    instance,
    serverId,
    executionId,
    shell,
    output: "",
    startedAt: Date.now(),
    closed: false,
  };
  remoteConsoles.set(id, record);
  const append = (chunk) => {
    const text = String(chunk);
    record.output = (record.output + text).slice(-200_000);
    sendRemoteConsoleEvent(record, { type: "data", id, data: text });
  };
  shell.stream.on("data", append);
  shell.stream.stderr?.on("data", append);
  shell.stream.on("error", (error) => void finishRemoteConsole(record, error));
  shell.stream.on("close", () => void finishRemoteConsole(record));
  return { id };
}

function sendFileResult(instance, requestId, payload) {
  sendToView(instance.url, { type: "files.result", requestId, ...payload });
}

function sendFileProgress(
  instance,
  requestId,
  operation,
  transferredBytes,
  totalBytes,
) {
  const transferred = Math.max(0, Number(transferredBytes) || 0);
  const total = Math.max(0, Number(totalBytes) || 0);
  sendToView(instance.url, {
    type: "files.progress",
    requestId,
    operation,
    transferredBytes: transferred,
    totalBytes: total,
    percent: total > 0 ? Math.min(100, Math.round((transferred / total) * 100)) : 0,
  });
}

async function recordFileEvent(
  instance,
  serverId,
  operation,
  path,
  outcome,
  error = null,
) {
  try {
    await postRemoteJson(instance, "/api/remote/file-events", {
      serverId,
      operation,
      path,
      outcome,
      error,
    });
  } catch (failure) {
    console.warn("file event projection failed", failure.message);
  }
}

async function handleFileRequest(instance, message) {
  const requestId = String(message.requestId || "");
  const serverId = Number(message.serverId);
  if (!Number.isInteger(serverId) || serverId <= 0) {
    sendFileResult(instance, requestId, {
      ok: false,
      error: "Server non valido.",
    });
    return;
  }

  let operation = null;
  let remotePath = "";
  let session = null;
  try {
    const transport = await resolveRemoteTransport(instance, serverId);
    if (transport !== "client") {
      sendFileResult(instance, requestId, { transport: "server" });
      return;
    }

    const target = await loadRemoteTarget(instance, serverId);
    session = await openSftp(target);
    if (target.hostKeyFingerprint == null && session.fingerprint) {
      void postRemoteJson(instance, "/api/remote/host-key", {
        serverId,
        fingerprint: `SHA256:${session.fingerprint}`,
      }).catch((failure) =>
        console.warn("host key projection failed", failure.message),
      );
    }

    let data;
    switch (message.type) {
      case "files.list":
        data = await listDirectory(session.sftp, message.path || null);
        break;
      case "files.mkdir": {
        operation = "CreateDirectory";
        remotePath = remoteJoin(message.directory, message.name);
        await createDirectory(session.sftp, remotePath);
        data = { path: remotePath };
        break;
      }
      case "files.rename": {
        operation = "Rename";
        if (String(message.newName || "").includes("/"))
          throw new Error("Il nuovo nome non può contenere '/'.");
        remotePath = path.posix.join(
          path.posix.dirname(message.path),
          String(message.newName),
        );
        await renameFile(session.sftp, message.path, remotePath);
        data = { path: remotePath };
        break;
      }
      case "files.delete": {
        operation = "Delete";
        remotePath = message.path;
        await deleteFile(
          session.sftp,
          remotePath,
          Boolean(message.isDirectory),
        );
        data = null;
        break;
      }
      case "files.upload": {
        operation = "Upload";
        if (String(message.name || "").includes("/"))
          throw new Error("Il nome del file non può contenere '/'.");
        const buffer = Buffer.from(String(message.data || ""), "base64");
        if (buffer.length > MAX_BLOB_BYTES)
          throw new Error(
            "File troppo grande per il trasferimento diretto dal desktop.",
          );
        remotePath = remoteJoin(message.directory, message.name);
        await uploadFile(session.sftp, remotePath, buffer, {
          onProgress: (transferred, total) =>
            sendFileProgress(
              instance,
              requestId,
              "Upload",
              transferred,
              total || buffer.length,
            ),
        });
        data = { path: remotePath };
        break;
      }
      case "files.download": {
        operation = "Download";
        remotePath = message.path;
        const temporary = await fs.promises.mkdtemp(
          path.join(app.getPath("temp"), "infraorgit-"),
        );
        try {
          const local = path.join(temporary, "download");
          await downloadFile(session.sftp, remotePath, local, {
            onProgress: (transferred, total) =>
              sendFileProgress(
                instance,
                requestId,
                "Download",
                transferred,
                total,
              ),
          });
          const options = {
            defaultPath: path.join(
              downloadDirectory(),
              path.posix.basename(remotePath),
            ),
          };
          const chosen = mainWindow
            ? await dialog.showSaveDialog(mainWindow, options)
            : await dialog.showSaveDialog(options);
          if (chosen.canceled || !chosen.filePath)
            data = { saved: false };
          else {
            await fs.promises.copyFile(local, chosen.filePath);
            data = { saved: true, path: chosen.filePath };
          }
        } finally {
          await fs.promises.rm(temporary, { recursive: true, force: true });
        }
        break;
      }
      default:
        throw new Error("Operazione file non supportata.");
    }

    sendFileResult(instance, requestId, { ok: true, data });
    if (operation === "Download" && data?.saved === false) return;
    if (operation)
      void recordFileEvent(
        instance,
        serverId,
        operation,
        remotePath,
        "Ok",
      );
  } catch (error) {
    sendFileResult(instance, requestId, {
      ok: false,
      error: error.message,
    });
    if (operation)
      void recordFileEvent(
        instance,
        serverId,
        operation,
        remotePath,
        "Error",
        error.message,
      );
  } finally {
    session?.close();
  }
}

function redactText(text, values) {
  let output = String(text ?? "");
  const secrets = Object.values(values || {})
    .filter((value) => typeof value === "string" && value.length > 0)
    .sort((left, right) => right.length - left.length);
  for (const secret of secrets) output = output.split(secret).join("***");
  return output;
}

async function handleActionRun(instance, message) {
  const requestId = String(message.requestId || "");
  if (message.requiresSudo === true) {
    sendToView(instance.url, {
      type: "action.result",
      requestId,
      ok: false,
      error: "Le azioni sudo vengono eseguite dal server.",
    });
    return;
  }
  const serverId = Number(message.serverId);
  const executionId = Number(message.executionId);
  const reply = (payload) =>
    sendToView(instance.url, {
      type: "action.result",
      requestId,
      ...payload,
    });

  if (
    !Number.isInteger(serverId) ||
    serverId <= 0 ||
    !Number.isInteger(executionId) ||
    executionId <= 0
  ) {
    reply({ ok: false, error: "Richiesta azione non valida." });
    return;
  }

  try {
    const transport = await resolveRemoteTransport(
      instance,
      serverId,
      "actions",
    );
    if (transport !== "client") {
      reply({ transport: "server" });
      return;
    }
    const target = await loadRemoteTarget(instance, serverId, "actions");
    const result = await runCommand(target, String(message.script || ""), {
      timeoutSeconds: Number(message.timeoutSeconds) || 300,
    });
    if (target.hostKeyFingerprint == null && result.fingerprint) {
      void postRemoteJson(instance, "/api/remote/host-key", {
        serverId,
        fingerprint: `SHA256:${result.fingerprint}`,
      }).catch((error) =>
        console.warn("host key projection failed", error.message),
      );
    }
    const output = redactText(result.output, message.redactValues);
    try {
      await postRemoteJson(
        instance,
        `/api/remote/actions/${executionId}/complete`,
        {
          exitCode: result.exitCode,
          output,
          timedOut: result.timedOut,
        },
      );
    } catch (error) {
      console.warn("action audit completion failed", error.message);
    }
    reply({
      ok: true,
      data: {
        exitCode: result.exitCode,
        output,
        timedOut: result.timedOut,
      },
    });
  } catch (error) {
    const output = redactText(error.message, message.redactValues);
    try {
      await postRemoteJson(
        instance,
        `/api/remote/actions/${executionId}/complete`,
        { exitCode: null, output, timedOut: false },
      );
    } catch (failure) {
      console.warn("action audit completion failed", failure.message);
    }
    reply({ ok: false, error: output });
  }
}

function closeRemoteConsolesForUrl(url) {
  for (const record of [...remoteConsoles.values()]) {
    if (record.instance.url === url) record.shell.close();
  }
}

function webAuthStatus(url) {
  const snapshot = authSnapshot(url);
  if (snapshot.status === "pending") return "pending";
  if (snapshot.status === "restoring") return "restoring";
  if (snapshot.status === "error") return "error";
  if (snapshot.tunnelAccess) return "restored";
  return "none";
}

function sendWebAuth(url, { forcedStatus = null, message = null } = {}) {
  const snapshot = authSnapshot(url);
  const status = forcedStatus || webAuthStatus(url);
  sendToView(url, {
    type: "tunnels.auth",
    url,
    status,
    requiresLogin: snapshot.requiresLogin,
    saved: snapshot.saved,
    userCode: snapshot.userCode,
    verificationUri: snapshot.verificationUri,
    verificationUriComplete: snapshot.verificationUriComplete,
    expiresIn: snapshot.expiresIn,
    message: message || snapshot.message || null,
  });
}

function sendWebTargets(url) {
  const targetList = publicTargets(url);
  if (!targetList) return false;
  sendToView(url, { type: "tunnels.targets", url, items: targetList });
  return true;
}

function isOfflineError(error) {
  const message = String(error?.message || "");
  return (
    message === "Istanza non raggiungibile." ||
    /HTTP 5\d\d/.test(message) ||
    error?.code === "ECONNREFUSED" ||
    error?.code === "ENOTFOUND" ||
    error?.code === "ETIMEDOUT"
  );
}

function cacheSnapshot(instanceUrl, patch) {
  if (!offlineCache) return;
  const current = offlineCache.get(instanceUrl) || {};
  offlineCache.set(instanceUrl, {
    cachedAt: new Date().toISOString(),
    ...current,
    ...patch,
    username:
      authSnapshot(instanceUrl).user?.username || current.username || null,
  });
}

function markOffline(data) {
  data.offline = Boolean(data.targetsCached || data.policyCached);
}

function cacheBelongsToUser(instanceUrl, cached) {
  const current = authSnapshot(instanceUrl).user?.username || "";
  return !current || !cached?.username || cached.username === current;
}

function applyCachedTargets(instance, data) {
  const cached = offlineCache?.get(instance.url);
  if (
    !cached ||
    !cacheBelongsToUser(instance.url, cached) ||
    !Array.isArray(cached.targets) ||
    cached.targets.length === 0
  )
    return null;
  data.targets = cached.targets;
  data.targetsAt = Date.now();
  data.targetsError = null;
  data.targetsCached = true;
  data.cachedAt = cached.cachedAt;
  if (cached.policy) {
    data.policy = cached.policy;
    data.policyAt = Date.now();
    data.policyCached = true;
  }
  if (cached.serverCount !== null && cached.serverCount !== undefined)
    data.serverCount = cached.serverCount;
  if (
    cached.sessionTunnelCount !== null &&
    cached.sessionTunnelCount !== undefined
  )
    data.sessionTunnelCount = cached.sessionTunnelCount;
  markOffline(data);
  sendWebTargets(instance.url);
  sendState();
  return data.targets;
}

async function loadTargets(instance, { force = false } = {}) {
  const data = runtimeFor(instance.url);
  if (!authSnapshot(instance.url).tunnelAccess)
    return applyCachedTargets(instance, data);
  if (!force && data.targets && Date.now() - data.targetsAt < 60_000)
    return data.targets;
  const record = recordFor(instance.url);
  const ses = record?.session || sessionFor(instance).session;
  try {
    const items = await desktopAuth.fetchTargets(
      instance.url,
      sessionFetch(ses),
    );
    data.targets = items;
    data.targetsAt = Date.now();
    data.targetsError = null;
    data.targetsCached = false;
    cacheSnapshot(instance.url, { targets: items });
    markOffline(data);
    sendWebTargets(instance.url);
    sendState();
    if (outbox?.count(instance.url)) void flushOutbox();
    return items;
  } catch (error) {
    if (isOfflineError(error) && applyCachedTargets(instance, data))
      return data.targets;
    data.targetsError = error.message;
    sendToView(instance.url, {
      type: "tunnels.error",
      url: instance.url,
      message: error.message,
    });
    sendState();
    return null;
  }
}

async function loadConnectionPolicy(instance, { force = false } = {}) {
  const data = runtimeFor(instance.url);
  if (!authSnapshot(instance.url).tunnelAccess) {
    const cached = offlineCache?.get(instance.url);
    if (cached?.policy && cacheBelongsToUser(instance.url, cached)) {
      data.policy = cached.policy;
      data.policyAt = Date.now();
      data.policyCached = true;
      data.cachedAt = cached.cachedAt;
      markOffline(data);
      sendState();
      return data.policy;
    }
    return null;
  }
  if (!force && data.policy && Date.now() - data.policyAt < 30_000)
    return data.policy;
  const record = recordFor(instance.url);
  const ses = record?.session || sessionFor(instance).session;
  try {
    const mode = await desktopAuth.fetchConnectionPolicy(
      instance.url,
      sessionFetch(ses),
      tokens.get(instance.url) || null,
    );
    data.policy = mode || "Auto";
    data.policyAt = Date.now();
    data.policyError = null;
    data.policyCached = false;
    cacheSnapshot(instance.url, { policy: data.policy });
    markOffline(data);
  } catch (error) {
    // A policy outage must not block the desktop: the cached policy or Auto
    // keeps the previous behaviour, while the relay still enforces RBAC.
    const candidate = isOfflineError(error)
      ? offlineCache?.get(instance.url)
      : null;
    const cached =
      candidate && cacheBelongsToUser(instance.url, candidate)
        ? candidate
        : null;
    if (cached?.policy) {
      data.policy = cached.policy;
      data.policyCached = true;
      data.cachedAt = cached.cachedAt;
    } else {
      data.policy = data.policy || "Auto";
    }
    data.policyAt = Date.now();
    data.policyError = error.message;
    markOffline(data);
  }
  sendState();
  return data.policy;
}

function firstHop(server) {
  const jump =
    Array.isArray(server?.jumps) && server.jumps.length
      ? server.jumps[0]
      : server?.jump;
  if (jump?.host) return { host: jump.host, port: Number(jump.port) || 22 };
  const host =
    server?.sshHost || server?.ipAddress || server?.hostname || server?.host;
  return host ? { host, port: Number(server?.sshPort) || 22 } : null;
}

/** Client -> first SSH hop reachability, with a short timeout. */
function isReachable(server, timeoutMs = 1500) {
  const hop = firstHop(server);
  if (!hop) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = nodeNet.connect({ host: hop.host, port: hop.port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function relayHeadersFor(instanceUrl) {
  const instance = instanceStore.get(instanceUrl);
  if (!instance) throw new Error("Istanza non trovata.");
  const record = recordFor(instanceUrl);
  const ses = record?.session || sessionFor(instance).session;
  const headers = { Origin: new URL(instanceUrl).origin };
  const cookies = await ses.cookies.get({ url: instanceUrl });
  if (cookies.length > 0) {
    headers.Cookie = cookies
      .map((cookie) => `${cookie.name}=${cookie.value}`)
      .join("; ");
  } else if (tokens.has(instanceUrl)) {
    headers.Authorization = `Bearer ${tokens.get(instanceUrl)}`;
  } else if (desktopAuth) {
    const token = await desktopAuth.ensureAccessToken(
      instanceUrl,
      sessionFetch(ses),
    );
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  if (!headers.Cookie && !headers.Authorization)
    throw new Error("Accedi per usare i tunnel dal desktop.");
  return headers;
}

async function resolveTunnelTransport(instance, selection, credential = null) {
  const data = runtimeFor(instance.url);
  if (data.offline) {
    if (!selection.server.clientAuth && !credential)
      throw new Error(
        "Credenziali password: il tunnel offline richiede una chiave SSH nell'agente locale o una credenziale scaricata.",
      );
    if (!(await isReachable(selection.server)))
      throw new Error(
        "Server non raggiungibile dalla rete locale; il relay InfraOrgIT non è disponibile.",
      );
    return "client";
  }
  const policy =
    (await loadConnectionPolicy(instance, { force: true })) || "Auto";
  const relayable = canRelay(selection.service, selection.target);
  if (policy === "Client") return "client";
  if (policy === "Server")
    return chooseTransport(policy, relayable, false);
  const reachable = await isReachable(selection.server);
  return transportFor(
    policy,
    relayable,
    reachable,
    selection.server.clientAuth || Boolean(credential),
  );
}

async function primeInstanceCounts(instance) {
  const data = runtimeFor(instance.url);
  if (data.serverCount !== null) return;
  if (Date.now() - data.lastCountAt < 5000) return;
  data.lastCountAt = Date.now();
  const ses = recordFor(instance.url)?.session || sessionFor(instance).session;
  try {
    const counts = await desktopAuth.fetchCounts(
      instance.url,
      sessionFetch(ses),
    );
    data.serverCount = counts.serverCount;
    data.sessionTunnelCount = counts.sessionTunnelCount;
    cacheSnapshot(instance.url, {
      serverCount: counts.serverCount,
      sessionTunnelCount: counts.sessionTunnelCount,
    });
  } catch (error) {
    const candidate = isOfflineError(error)
      ? offlineCache?.get(instance.url)
      : null;
    const cached =
      candidate && cacheBelongsToUser(instance.url, candidate)
        ? candidate
        : null;
    if (cached) {
      if (cached.serverCount != null) data.serverCount = cached.serverCount;
      if (cached.sessionTunnelCount != null)
        data.sessionTunnelCount = cached.sessionTunnelCount;
      data.cachedAt = cached.cachedAt;
      data.offline = true;
      if (!data.targets) applyCachedTargets(instance, data);
    }
  }
  sendState();
}

function primeLandingCounts() {
  for (const instance of instanceStore.list()) {
    if (!recordFor(instance.url)) void primeInstanceCounts(instance);
  }
}

async function refreshInstanceData(instance) {
  const data = runtimeFor(instance.url);
  const record = recordFor(instance.url);
  if (!record) return;
  if (Date.now() - data.lastCountAt < 1500) return;
  data.lastCountAt = Date.now();
  const fetcher = sessionFetch(record.session);

  if (!data.accountLoaded) {
    const account = await desktopAuth.readAccount(
      instance.url,
      fetcher,
      { emit: false },
    );
    if (account) {
      data.accountLoaded = true;
      let preference = account.theme;
      if (!THEMES.includes(preference)) {
        try {
          const stored = await record.view.webContents.executeJavaScript(
            'localStorage.getItem("infraorgit-theme")',
          );
          if (THEMES.includes(stored)) preference = stored;
        } catch {
          // The SPA may still be on a login or error page.
        }
      }
      if (THEMES.includes(preference)) {
        accountThemes.set(instance.url, preference);
        settingsStore.setTheme(preference);
        if (!activeUrl || activeUrl === instance.url)
          lastThemeUrl = instance.url;
        applyThemeToManager();
      }
      desktopAuth.emit(instance.url, {});
    }
  }

  try {
    const counts = await desktopAuth.fetchCounts(instance.url, fetcher);
    data.serverCount = counts.serverCount;
    data.sessionTunnelCount = counts.sessionTunnelCount;
    cacheSnapshot(instance.url, {
      serverCount: counts.serverCount,
      sessionTunnelCount: counts.sessionTunnelCount,
    });
  } catch (error) {
    const candidate = isOfflineError(error)
      ? offlineCache?.get(instance.url)
      : null;
    const cached =
      candidate && cacheBelongsToUser(instance.url, candidate)
        ? candidate
        : null;
    if (cached) {
      if (cached.serverCount != null) data.serverCount = cached.serverCount;
      if (cached.sessionTunnelCount != null)
        data.sessionTunnelCount = cached.sessionTunnelCount;
      data.cachedAt = cached.cachedAt;
      data.offline = true;
    }
  }
  sendState();

  if (authSnapshot(instance.url).tunnelAccess) {
    void ensureDevice(instance.url).catch((error) =>
      console.warn("device enrollment failed", instance.url, error.message),
    );
    void loadTargets(instance);
    void loadConnectionPolicy(instance);
  }
}

async function renewInstanceAuth(instance) {
  if (authRenewals.has(instance.url)) return authRenewals.get(instance.url);
  const record = recordFor(instance.url);
  if (
    !record ||
    !record.prepared ||
    record.loading ||
    !tokenStore?.get(instance.url)
  )
    return null;

  const task = desktopAuth
    .renew(instance, sessionFetch(record.session), record.session.cookies)
    .then(async (result) => {
      if (result.mode === "renewed")
        console.log("desktop auth renewed", instance.url);
      else if (result.mode === "revoked") {
        console.log("desktop auth revoked", instance.url);
        await clearInstanceCookies(instance);
        record.prepared = false;
        if (!record.view.webContents.isDestroyed()) {
          record.view.webContents.loadURL(instance.url).catch((error) => {
            record.lastError = error.message;
            sendState();
          });
        }
      }
      return result;
    })
    .catch((error) => {
      console.warn("desktop auth renewal failed", instance.url, error.message);
      return { mode: "error" };
    })
    .finally(() => authRenewals.delete(instance.url));

  authRenewals.set(instance.url, task);
  return task;
}

async function renewOpenInstanceAuth() {
  const instances = instanceStore
    .list()
    .filter((instance) => recordFor(instance.url));
  await Promise.allSettled(instances.map(renewInstanceAuth));
}

/**
 * Renderer timers are throttled in hidden or minimized windows, so the web
 * session refresh runs from the main process too. The SPA keeps doing its
 * own refresh when visible; both calls are idempotent.
 */
async function keepOpenInstanceSessionsAlive() {
  const records = instanceStore
    .list()
    .map((instance) => ({ instance, record: recordFor(instance.url) }))
    .filter(({ record }) => record?.prepared && !record.loading);
  await Promise.allSettled(
    records.map(({ instance, record }) =>
      desktopAuth.keepAlive(instance, sessionFetch(record.session)),
    ),
  );
}

function applyThemeToManager() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  sendState();
}

function applyViewLayout() {
  if (!mainWindow || mainWindow.isDestroyed() || !activeUrl) {
    hideAttachedView();
    return;
  }
  const record = recordFor(activeUrl);
  if (!record || !contentBounds?.visible) {
    hideAttachedView();
    return;
  }
  const bounds = {
    x: Math.max(0, Math.round(contentBounds.x)),
    y: Math.max(0, Math.round(contentBounds.y)),
    width: Math.max(0, Math.round(contentBounds.width)),
    height: Math.max(0, Math.round(contentBounds.height)),
  };
  if (bounds.width < 2 || bounds.height < 2) {
    hideAttachedView();
    return;
  }
  record.view.setBounds(bounds);
  if (attachedUrl !== activeUrl) {
    hideAttachedView();
    mainWindow.contentView.addChildView(record.view);
    attachedUrl = activeUrl;
  }
}

function hideAttachedView() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    attachedUrl = null;
    return;
  }
  if (attachedUrl) {
    const record = recordFor(attachedUrl);
    if (record) {
      try {
        mainWindow.contentView.removeChildView(record.view);
      } catch {
        // already detached
      }
    }
    attachedUrl = null;
  }
}

function logShell(instanceUrl, message) {
  try {
    const directory = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "shell.log");
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024)
        fs.renameSync(file, `${file}.1`);
    } catch {
      // first write
    }
    fs.appendFileSync(
      file,
      `${new Date().toISOString()} ${safeUrl(instanceUrl)} ${message}\n`,
    );
  } catch {
    // diagnostics must never break the shell
  }
}

function recoverBlankView(instance, record) {
  if (!record || record.recovering) return;
  const attempts = record.recoveryAttempts || 0;
  if (attempts >= 2) {
    record.loading = false;
    record.lastError = "La pagina non si carica.";
    runtimeFor(instance.url).loading = false;
    sendState();
    return;
  }
  record.recoveryAttempts = attempts + 1;
  record.recovering = true;
  const timer = setTimeout(() => {
    record.recovering = false;
    if (recordFor(instance.url) !== record) return;
    if (record.view.webContents.isDestroyed()) return;
    const current = record.view.webContents.getURL();
    if (current && current !== "about:blank") return;
    logShell(instance.url, `recover attempt ${record.recoveryAttempts}`);
    record.loading = true;
    record.lastError = null;
    runtimeFor(instance.url).loading = true;
    sendState();
    record.view.webContents
      .loadURL(record.pendingUrl || instance.url)
      .catch((error) => {
        if (recordFor(instance.url) !== record) return;
        record.loading = false;
        runtimeFor(instance.url).loading = false;
        if (isAbortError(error)) return;
        record.lastError = error.message;
        logShell(instance.url, `recover failed ${error.message}`);
        sendState();
      });
  }, 400);
  timer.unref?.();
}

function scheduleBlankCheck(instance, record) {
  clearTimeout(record.blankTimer);
  record.blankTimer = setTimeout(async () => {
    record.blankTimer = null;
    if (recordFor(instance.url) !== record) return;
    const webContents = record.view.webContents;
    if (webContents.isDestroyed() || record.loading || record.lastError) return;
    const current = webContents.getURL();
    if (!current || current === "about:blank") {
      recoverBlankView(instance, record);
      return;
    }
    if (current.startsWith("data:")) return;
    try {
      const blank = await webContents.executeJavaScript(
        "(() => { const b = document.body; if (!b) return true;" +
          " if ((b.innerText || '').trim()) return false;" +
          " return b.querySelectorAll('img,svg,canvas,video,iframe,input,button,a').length === 0; })()",
      );
      if (recordFor(instance.url) !== record) return;
      if (!blank) {
        record.recoveryAttempts = 0;
        record.blankReloads = 0;
        return;
      }
      logShell(instance.url, "blank page detected");
      if ((record.blankReloads || 0) < 1) {
        record.blankReloads = (record.blankReloads || 0) + 1;
        record.loading = true;
        runtimeFor(instance.url).loading = true;
        sendState();
        webContents.reload();
        return;
      }
      record.lastError = "La pagina è vuota. Riprova.";
      sendState();
    } catch {
      // navigation raced with the check
    }
  }, 2500);
  record.blankTimer.unref?.();
}

function createInstanceView(instance) {
  const existing = recordFor(instance.url);
  if (existing) return existing;

  const { partition, session: targetSession } = sessionFor(instance);
  const view = new WebContentsView({
    webPreferences: {
      partition,
      preload: INSTANCE_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      additionalArguments: [`--infraorgit-instance=${new URL(instance.url).origin}`],
    },
  });
  view.setBackgroundColor("#0b0e13");

  const record = {
    url: instance.url,
    partition,
    session: targetSession,
    view,
    prepared: false,
    loaded: false,
    loading: false,
    lastError: null,
  };
  windows.set(instance.url, record);
  tabOrder.push(instance.url);
  runtimeFor(instance.url);

  view.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://"))
      void shell.openExternal(url);
    return { action: "deny" };
  });
  view.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("https://") && !url.startsWith("http://")) {
      event.preventDefault();
      return;
    }
    if (url.startsWith("http://") && !allowLocalCertificate(url)) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });
  view.webContents.on("did-start-loading", () => {
    record.loading = true;
    record.httpStatus = 0;
    record.lastError = null;
    runtimeFor(instance.url).loading = true;
    sendState();
  });
  view.webContents.on("dom-ready", () => {
    record.loading = false;
    runtimeFor(instance.url).loading = false;
    sendState();
  });
  view.webContents.on("did-stop-loading", () => {
    record.loading = false;
    runtimeFor(instance.url).loading = false;
    sendState();
  });
  view.webContents.on("did-navigate", (_event, url, httpResponseCode) => {
    record.httpStatus = httpResponseCode;
    if (httpResponseCode >= 400) {
      record.loading = false;
      runtimeFor(instance.url).loading = false;
      record.lastError = `HTTP ${httpResponseCode}`;
      logShell(instance.url, `navigation HTTP ${httpResponseCode} ${safeUrl(url)}`);
      sendState();
    }
  });
  view.webContents.on(
    "did-fail-load",
    (_event, code, description, failedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      record.loading = false;
      runtimeFor(instance.url).loading = false;
      if (code === -3) {
        // A newer navigation replaced this one: never leave the view on a
        // blank document when nothing else is loading.
        if (
          !record.view.webContents.isDestroyed() &&
          !record.view.webContents.isLoading()
        ) {
          const current = record.view.webContents.getURL();
          if (!current || current === "about:blank")
            recoverBlankView(instance, record);
        }
        sendState();
        return;
      }
      record.lastError = `${description} (${code})`;
      logShell(
        instance.url,
        `load failed ${code} ${description} ${safeUrl(failedUrl)}`,
      );
      console.error("window load failed", instance.name, code, description, failedUrl);
      sendState();
    },
  );
  view.webContents.on("did-finish-load", () => {
    record.loaded = true;
    record.loading = false;
    record.lastError =
      (record.httpStatus || 0) >= 400 ? `HTTP ${record.httpStatus}` : null;
    runtimeFor(instance.url).loading = false;
    const current = view.webContents.getURL();
    if (sameOrigin(current, instance.url)) {
      void refreshInstanceData(instanceStore.get(instance.url) || instance);
      scheduleBlankCheck(instance, record);
    }
    sendState();
  });
  view.webContents.on("render-process-gone", (_event, details) => {
    record.loading = false;
    record.loaded = false;
    record.lastError = `Processo della pagina terminato (${details.reason})`;
    runtimeFor(instance.url).loading = false;
    logShell(instance.url, `renderer gone ${details.reason}`);
    sendState();
  });
  view.webContents.on("unresponsive", () => {
    record.lastError = PAGE_UNRESPONSIVE;
    logShell(instance.url, "unresponsive");
    sendState();
  });
  view.webContents.on("responsive", () => {
    if (record.lastError === PAGE_UNRESPONSIVE) {
      record.lastError = null;
      sendState();
    }
  });
  view.webContents.on("page-title-updated", (_event, title) => {
    if (mainWindow && !mainWindow.isDestroyed() && instance.url === activeUrl)
      mainWindow.setTitle(title ? `${title} — InfraOrgIT` : "InfraOrgIT");
  });
  view.webContents.on("before-input-event", (event, input) => {
    if (input.type !== "keyDown") return;
    const modifier = process.platform === "darwin" ? input.meta : input.control;
    if (!modifier) return;
    const key = String(input.key || "").toLowerCase();
    if (key === "k") {
      event.preventDefault();
      sendCommand("palette");
    } else if (key === "0") {
      event.preventDefault();
      showLanding();
    } else if (key === "t" && input.shift) {
      event.preventDefault();
      sendCommand("toggle-drawer");
    } else if (key === "w" && !input.shift && !input.alt) {
      event.preventDefault();
      closeActiveTab();
    }
  });
  return record;
}

async function clearInstanceCookies(instance) {
  const record = recordFor(instance.url);
  if (!record) return;
  await record.session
    .clearStorageData({ storages: ["cookies"] })
    .catch(() => {});
}

function prepareInstance(instance) {
  const record = recordFor(instance.url);
  if (!record || record.prepared) return;
  record.prepared = true;
  const data = runtimeFor(instance.url);
  data.loading = true;
  record.loading = true;
  sendState();

  void (async () => {
    try {
      let mode = "none";
      try {
        mode = await Promise.race([
          desktopAuth.restore(instance, sessionFetch(record.session), record.session.cookies),
          new Promise((resolve) => {
            setTimeout(() => resolve({ mode: "timeout" }), 9000);
          }),
        ]);
      } catch {
        mode = { mode: "error" };
      }
      data.loading = false;
      record.loading = false;
      sendState();
      // Online this refreshes the cache; offline it loads the last inventory so
      // the drawer and local tunnels keep working.
      void loadTargets(instance);
      void loadConnectionPolicy(instance);
      if (authSnapshot(instance.url).tunnelAccess)
        void ensureDevice(instance.url).catch((error) =>
          console.warn("device enrollment failed", instance.url, error.message),
        );
      if (record.view.webContents.isDestroyed()) return;
      // A revoked refresh token must not leave the old BFF cookie usable:
      // clear the partition cookies so the SPA goes through Keycloak again.
      if (mode.mode === "expired" || mode.mode === "revoked")
        await clearInstanceCookies(instance);

      const plan = planDeviceLogin({
        mode: mode.mode,
        loginMode: LOGIN_MODE,
        saved: authSnapshot(instance.url).saved,
        attempted: deviceLoginAttempted.has(instance.url),
      });
      if (plan) deviceLoginAttempted.add(instance.url);
      if (plan === "inline") {
        // No web session: the browser confirmation replaces the Keycloak page.
        await record.view.webContents
          .loadURL(LOGIN_PLACEHOLDER)
          .catch(() => {});
        await desktopAuth.login(
          instance,
          sessionFetch(record.session),
          record.session.cookies,
        );
      } else if (plan === "background") {
        // A valid web session has no offline token yet: upgrade it without
        // blocking the tab. A failure keeps the web session usable.
        void desktopAuth.login(
          instance,
          sessionFetch(record.session),
          record.session.cookies,
        );
      }

      const target = record.pendingUrl || instance.url;
      record.pendingUrl = null;
      if (record.view.webContents.isDestroyed()) return;
      data.loading = true;
      record.loading = true;
      record.recoveryAttempts = 0;
      sendState();
      record.view.webContents.loadURL(target).catch((error) => {
        if (recordFor(instance.url) !== record) return;
        data.loading = false;
        record.loading = false;
        if (isAbortError(error)) {
          sendState();
          return;
        }
        record.lastError = error.message;
        logShell(instance.url, `load failed ${error.message}`);
        sendState();
      });
      if (mode.mode === "silent") {
        // The BFF cookie is in the partition; the SPA loads without Keycloak.
        console.log("desktop auth silent", instance.url);
      } else if (mode.mode === "fallback" || mode.mode === "error") {
        console.log("desktop auth fallback", instance.url);
      }
    } catch (error) {
      data.loading = false;
      record.loading = false;
      record.lastError = error?.message || "Accesso all'istanza non riuscito.";
      logShell(instance.url, `prepare failed ${record.lastError}`);
      sendState();
    }
  })();
}

function openTab(url, { activate = false } = {}) {
  const instance = instanceStore.get(url);
  if (!instance) return null;
  const record = createInstanceView(instance);
  if (activate) {
    if (activeUrl && activeUrl !== url) hideAttachedView();
    activeUrl = url;
    instanceStore.touch(url);
    prepareInstance(instance);
    applyViewLayout();
  }
  sendState();
  return record;
}

function showLanding() {
  hideAttachedView();
  activeUrl = null;
  if (mainWindow && !mainWindow.isDestroyed())
    mainWindow.setTitle("InfraOrgIT");
  primeLandingCounts();
  sendState();
}

function activateTab(url) {
  const instance = instanceStore.get(url);
  if (!instance) throw new Error("Istanza non trovata.");
  openTab(url, { activate: true });
}

function closeTab(url) {
  const record = recordFor(url);
  if (!record) return;
  clearTimeout(record.blankTimer);
  closeRemoteConsolesForUrl(url);
  if (activeUrl === url) showLanding();
  try {
    record.view.webContents.close();
  } catch {
    // already gone
  }
  windows.delete(url);
  tabOrder = tabOrder.filter((item) => item !== url);
  if (attachedUrl === url) attachedUrl = null;
  sendState();
}

/** CmdOrCtrl+W closes the active instance tab and never the app window. */
function closeActiveTab() {
  if (activeUrl) closeTab(activeUrl);
}

function removeInstance(url) {
  const record = recordFor(url);
  const partitionSession =
    record?.session || sessionFor({ url }).session;
  if (record) closeTab(url);
  desktopAuth.logout(url).catch(() => {});
  partitionSession?.clearStorageData().catch(() => {});
  runtime.delete(url);
  tokens.delete(url);
  instanceStore.remove(url);
  sendState();
}

function safeExternal(url) {
  const target = new URL(String(url));
  if (target.protocol !== "https:" && target.protocol !== "http:")
    throw new Error("Protocollo non consentito.");
  return shell.openExternal(target.toString());
}

async function fetchTargetsWithToken(instanceUrl, token) {
  const record = recordFor(instanceUrl);
  const ses = record?.session || sessionFor({ url: instanceUrl }).session;
  const base = instanceUrl.replace(/\/$/, "");
  const response = await sessionFetch(ses)(`${base}/api/tunnels/targets`, {
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
    },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      body.detail || body.title || `API tunnel: HTTP ${response.status}`,
    );
  }
  return Array.isArray(body.items) ? body.items : [];
}

function tunnelSelection(targetList, serverId, targetId, serviceId) {
  const server = targetList.find((item) => item.serverId === serverId);
  if (!server) throw new Error("Server non presente nell'allowlist.");
  const target = targetId
    ? server.targets?.find((item) => item.serverApplicationId === targetId)
    : null;
  const service = serviceId
    ? server.services?.find((item) => item.id === serviceId)
    : null;
  if (targetId && !target) throw new Error("Applicazione non presente nell'allowlist.");
  if (serviceId && !service)
    throw new Error("Servizio tunnel non presente nell'allowlist.");
  if (!target && !service) throw new Error("Scegli un'applicazione o un servizio.");
  return { server, target, service };
}

async function startTunnelForInstance(instance, input) {
  const targetList = await loadTargets(instance, { force: true });
  if (!targetList)
    throw new Error(
      "Server non raggiungibile e nessun dato locale disponibile. Riconnetti l'istanza InfraOrgIT.",
    );
  const selection = tunnelSelection(
    targetList,
    Number(input.serverId),
    input.targetId ? Number(input.targetId) : null,
    input.serviceId ? Number(input.serviceId) : null,
  );
  const id = input.id || `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  const credential = localCredentialFor(instance, selection.server);
  const transport = await resolveTunnelTransport(instance, selection, credential);
  return tunnels.start({
    id,
    url: instance.url,
    instanceName: instance.name,
    server: selection.server,
    target: selection.target,
    service: selection.service,
    localPort: input.localPort,
    transport,
    credential,
  });
}

function registerIpc() {
  const assertManager = (event) => {
    if (!mainWindow || event.sender !== mainWindow.webContents)
      throw new Error("Richiesta non autorizzata.");
  };
  const handle = (channel, listener) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try {
        assertManager(event);
        return {
          __managerIpc: true,
          ok: true,
          value: await listener(...args),
        };
      } catch (error) {
        return {
          __managerIpc: true,
          ok: false,
          error: error?.message || "Operazione non riuscita.",
        };
      }
    });
  };

  ipcMain.on("manager:content-bounds", (event, bounds) => {
    if (!mainWindow || event.sender !== mainWindow.webContents) return;
    if (!bounds || typeof bounds !== "object") return;
    const size = mainWindow.getContentBounds();
    const finite = (value) => Number.isFinite(value);
    if (
      !finite(bounds.x) ||
      !finite(bounds.y) ||
      !finite(bounds.width) ||
      !finite(bounds.height)
    )
      return;
    contentBounds = {
      x: Math.min(Math.max(0, bounds.x), size.width),
      y: Math.min(Math.max(0, bounds.y), size.height),
      width: Math.min(Math.max(0, bounds.width), size.width),
      height: Math.min(Math.max(0, bounds.height), size.height),
      visible: bounds.visible === true,
    };
    applyViewLayout();
  });

  handle("manager:state", () => publicState());
  handle("manager:choose-download-directory", async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: "Cartella download",
      properties: ["openDirectory", "createDirectory"],
      defaultPath: downloadDirectory(),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    return setDownloadDirectory(result.filePaths[0]);
  });
  handle("manager:set-download-directory", (directory) =>
    setDownloadDirectory(directory),
  );
  handle("manager:reset-download-directory", () => setDownloadDirectory(""));
  handle("manager:set-standalone-enabled", (enabled) => {
    settingsStore.setStandaloneEnabled(Boolean(enabled));
    sendState();
    return Boolean(settingsStore.standaloneEnabled);
  });
  handle("manager:add-local-instance", (name) => {
    const instance = settingsStore.addLocalInstance(name);
    sendState();
    return { instance, state: publicState() };
  });
  handle("manager:remove-local-instance", async (id) => {
    const server = standaloneServers.get(id);
    if (server) {
      standaloneServers.delete(id);
      removeInstance(server.url);
      await server.stop();
    }
    settingsStore.removeLocalInstance(id);
    sendState();
    return publicState();
  });
  handle("manager:set-allow-unprotected-credential-key", (enabled) => {
    settingsStore.setAllowUnprotectedCredentialKey(Boolean(enabled));
    sendState();
    return Boolean(settingsStore.allowUnprotectedCredentialKey);
  });
  handle("updates:state", () => updateState);
  handle("updates:check", () => runUpdateCheck());
  handle("updates:install", () => installUpdateNow());
  handle("manager:list", () => instanceStore.list());
  handle("manager:add", (value) => {
    instanceStore.add(value);
    sendState();
    return publicState();
  });
  handle("manager:update", (url, value) => {
    instanceStore.update(url, value || {});
    sendState();
    return publicState();
  });
  handle("manager:remove", (url) => {
    removeInstance(url);
    offlineCache?.delete(url);
    outbox?.removeInstance(url);
    credentialVault?.clearInstance(url);
    return publicState();
  });
  handle("manager:open", (url) => {
    activateTab(url);
    return publicState();
  });
  handle("manager:activate", (url) => {
    activateTab(url);
    return publicState();
  });
  handle("manager:home", () => {
    showLanding();
    return publicState();
  });
  handle("manager:close-tab", (url) => {
    closeTab(url);
    return publicState();
  });
  handle("manager:reload", (url) => {
    const target = url || activeUrl;
    if (!target) return publicState();
    const instance = instanceStore.get(target);
    if (!instance) return publicState();
    const record = recordFor(target);
    if (!record || record.view.webContents.isDestroyed()) {
      if (record) {
        clearTimeout(record.blankTimer);
        windows.delete(target);
        tabOrder = tabOrder.filter((item) => item !== target);
        if (attachedUrl === target) attachedUrl = null;
      }
      openTab(target, { activate: true });
      return publicState();
    }
    record.loading = true;
    record.lastError = null;
    record.recoveryAttempts = 0;
    record.blankReloads = 0;
    runtimeFor(target).loading = true;
    sendState();
    record.view.webContents.reload();
    return publicState();
  });
  handle("manager:refresh", async (url) => {
    const target = url || activeUrl;
    if (!target) return publicState();
    const instance = instanceStore.get(target);
    if (instance && recordFor(target)) await refreshInstanceData(instance);
    return publicState();
  });
  handle("manager:open-external", (url) => safeExternal(url));

  handle("manager:auth-start", (url) => {
    const instance = instanceStore.get(url);
    if (!instance) throw new Error("Istanza non trovata.");
    const record = recordFor(url);
    const ses = record?.session || sessionFor(instance).session;
    openTab(url, { activate: true });
    void desktopAuth
      .login(instance, sessionFetch(ses), ses.cookies)
      .then((snapshot) => {
        if (snapshot.status === "ready") {
          const current = recordFor(url);
          if (current?.prepared) current.view.webContents.reload();
          void loadTargets(instance, { force: true });
        }
      });
    return authSnapshot(url);
  });
  handle("manager:auth-cancel", (url) => desktopAuth.cancel(url));
  handle("manager:auth-logout", async (url) => {
    await desktopAuth.logout(url);
    offlineCache?.delete(url);
    outbox?.removeInstance(url);
    credentialVault?.clearInstance(url);
    const snapshot = authSnapshot(url);
    const data = runtimeFor(url);
    // Explicit logout also drops the offline inventory for this instance.
    data.targets = null;
    data.targetsAt = 0;
    data.policy = null;
    data.policyAt = 0;
    data.targetsCached = false;
    data.policyCached = false;
    data.offline = false;
    data.cachedAt = null;
    sendWebAuth(url);
    sendToView(url, { type: "tunnels.state", items: activeTunnels() });
    sendState();
    return snapshot;
  });
  handle("manager:auth-open-verification", async (url) => {
    const snapshot = authSnapshot(url);
    const target =
      snapshot.verificationUriComplete || snapshot.verificationUri;
    if (!target) throw new Error("Nessuna verifica di accesso in corso.");
    await safeExternal(target);
  });

  handle("manager:start-tunnel", async (input) => {
    const instance = instanceStore.get(input?.url);
    if (!instance) throw new Error("Istanza non trovata.");
    const started = await startTunnelForInstance(instance, input || {});
    sendWebAuth(instance.url);
    sendWebTargets(instance.url);
    return started;
  });
  handle("manager:stop-tunnel", (id, url) => {
    const stopped = tunnels.stop(
      String(id),
      url ? String(url) : null,
    );
    if (!stopped) throw new Error("Tunnel non trovato o già fermo.");
    return publicState();
  });
  handle("manager:restart-tunnel", async (id, url) => {
    const instance = instanceStore.get(url);
    const row = tunnels.get(String(id));
    let transport = row?.transport?.toLowerCase() || "client";
    let credential = null;
    if (instance && row) {
      const targetList = await loadTargets(instance);
      if (targetList) {
        const selection = tunnelSelection(
          targetList,
          row.serverId,
          row.targetId,
          row.serviceId,
        );
        credential = localCredentialFor(instance, selection.server);
        transport = await resolveTunnelTransport(instance, selection, credential);
      }
    }
    await tunnels.restart(
      String(id),
      url ? String(url) : null,
      transport,
      credential,
    );
    return publicState();
  });
  handle("manager:forget-tunnel", (id) => {
    if (!tunnels.remove(String(id)))
      throw new Error("Tunnel non trovato.");
    return publicState();
  });

  handle("manager:open-tunnels-page", async (url) => {
    const instance = instanceStore.get(url);
    if (!instance) throw new Error("Istanza non trovata.");
    const target = `${instance.url}/tunnels`;
    const existing = recordFor(url);
    openTab(url, { activate: true });
    const record = recordFor(url);
    if (!existing?.prepared || !record.loaded) {
      record.pendingUrl = target;
      return publicState();
    }
    await record.view.webContents.loadURL(target);
    return publicState();
  });
  handle("manager:open-server-page", async (url, serverId) => {
    const instance = instanceStore.get(url);
    if (!instance) throw new Error("Istanza non trovata.");
    const id = Number(serverId);
    if (!Number.isInteger(id) || id <= 0) throw new Error("Server non valido.");
    const target = `${instance.url}/servers/${id}`;
    const existing = recordFor(url);
    openTab(url, { activate: true });
    const record = recordFor(url);
    if (!existing?.prepared || !record.loaded) {
      record.pendingUrl = target;
      return publicState();
    }
    await record.view.webContents.loadURL(target);
    void focusTunnelServices(record, id);
    return publicState();
  });
  handle("manager:sync-outbox", async (url) => {
    if (!instanceStore.get(url)) throw new Error("Istanza non trovata.");
    await flushOutbox();
    return publicState();
  });
  handle("manager:list-credentials", async (url) => {
    if (!instanceStore.get(url)) throw new Error("Istanza non trovata.");
    return listCredentials(url);
  });
  handle("manager:download-credential", async (url, credentialId) => {
    if (!instanceStore.get(url)) throw new Error("Istanza non trovata.");
    return downloadCredential(url, credentialId);
  });
  handle("manager:forget-credential", (url, credentialId) => {
    if (!instanceStore.get(url)) throw new Error("Istanza non trovata.");
    return forgetCredential(url, credentialId);
  });
  handle("manager:clear-credentials", (url) => {
    if (!instanceStore.get(url)) throw new Error("Istanza non trovata.");
    return clearLocalCredentials(url);
  });
  handle("manager:run-check", async (url, input = {}) => {
    const instance = instanceStore.get(url);
    if (!instance) throw new Error("Istanza non trovata.");
    const targets = runtimeFor(url).targets || [];
    let jump = null;
    if (input.source === "jump") {
      const server = targets.find(
        (item) => item.serverId === Number(input.serverId),
      );
      if (!server)
        throw new Error("Scegli un server per il check via jump host.");
      const hops = Array.isArray(server.jumps) ? server.jumps : [];
      jump = hops[0] || {
        host: server.sshHost,
        port: server.sshPort,
        username: server.username,
      };
    }
    const result = await runLocalCheck(
      { ...input, jump },
      {
        sshBin:
          process.env.DESKTOP_SSH_BIN || process.env.SSH_BIN || "ssh",
      },
    );
    queueClientEvent(url, {
      kind: `check.${result.kind}`,
      occurredAt: result.checkedAt,
      outcome: result.ok ? "Ok" : "Error",
      serverId: input.serverId ? Number(input.serverId) : null,
      targetHost: result.host,
      targetPort: result.port,
      durationMs: result.latencyMs,
      errorCode: result.ok ? null : String(result.detail || "").slice(0, 100),
      detail: JSON.stringify({
        source: result.source,
        path: result.path,
        secure: result.secure,
        status: result.status,
        message: result.detail,
      }),
    });
    void flushOutbox();
    return result;
  });
  handle("manager:server-list", async (url) => {
    const instance = instanceStore.get(url);
    if (!instance) throw new Error("Istanza non trovata.");
    const record = recordFor(url);
    const ses = record?.session || sessionFor(instance).session;
    const response = await sessionFetch(ses)(
      `${instance.url}/api/servers?pageSize=200&sort=name`,
      { headers: { Accept: "application/json" }, credentials: "include" },
    ).catch(() => null);
    if (!response || response.status === 401 || response.status === 403)
      return { authenticated: false, items: [], message: "Accedi all'istanza per vedere i server." };
    if (!response.ok)
      return { authenticated: false, items: [], message: `API server: HTTP ${response.status}` };
    const body = await response.json().catch(() => ({}));
    return {
      authenticated: true,
      items: Array.isArray(body.items)
        ? body.items.map((server) => ({
            id: server.id,
            name: server.name,
            environmentLabel: server.providerEnvironmentLabel,
            ipAddress: server.ipAddress,
            hostname: server.hostname,
            sshPort: server.sshPort,
          }))
        : [],
      message: null,
    };
  });

}

async function focusTunnelServices(record, serverId) {
  try {
    const found = await record.view.webContents.executeJavaScript(`(() => {
      const headings = [...document.querySelectorAll("h2, h3")];
      const target = headings.find((heading) =>
        ["Tunnel", "Tunnels"].includes(heading.textContent.trim())
      );
      if (!target) return false;
      target.scrollIntoView({ block: "center" });
      return true;
    })()`);
    if (found) console.log("focused tunnel services", serverId);
  } catch {
    // The page may still be rendering; linking to the server page is enough.
  }
}

async function handleDesktopMessage(sender, raw) {
  let message;
  try {
    message = JSON.parse(raw);
  } catch {
    return;
  }
  if (!message || typeof message.type !== "string") return;

  const record = [...windows.values()].find(
    (item) => item.view.webContents.id === sender.id,
  );
  if (!record) return;
  let origin;
  try {
    origin = new URL(sender.getURL()).origin;
  } catch {
    return;
  }
  if (origin !== new URL(record.url).origin) return;
  const instance = instanceStore.get(record.url);
  if (!instance) return;

  switch (message.type) {
    case "theme.changed": {
      const theme = typeof message.theme === "string" ? message.theme : "";
      if (!THEMES.includes(theme)) return;
      accountThemes.set(instance.url, theme);
      settingsStore.setTheme(theme);
      if (!activeUrl || activeUrl === instance.url) lastThemeUrl = instance.url;
      applyThemeToManager();
      return;
    }

    case "remote.resolve": {
      const requestId = String(message.requestId || "");
      try {
        const transport = await resolveRemoteTransport(
          instance,
          Number(message.serverId),
          message.scope === "actions" ? "actions" : null,
        );
        sendToView(instance.url, {
          type: "remote.resolved",
          requestId,
          transport,
        });
      } catch (error) {
        sendToView(instance.url, {
          type: "remote.error",
          requestId,
          message: error.message,
        });
      }
      return;
    }

    case "console.resolve": {
      const requestId = String(message.requestId || "");
      try {
        const transport = await resolveRemoteTransport(
          instance,
          Number(message.serverId),
        );
        sendToView(instance.url, {
          type: "console.resolved",
          requestId,
          transport,
        });
      } catch (error) {
        sendToView(instance.url, {
          type: "console.error",
          requestId,
          message: error.message,
        });
      }
      return;
    }

    case "console.open": {
      const requestId = String(message.requestId || "");
      const serverId = Number(message.serverId);
      if (!Number.isInteger(serverId) || serverId <= 0) {
        sendToView(instance.url, {
          type: "console.error",
          requestId,
          message: "Server non valido.",
        });
        return;
      }
      try {
        const transport = await resolveRemoteTransport(instance, serverId);
        if (transport !== "client") {
          sendToView(instance.url, {
            type: "console.resolved",
            requestId,
            transport,
          });
          return;
        }
        const opened = await openRemoteConsole(
          instance,
          serverId,
          Number(message.cols) || 100,
          Number(message.rows) || 30,
        );
        sendToView(instance.url, {
          type: "console.opened",
          requestId,
          id: opened.id,
        });
      } catch (error) {
        sendToView(instance.url, {
          type: "console.error",
          requestId,
          message: error.message,
        });
      }
      return;
    }

    case "console.write": {
      const record = remoteConsoles.get(String(message.id));
      if (!record || record.instance.url !== instance.url) return;
      try {
        record.shell.stream.write(String(message.data ?? ""));
      } catch {
        // la sessione è già chiusa
      }
      return;
    }

    case "console.resize": {
      const record = remoteConsoles.get(String(message.id));
      if (!record || record.instance.url !== instance.url) return;
      record.shell.resize(
        Math.max(10, Math.min(500, Number(message.cols) || 100)),
        Math.max(5, Math.min(200, Number(message.rows) || 30)),
      );
      return;
    }

    case "console.close": {
      const record = remoteConsoles.get(String(message.id));
      if (!record || record.instance.url !== instance.url) return;
      record.shell.close();
      return;
    }

    case "action.run":
      await handleActionRun(instance, message);
      return;

    case "files.list":
    case "files.mkdir":
    case "files.rename":
    case "files.delete":
    case "files.upload":
    case "files.download":
      await handleFileRequest(instance, message);
      return;

    case "desktop.capabilities":
      sender.send(
        "desktop-message",
        JSON.stringify({
          type: "desktop.capabilities",
          downloadMode: "native",
          nativeDownload: true,
        }),
      );
      return;

    case "tunnels.restore": {
      const snapshot = authSnapshot(instance.url);
      if (snapshot.status === "pending") {
        sendWebAuth(instance.url);
      } else if (snapshot.tunnelAccess) {
        sendWebAuth(instance.url, {
          forcedStatus: snapshot.status === "ready" ? "restored" : webAuthStatus(instance.url),
        });
        void loadTargets(instance).then(() => sendWebTargets(instance.url));
        void loadConnectionPolicy(instance);
      } else {
        sendWebAuth(instance.url, { forcedStatus: "none" });
      }
      sendToView(instance.url, { type: "tunnels.state", items: activeTunnels() });
      return;
    }

    case "tunnels.list":
    case "tunnels.refresh": {
      const personalToken =
        typeof message.token === "string" ? message.token.trim() : "";
      try {
        let items;
        if (personalToken) {
          tokens.set(instance.url, personalToken);
          items = await fetchTargetsWithToken(instance.url, personalToken);
        } else {
          const existing = tokens.get(instance.url);
          items = existing
            ? await fetchTargetsWithToken(instance.url, existing)
            : await desktopAuth.fetchTargets(
                instance.url,
                sessionFetch(record.session),
              );
        }
        runtimeFor(instance.url).targets = items;
        runtimeFor(instance.url).targetsAt = Date.now();
        runtimeFor(instance.url).targetsError = null;
        sendWebTargets(instance.url);
        sendWebAuth(instance.url, { forcedStatus: "success" });
        sendToView(instance.url, { type: "tunnels.state", items: activeTunnels() });
        sendState();
      } catch (error) {
        sendToView(instance.url, {
          type: "tunnels.error",
          url: instance.url,
          message: error.message,
        });
      }
      return;
    }

    case "tunnels.login": {
      void desktopAuth.login(
        instance,
        sessionFetch(record.session),
        record.session.cookies,
      );
      return;
    }

    case "tunnels.login.cancel":
      desktopAuth.cancel(instance.url);
      return;

    case "tunnels.logout":
      void desktopAuth.logout(instance.url).then(() => {
        const data = runtimeFor(instance.url);
        data.targets = null;
        data.targetsAt = 0;
        tokens.delete(instance.url);
        sendWebAuth(instance.url, {
          forcedStatus: "logout",
          message: "Sessione tunnel dimenticata.",
        });
        sendToView(instance.url, {
          type: "tunnels.state",
          items: activeTunnels(),
        });
        sendState();
      });
      return;

    case "tunnels.start": {
      try {
        const personalToken = tokens.get(instance.url);
        const targetList = personalToken
          ? await fetchTargetsWithToken(instance.url, personalToken)
          : await loadTargets(instance, { force: true });
        if (!targetList) throw new Error("Accedi per usare i tunnel.");
        const selection = tunnelSelection(
          targetList,
          Number(message.serverId),
          message.targetId ? Number(message.targetId) : null,
          message.serviceId ? Number(message.serviceId) : null,
        );
        const credential = localCredentialFor(instance, selection.server);
        const transport = await resolveTunnelTransport(
          instance,
          selection,
          credential,
        );
        await tunnels.start({
          id: `${Date.now()}-${crypto.randomBytes(6).toString("hex")}`,
          url: instance.url,
          instanceName: instance.name,
          server: selection.server,
          target: selection.target,
          service: selection.service,
          localPort: message.localPort,
          transport,
          credential,
        });
      } catch (error) {
        sendToView(instance.url, {
          type: "tunnels.error",
          url: instance.url,
          message: error.message,
        });
      }
      return;
    }

    case "tunnels.stop":
      tunnels.stop(String(message.id), instance.url);
      sendToView(instance.url, { type: "tunnels.state", items: activeTunnels() });
      return;

    case "tunnels.retries.cancel":
      return;

    case "desktop.download": {
      const url = typeof message.url === "string" ? message.url : "";
      if (!/^https?:\/\//i.test(url)) return;
      record.view.webContents.downloadURL(url);
      return;
    }

    case "desktop.download.blob":
      await saveBlobDownload(record, message);
      return;

    case "desktop.openExternal":
      try {
        await safeExternal(message.url);
      } catch (error) {
        sendToView(instance.url, {
          type: "tunnels.error",
          url: instance.url,
          message: `Apertura link non riuscita: ${error.message}`,
        });
      }
      return;

    default:
      return;
  }
}

function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    show: false,
    backgroundColor: "#0b0e13",
    icon: path.join(__dirname, "assets", "icon.png"),
    title: "InfraOrgIT",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition:
      process.platform === "darwin" ? { x: 18, y: 18 } : undefined,
    webPreferences: {
      preload: MANAGER_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow.loadFile("manager.html");
  mainWindow.once("ready-to-show", () => mainWindow.show());
  mainWindow.on("resize", () => {
    if (contentBounds) applyViewLayout();
  });
  mainWindow.on("closed", () => {
    attachedUrl = null;
    mainWindow = null;
    for (const record of windows.values()) {
      try {
        record.view.webContents.close();
      } catch {
        // already gone
      }
    }
    windows.clear();
    tabOrder = [];
    activeUrl = null;
    tunnels?.stopAll();
  });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://"))
      void shell.openExternal(url);
    return { action: "deny" };
  });
  return mainWindow;
}

function openStartupTabs() {
  const opens = instanceStore
    .list()
    .filter((instance) => instance.openAtStartup);
  for (const instance of opens) openTab(instance.url, { activate: false });
  if (opens.length > 0) activateTab(opens[0].url);
  else showLanding();
}

function buildMenu() {
  const isMac = process.platform === "darwin";
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { role: "hide" },
              { role: "hideOthers" },
              { role: "unhide" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: "File",
      submenu: [
        {
          label: "Apri connessione…",
          accelerator: "CmdOrCtrl+N",
          click: () => sendCommand("open-connection"),
        },
        { type: "separator" },
        {
          label: "Chiudi scheda",
          accelerator: "CmdOrCtrl+W",
          click: () => closeActiveTab(),
        },
        {
          label: "Chiudi finestra",
          accelerator: "CmdOrCtrl+Shift+W",
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
          },
        },
      ],
    },
    { role: "editMenu" },
    {
      label: "Vista",
      submenu: [
        {
          label: "Command palette",
          accelerator: "CmdOrCtrl+K",
          click: () => sendCommand("palette"),
        },
        {
          label: "Istanze",
          accelerator: "CmdOrCtrl+0",
          click: () => showLanding(),
        },
        {
          label: "Tunnel",
          accelerator: "CmdOrCtrl+T",
          click: () => sendCommand("toggle-drawer"),
        },
        { type: "separator" },
        { role: "reload" },
        { role: "toggleDevTools" },
        { role: "togglefullscreen" },
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  if (!isMac && mainWindow) mainWindow.setMenuBarVisibility(false);
}

function seedTestInstances() {
  if (!IS_TEST || instanceStore.list().length > 0) return;
  const base = process.env.PROTO_URL || "https://localhost:8443";
  instanceStore.add({
    name: "Produzione",
    url: base,
    environment: "Produzione",
    openAtStartup: true,
  });
  instanceStore.add({
    name: "Staging",
    url: process.env.PROTO_SECOND_URL || "https://staging.example.com",
    environment: "Staging",
    openAtStartup: false,
  });
  instanceStore.add({
    name: "Lab",
    url: "https://lab.example.com",
    environment: "Test",
    openAtStartup: false,
  });
}

async function startTestTunnels() {
  if (!IS_TEST) return;
  process.env.SSH_BIN = path.join(__dirname, "test", "fake-ssh.js");
  process.env.FAKE_SSH_LOG = path.join(__dirname, "test", ".run", "ssh.log");
  fs.mkdirSync(path.dirname(process.env.FAKE_SSH_LOG), { recursive: true });
  fs.writeFileSync(process.env.FAKE_SSH_LOG, "");
  const instance = instanceStore.list()[0];
  if (!instance) return;

  // The shell test exercises the tunnel creation form without a real
  // Keycloak device flow: seed an access token and the allowlist payload.
  desktopAuth.setTokens(
    instance.url,
    {
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAt: Date.now() + 3_600_000,
    },
    "session",
  );
  desktopAuth.fetchTargets = async (url) =>
    Array.isArray(runtimeFor(url).targets) ? runtimeFor(url).targets : [];
  desktopAuth.restore = async () => ({ mode: "silent" });
  runtimeFor(instance.url).targets = [
    {
      serverId: 1,
      serverName: "demo-app-01",
      environmentLabel: "Produzione",
      sshHost: "10.0.0.10",
      sshPort: 22,
      username: "demo",
      jumps: [],
      targets: [
        {
          serverApplicationId: 7,
          application: "orders-api",
          version: "1.4.2",
          targetHost: "127.0.0.1",
          targetPort: 8080,
          suggestedLocalPort: 18080,
        },
      ],
      services: [
        {
          id: 9,
          name: "postgres",
          mode: "Local",
          kind: "Tcp",
          enabled: true,
          autoStart: false,
          targetHost: "10.0.0.10",
          targetPort: 5432,
          localPort: 15433,
          remotePort: null,
          openPath: null,
        },
      ],
    },
    {
      serverId: 2,
      serverName: "demo-db-01",
      environmentLabel: "Staging",
      sshHost: "10.0.0.20",
      sshPort: 22,
      username: "demo",
      jumps: [],
      targets: [
        {
          serverApplicationId: 8,
          application: "billing-api",
          version: "2.0.0",
          targetHost: "127.0.0.1",
          targetPort: 9090,
          suggestedLocalPort: 19080,
        },
      ],
      services: [
        {
          id: 10,
          name: "redis",
          mode: "Dynamic",
          kind: "Tcp",
          enabled: true,
          autoStart: false,
          targetHost: null,
          targetPort: null,
          localPort: 16379,
          remotePort: null,
          openPath: null,
        },
      ],
    },
    {
      serverId: 3,
      serverName: "demo-app-02",
      environmentLabel: "Produzione",
      sshHost: "10.0.0.30",
      sshPort: 22,
      username: "demo",
      jumps: [],
      targets: [
        {
          serverApplicationId: 9,
          application: "metrics",
          version: "1.0.0",
          targetHost: "127.0.0.1",
          targetPort: 9100,
          suggestedLocalPort: 19100,
        },
      ],
      services: [],
    },
  ];
  const demoServer = (name, ip) => ({
    serverId: name === "demo-app-01" ? 1 : 2,
    serverName: name,
    environmentLabel: "Demo / Produzione",
    sshHost: ip,
    ipAddress: ip,
    sshPort: 22,
    username: "demo",
    jumps: [],
    targets: [],
    services: [],
  });
  try {
    const first = await tunnels.start({
      id: "demo-tunnel-active",
      url: instance.url,
      instanceName: instance.name,
      server: demoServer("demo-app-01", "10.0.0.10"),
      target: {
        serverApplicationId: 7,
        application: "orders-api",
        targetHost: "127.0.0.1",
        targetPort: 8081,
        suggestedLocalPort: 8081,
      },
      service: null,
      localPort: 18081,
    });
    console.log("TEST_TUNNEL_ACTIVE", first.id);
    await tunnels.start({
      id: "demo-tunnel-stopped",
      url: instance.url,
      instanceName: instance.name,
      server: demoServer("demo-db-01", "10.0.0.20"),
      target: null,
      service: {
        id: 9,
        name: "postgres",
        mode: "Local",
        kind: "Tcp",
        targetHost: "10.0.0.20",
        targetPort: 5432,
        localPort: 15432,
      },
      localPort: 15432,
    });
    setTimeout(() => tunnels.stop("demo-tunnel-stopped", instance.url), 300);
  } catch (error) {
    console.log("TEST_TUNNEL_SEED_FAIL", error.message);
  }
}

async function waitFor(condition, timeout = 15_000, interval = 250) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    if (await condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  return false;
}

async function captureScreenshot(contents, name) {
  const target = path.join(__dirname, "test", name);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      const image = await contents.capturePage();
      if (!image.isEmpty()) {
        fs.writeFileSync(target, image.toPNG());
        console.log("TEST_SCREENSHOT", target);
        return true;
      }
    } catch {
      // The compositor can be between frames; retry briefly.
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  console.log("TEST_SCREENSHOT_SKIP", target);
  return false;
}

async function runTest() {
  let failed = false;
  const check = (condition, label, detail = "") => {
    if (condition) {
      console.log("TEST_OK", label);
      return true;
    }
    failed = true;
    console.log("TEST_FAIL", label, detail);
    return false;
  };

  try {
    const first = instanceStore.list()[0];
    const record = recordFor(first.url);
    await waitFor(() => record?.loaded, 20_000);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const login = async () => {
      const url = record.view.webContents.getURL();
      if (!url.includes("/realms/")) return;
      console.log("TEST_LOGIN", "submitting local dev credentials");
      await record.view.webContents.executeJavaScript(`(() => {
        const user = document.querySelector("#username");
        const password = document.querySelector("#password");
        if (!user || !password) return false;
        user.value = ${JSON.stringify(process.env.PROTO_USER || "admin")};
        password.value = ${JSON.stringify(process.env.PROTO_PASSWORD || "dev-admin")};
        document.querySelector("#kc-login")?.click();
        return true;
      })()`);
      await new Promise((resolve) => setTimeout(resolve, 3500));
      await waitFor(
        () => !record.view.webContents.getURL().includes("/realms/"),
        15_000,
      );
    };
    await login();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await refreshInstanceData(first);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const toggleWebTheme = () =>
      record.view.webContents.executeJavaScript(`(() => {
        const button = [...document.querySelectorAll("button[aria-label]")].find((node) => /tema|theme/i.test(node.getAttribute("aria-label") || ""));
        if (!button) return false;
        button.click();
        return true;
      })()`);
    const setWebTheme = async (target) => {
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const current = await record.view.webContents.executeJavaScript(
          'localStorage.getItem("infraorgit-theme") || "system"',
        );
        if (current === target) return;
        await toggleWebTheme();
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    };

    createMainWindow();
    check(
      BrowserWindow.getAllWindows().length === 1,
      "duplicate window creation keeps one window",
      String(BrowserWindow.getAllWindows().length),
    );

    const state = publicState();
    check(state.instances.length === 3, "three demo instances", String(state.instances.length));
    check(state.tabs.length >= 1, "startup tab opened", String(state.tabs.length));
    check(state.instances[0].active === true, "landing tab active");
    check(
      state.instances[0].serverCount !== null,
      "server count loaded",
      String(state.instances[0].serverCount),
    );
    check(
      record.view.webContents.getURL().includes("/"),
      "instance loaded",
      record.view.webContents.getURL(),
    );

    const bridgeInfo = await record.view.webContents.executeJavaScript(
      "({explicit: typeof window.infraorgitDesktop, explicitSend: typeof window.infraorgitDesktop?.sendMessage, legacy: typeof window.external, legacySend: typeof window.external?.sendMessage, node: typeof window.require, process: typeof window.process})",
    );
    check(bridgeInfo.explicit === "object", "instance bridge exposed", JSON.stringify(bridgeInfo));
    check(bridgeInfo.explicitSend === "function", "instance sendMessage exposed");
    check(bridgeInfo.legacySend === "undefined", "no legacy desktop bridge");
    check(bridgeInfo.node === "undefined", "no node require in renderer");
    check(bridgeInfo.process === "undefined", "no process in renderer");

    const managerBridge = await mainWindow.webContents.executeJavaScript(
      "({manager: typeof window.desktopManager, node: typeof window.require, platform: window.desktopManager?.platform, shortcut: document.querySelector('[data-shortcut]')?.textContent})",
    );
    check(managerBridge.manager === "object", "manager bridge exposed", JSON.stringify(managerBridge));
    check(managerBridge.node === "undefined", "no node in manager");
    check(
      process.platform === "darwin"
        ? managerBridge.shortcut?.includes("⌘")
        : managerBridge.shortcut?.includes("Ctrl"),
      "platform command shortcut label",
      String(managerBridge.shortcut),
    );

    const i18n = await mainWindow.webContents.executeJavaScript(
      "({bridge: typeof window.desktopI18n, languages: window.desktopI18n?.languages.map((entry) => entry.code), lang: document.documentElement.lang, sample: window.desktopI18n?.translate('Tunnel attivi', 'en'), relative: window.desktopI18n?.translate('Oggi 14:30', 'de')})",
    );
    check(i18n.bridge === "object", "manager i18n exposed", JSON.stringify(i18n));
    check(
      i18n.languages?.join(",") === "en,it,fr,de,es",
      "manager languages",
      String(i18n.languages),
    );
    check(i18n.lang === "en", "manager default english", String(i18n.lang));
    check(
      i18n.sample === "Active tunnels",
      "manager english translation",
      String(i18n.sample),
    );
    check(
      i18n.relative === "Heute 14:30",
      "manager relative date translation",
      String(i18n.relative),
    );

    const invalid = await mainWindow.webContents.executeJavaScript(
      "window.desktopManager.addInstance({name:'Bad',url:'http://remote.example.com'}).then(() => 'accepted').catch((error) => error.message)",
    );
    check(invalid.includes("https"), "remote http rejected", invalid);

    const initialTheme = publicState().theme.preference;
    check(
      (await toggleWebTheme()) === true,
      "web theme toggle available",
    );
    await new Promise((resolve) => setTimeout(resolve, 600));
    const shellTheme = publicState().theme;
    const webDark = await record.view.webContents.executeJavaScript(
      'document.documentElement.classList.contains("dark")',
    );
    check(
      shellTheme.preference !== initialTheme,
      "shell follows the web theme",
      `${initialTheme} -> ${shellTheme.preference}`,
    );
    check(
      (shellTheme.resolved === "dark") === webDark,
      "shell and web theme agree",
      `${shellTheme.resolved} / webDark=${webDark}`,
    );
    // The README screenshots use the dark control-room shell, but the Web
    // page keeps the system icon visible in the instance screenshot.
    await setWebTheme("system");

    const palette = await mainWindow.webContents.executeJavaScript(`(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", {key: "k", metaKey: ${process.platform === "darwin"}, ctrlKey: ${process.platform !== "darwin"}, bubbles: true}));
      await new Promise((resolve) => setTimeout(resolve, 120));
      return {visible: !document.querySelector("#palette")?.hidden, items: document.querySelectorAll("#palette-list [role=option]").length};
    })()`);
    check(palette.visible === true, "command palette opens");
    check(palette.items > 2, "command palette has actions", String(palette.items));
    await captureScreenshot(mainWindow.webContents, "palette.png");
    await mainWindow.webContents.executeJavaScript(
      "document.querySelector('#palette-input').dispatchEvent(new KeyboardEvent('keydown', {key:'Escape', bubbles:true}))",
    );

    showLanding();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await captureScreenshot(mainWindow.webContents, "landing.png");

    await captureScreenshot(record.view.webContents, "instance.png");

    await setWebTheme("dark");
    sendCommand("toggle-drawer");
    await new Promise((resolve) => setTimeout(resolve, 600));
    const drawerState = await mainWindow.webContents.executeJavaScript(
      "({open: document.body.dataset.drawer === 'open', rows: document.querySelectorAll('[data-tunnel-id]').length, groups: document.querySelectorAll('[data-instance-group]').length, port: document.querySelector('[data-tunnel-id] .context-port')?.textContent || ''})",
    );
    check(drawerState.open === true, "tunnel drawer open");
    check(drawerState.rows >= 2, "drawer shows active and stopped rows", String(drawerState.rows));
    check(drawerState.groups >= 1, "drawer groups by instance");
    check(
      drawerState.port.includes("18081") || drawerState.port.includes("15432"),
      "drawer shows the local port",
      drawerState.port,
    );

    const newTunnel = await mainWindow.webContents.executeJavaScript(`(async () => {
      const details = document.querySelector(".new-tunnel");
      if (!details) return {missing: true};
      details.open = true;
      const search = details.querySelector('input[type="search"]');
      search.value = "10.0.0.20";
      search.dispatchEvent(new Event("input", {bubbles: true}));
      await new Promise((resolve) => setTimeout(resolve, 80));
      return {
        environments: [...details.querySelectorAll(".new-tunnel-env-title")].map((node) => node.textContent),
        servers: [...details.querySelectorAll(".new-tunnel-server-name")].map((node) => node.textContent),
        options: [...details.querySelectorAll(".new-tunnel-option")].map((node) => node.textContent),
        selected: details.dataset.selected,
        port: details.querySelector('input[type="number"]')?.value || "",
      };
    })()`);
    check(newTunnel.missing !== true, "new tunnel form present");
    check(
      newTunnel.environments.length === 1 &&
        newTunnel.environments[0] === "Staging",
      "new tunnel groups by environment",
      JSON.stringify(newTunnel.environments),
    );
    check(
      newTunnel.servers.length === 1 && newTunnel.servers[0] === "demo-db-01",
      "new tunnel search filters server",
      JSON.stringify(newTunnel.servers),
    );
    check(
      newTunnel.options.length === 2,
      "new tunnel search filters services",
      String(newTunnel.options.length),
    );
    check(
      newTunnel.selected.startsWith("target:2:"),
      "new tunnel selects a visible result",
      newTunnel.selected,
    );
    check(
      newTunnel.port === "19080",
      "new tunnel uses the suggested port",
      newTunnel.port,
    );

    const beforeNewService = await mainWindow.webContents.executeJavaScript(`(async () => {
      const details = document.querySelector(".new-tunnel");
      const search = details.querySelector('input[type="search"]');
      search.value = "";
      search.dispatchEvent(new Event("input", {bubbles: true}));
      await new Promise((resolve) => setTimeout(resolve, 80));
      return details.querySelectorAll(".new-tunnel-option").length;
    })()`);
    runtimeFor(first.url).targets[0].services.push({
      id: 11,
      name: "backup",
      mode: "Local",
      kind: "Tcp",
      enabled: true,
      autoStart: false,
      targetHost: "10.0.0.10",
      targetPort: 22,
      localPort: 15434,
      remotePort: null,
      openPath: null,
    });
    sendState();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const afterNewService = await mainWindow.webContents.executeJavaScript(
      'document.querySelectorAll(".new-tunnel-option").length',
    );
    check(
      afterNewService === beforeNewService + 1,
      "new tunnel picks up a new service",
      `${beforeNewService} -> ${afterNewService}`,
    );

    const created = await mainWindow.webContents.executeJavaScript(`(async () => {
      const details = document.querySelector(".new-tunnel");
      const search = details.querySelector('input[type="search"]');
      search.value = "orders-api";
      search.dispatchEvent(new Event("input", {bubbles: true}));
      await new Promise((resolve) => setTimeout(resolve, 80));
      details.querySelector('.new-tunnel-option[data-value="target:1:7"]')?.click();
      const port = details.querySelector('input[type="number"]');
      if (port) port.value = "19090";
      details.querySelector(".new-tunnel-form .row button")?.click();
      await new Promise((resolve) => setTimeout(resolve, 800));
      return {
        selected: details.dataset.selected,
        toast: document.querySelector("#toast")?.textContent || "",
      };
    })()`);
    check(
      created.selected === "target:1:7",
      "new tunnel keeps the searched selection",
      created.selected,
    );
    const tunnelCreated = await waitFor(
      () =>
        publicState().tunnels.some(
          (tunnel) => tunnel.localPort === 19090 && tunnel.status === "Active",
        ),
      6000,
    );
    check(
      tunnelCreated,
      "new tunnel started from the searchable form",
      created.toast,
    );

    await mainWindow.webContents.executeJavaScript(`(() => {
      const details = document.querySelector(".new-tunnel");
      const search = details?.querySelector('input[type="search"]');
      if (!search) return;
      search.value = "";
      search.dispatchEvent(new Event("input", {bubbles: true}));
    })()`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const envGroups = await mainWindow.webContents.executeJavaScript(`(() => {
      const details = document.querySelector(".new-tunnel");
      return details ? [...details.querySelectorAll(".new-tunnel-env-title")].map((node) => node.textContent) : [];
    })()`);
    check(
      new Set(envGroups).size === envGroups.length,
      "environment groups are unique",
      JSON.stringify(envGroups),
    );
    await new Promise((resolve) => setTimeout(resolve, 2600));
    await captureScreenshot(mainWindow.webContents, "drawer.png");

    activateTab(first.url);
    await record.view.webContents.loadURL(`${first.url}/tunnels`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const webTunnel = await record.view.webContents.executeJavaScript(
      "({bridge: typeof window.infraorgitDesktop, panel: Boolean(document.querySelector('[data-testid=\"desktop-tunnels-panel\"]')), text: document.body.innerText.slice(0, 120)})",
    );
    check(webTunnel.bridge === "object", "web tunnel page bridge");
    check(webTunnel.panel === true, "web /tunnels desktop panel", JSON.stringify(webTunnel));
    await captureScreenshot(record.view.webContents, "web-tunnels.png");

    const serverList = await mainWindow.webContents.executeJavaScript(
      `window.desktopManager.serverList(${JSON.stringify(first.url)})`,
    );
    check(serverList.authenticated === true, "shell IPC server list authenticated");
    check(serverList.items.length > 0, "shell IPC server list has rows", String(serverList.items.length));

    const added = await mainWindow.webContents.executeJavaScript(
      "window.desktopManager.addInstance({name:'Temporanea',url:'https://temp.example.com',environment:'Test'}).then((next) => next.instances.length)",
    );
    check(added === 4, "shell IPC adds an instance", String(added));
    const duplicate = await mainWindow.webContents.executeJavaScript(
      `window.desktopManager.addInstance({name:'Duplicata',url:${JSON.stringify(first.url)}}).then(() => 'accepted').catch((error) => error.message)`,
    );
    check(duplicate.includes("già presente"), "shell IPC rejects a duplicate", duplicate);
    const removed = await mainWindow.webContents.executeJavaScript(
      "window.desktopManager.removeInstance('https://temp.example.com').then((next) => next.instances.length)",
    );
    check(removed === 3, "shell IPC removes an instance", String(removed));

    const newModal = await mainWindow.webContents.executeJavaScript(`(async () => {
      document.querySelector("#new-instance").click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const visible = !document.querySelector("#modal").hidden;
      const title = document.querySelector("#modal-title").textContent;
      const kind = document.querySelector("#field-instanceKind");
      kind.value = "local";
      kind.dispatchEvent(new Event("change"));
      const localForm = document.querySelector("[name=localName]").closest("form");
      const localVisible = !localForm.hidden;
      document.querySelector("#modal-close").click();
      return {visible, title, localVisible, kinds: [...kind.options].length};
    })()`);
    check(newModal.visible === true, "new instance modal opens");
    check(newModal.title === "New instance", "new instance modal title", newModal.title);
    check(newModal.kinds === 2, "new instance modal offers remote and local", String(newModal.kinds));
    check(newModal.localVisible === true, "local instance form switches in", String(newModal.localVisible));

    const manageModal = await mainWindow.webContents.executeJavaScript(`(async () => {
      const card = [...document.querySelectorAll(".instance-card")].find((item) => item.textContent.includes("Produzione"));
      [...card.querySelectorAll("button")].find((button) => button.textContent === "Manage").click();
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const visible = !document.querySelector("#modal").hidden;
      const title = document.querySelector("#modal-title").textContent;
      const servers = document.querySelectorAll(".server-item").length;
      document.querySelector("#modal-close").click();
      return {visible, title, servers};
    })()`);
    check(manageModal.visible === true, "manage modal opens");
    check(manageModal.title === "Produzione", "manage modal title", manageModal.title);
    check(manageModal.servers > 0, "manage modal lists server anagrafica", String(manageModal.servers));

    const localCheck = await mainWindow.webContents.executeJavaScript(`(async () => {
      const card = document.querySelector(".instance-card");
      [...card.querySelectorAll("button")].find((button) => button.textContent === "Check").click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      const open = !document.querySelector("#modal").hidden;
      const grid = Boolean(document.querySelector("#modal-body .check-grid"));
      return {open, grid};
    })()`);
    check(localCheck.open && localCheck.grid, "local check modal opens", JSON.stringify(localCheck));
    await new Promise((resolve) => setTimeout(resolve, 700));
    await captureScreenshot(mainWindow.webContents, "local-check.png");
    await mainWindow.webContents.executeJavaScript(
      "document.querySelector('#modal-close').click()",
    );
    const localProbe = await mainWindow.webContents.executeJavaScript(
      `window.desktopManager.runCheck(
        "https://staging.example.com",
        {kind: "tcp", host: "127.0.0.1", port: 9, timeoutMs: 500},
      )`,
    );
    check(
      localProbe.kind === "tcp" && localProbe.ok === false,
      "local check IPC runs",
      JSON.stringify(localProbe),
    );

    const credentialsModal = await mainWindow.webContents.executeJavaScript(`(async () => {
      const key = [...document.querySelectorAll(".mini-button")].find((node) =>
        /Credenziali|Credentials/.test(node.title),
      );
      key.click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const open = !document.querySelector("#modal").hidden;
      const body = document.querySelector("#modal-body").textContent;
      document.querySelector("#modal-close").click();
      return {open, body};
    })()`);
    check(credentialsModal.open, "credentials modal opens");
    check(
      /Credenziali|Credentials|Nessuna credenziale|No credentials|Istanza non raggiungibile|Instance unreachable/.test(
        credentialsModal.body,
      ),
      "credentials modal renders",
      credentialsModal.body.slice(0, 80),
    );

    const picker = await mainWindow.webContents.executeJavaScript(`(async () => {
      document.querySelector("#tab-add").click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const visible = !document.querySelector("#modal").hidden;
      const title = document.querySelector("#modal-title").textContent;
      const rows = document.querySelectorAll(".connection-row").length;
      const create = [...document.querySelectorAll("#modal-footer button")]
        .find((node) => node.textContent === "New connection");
      create.click();
      await new Promise((resolve) => setTimeout(resolve, 150));
      const newTitle = document.querySelector("#modal-title").textContent;
      document.querySelector("#modal-close").click();
      return {visible, title, rows, newTitle};
    })()`);
    check(picker.visible === true, "top + opens the connection picker");
    check(picker.title === "Open connection", "connection picker title", picker.title);
    check(picker.rows === 3, "connection picker lists configured instances", String(picker.rows));
    check(picker.newTitle === "New instance", "picker opens the new connection form", picker.newTitle);

    const shortcuts = await mainWindow.webContents.executeJavaScript(`(async () => {
      const press = (key) => document.dispatchEvent(
        new KeyboardEvent("keydown", {key, metaKey: true, ctrlKey: true, bubbles: true}),
      );
      document.querySelector("#drawer-close").click();
      press("t");
      await new Promise((resolve) => setTimeout(resolve, 120));
      const drawer = document.body.dataset.drawer === "open";
      press("t");
      await new Promise((resolve) => setTimeout(resolve, 120));
      press("n");
      await new Promise((resolve) => setTimeout(resolve, 120));
      const pickerTitle = document.querySelector("#modal-title").textContent;
      document.querySelector("#modal-close").click();
      return {drawer, pickerTitle};
    })()`);
    check(shortcuts.drawer === true, "cmd+T opens the tunnel drawer");
    check(shortcuts.pickerTitle === "Open connection", "cmd+N opens the connection picker", shortcuts.pickerTitle);

    const drawerTools = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      if (document.body.dataset.drawer !== "open")
        document.querySelector("#tunnel-toggle").click();
      await wait(150);
      const input = document.querySelector("#drawer-search");
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype, "value").set;
      const type = async (value) => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", {bubbles: true}));
        await wait(180);
      };
      await type("db-01");
      const filteredGroups = document.querySelectorAll(".server-group").length;
      await type("");
      const allGroups = document.querySelectorAll(".server-group").length;
      const toggle = document.querySelector(".server-toggle");
      const group = toggle.closest(".server-group");
      const before = group.querySelectorAll(".tunnel-row").length;
      toggle.click();
      await wait(180);
      const collapsed = document.querySelector(".server-toggle");
      const after = collapsed.closest(".server-group")
        .querySelectorAll(".tunnel-row").length;
      const expanded = collapsed.getAttribute("aria-expanded");
      collapsed.click();
      await wait(180);
      const restored = document.querySelector(".server-toggle")
        .closest(".server-group").querySelectorAll(".tunnel-row").length;
      return {filteredGroups, allGroups, before, after, expanded, restored};
    })()`);
    check(drawerTools.filteredGroups === 1, "tunnel search filters server groups", String(drawerTools.filteredGroups));
    check(drawerTools.allGroups === 2, "tunnel search restores all groups", String(drawerTools.allGroups));
    check(drawerTools.before > 0 && drawerTools.after === 0, "server group collapses", JSON.stringify(drawerTools));
    check(drawerTools.expanded === "false", "collapsed server aria state", String(drawerTools.expanded));
    check(drawerTools.restored === drawerTools.before, "server group expands again", JSON.stringify(drawerTools));

    const instanceTools = await mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const toggle = document.querySelector(".instance-toggle");
      const group = toggle.closest(".instance-group");
      const before = group.querySelectorAll(".server-group").length;
      toggle.click();
      await wait(180);
      const collapsedToggle = document.querySelector(".instance-toggle");
      const after = collapsedToggle.closest(".instance-group")
        .querySelectorAll(".server-group").length;
      const expanded = collapsedToggle.getAttribute("aria-expanded");
      collapsedToggle.click();
      await wait(180);
      const restored = document.querySelector(".instance-toggle")
        .closest(".instance-group").querySelectorAll(".server-group").length;
      return {before, after, expanded, restored};
    })()`);
    check(instanceTools.before > 0 && instanceTools.after === 0, "instance group collapses", JSON.stringify(instanceTools));
    check(instanceTools.expanded === "false", "collapsed instance aria state", String(instanceTools.expanded));
    check(instanceTools.restored === instanceTools.before, "instance group expands again", JSON.stringify(instanceTools));

    const settingsModal = await mainWindow.webContents.executeJavaScript(`(async () => {
      document.querySelector("#settings-button").click();
      await new Promise((resolve) => setTimeout(resolve, 700));
      const modal = document.querySelector("#modal");
      const visible = !modal.hidden;
      const title = document.querySelector("#modal-title").textContent;
      const body = document.querySelector("#modal-body").textContent;
      const bodyEl = document.querySelector("#modal-body");
      const rect = modal.getBoundingClientRect();
      const style = getComputedStyle(modal);
      return {visible, title, body, rect: {width: rect.width, height: rect.height},
        display: style.display, zIndex: style.zIndex,
        scrollTop: bodyEl.scrollTop,
        activeLanguage: Boolean(document.activeElement?.closest?.(".language-options")),
        drawer: document.body.dataset.drawer};
    })()`);
    check(settingsModal.visible === true, "settings modal opens");
    check(settingsModal.scrollTop === 0, "settings modal opens at the top", String(settingsModal.scrollTop));
    check(settingsModal.activeLanguage === false, "settings modal does not focus the language picker");
    check(settingsModal.title === "Updates", "settings modal title", settingsModal.title);
    check(settingsModal.body.includes("Installed version"), "settings modal shows the version");
    check(settingsModal.body.includes("Download folder"), "settings modal shows the download folder");
    check(settingsModal.body.includes("Local instances"), "settings modal shows the local instances section");
    check(settingsModal.body.includes("Italiano"), "settings modal shows the language picker");
    await mainWindow.webContents.executeJavaScript(
      'document.querySelector("#modal-close").click()',
    );

    const secondTab = publicState().instances[1];
    activateTab(secondTab.url);
    await new Promise((resolve) => setTimeout(resolve, 1200));
    check(publicState().activeUrl === secondTab.url, "tab switch loads instance");
    showLanding();
    await new Promise((resolve) => setTimeout(resolve, 500));
    await setWebTheme("light");
    await captureScreenshot(mainWindow.webContents, "light.png");
    await setWebTheme("dark");

    console.log(failed ? "TEST_RESULT FAIL" : "TEST_RESULT PASS");
  } catch (error) {
    failed = true;
    console.log("TEST_RESULT FAIL", error.stack || error.message);
  } finally {
    tunnels?.stopAll();
    desktopAuth?.dispose();
    setTimeout(() => app.exit(failed ? 1 : 0), 800);
  }
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.whenReady().then(async () => {
    if (process.platform === "darwin" && app.dock)
      app.dock.setIcon(path.join(__dirname, "assets", "icon.png"));
    if (allowLoopbackCertificates) applyLoopbackPolicy(session.defaultSession);

    if (IS_TEST) {
      process.env.SSH_BIN = path.join(__dirname, "test", "fake-ssh.js");
      process.env.FAKE_SSH_LOG = path.join(__dirname, "test", ".run", "ssh.log");
    }

    instanceStore = new InstanceStore(
      path.join(app.getPath("userData"), "instances.json"),
    );
    settingsStore = new SettingsStore(
      path.join(app.getPath("userData"), "settings.json"),
    );
    tokenStore = new RefreshTokenStore({
      file: path.join(app.getPath("userData"), "desktop-auth.bin"),
      safeStorage,
    });
    await tokenStore.initialize();
    await tokenStore.load();
    credentialStorageProtected = Boolean(
      await safeStorage.isAsyncEncryptionAvailable().catch(() => false),
    );
    offlineCache = new OfflineCache({
      file: path.join(app.getPath("userData"), "offline-cache.bin"),
      safeStorage,
    });
    await offlineCache.initialize();
    outbox = new Outbox({
      file: path.join(app.getPath("userData"), "client-outbox.bin"),
      safeStorage,
    });
    await outbox.initialize();
    deviceIdentity = new DeviceIdentity({
      file: path.join(app.getPath("userData"), "device-identity.bin"),
      safeStorage,
      name: `${os.hostname()} (${process.platform})`,
    });
    await deviceIdentity.initialize();
    credentialVault = new CredentialVault({
      file: path.join(app.getPath("userData"), "credential-vault.bin"),
      safeStorage,
    });
    await credentialVault.initialize();

    const deviceClient = new DeviceAuthClient({
      fetchImpl: (input, init = {}) =>
        net.fetch(input, {
          ...init,
          signal: init.signal || AbortSignal.timeout(15_000),
        }),
    });
    desktopAuth = new DesktopAuth({
      deviceClient,
      tokenStore,
      openExternal: (url) => shell.openExternal(url),
      onChange: (url, snapshot) => {
        if (snapshot.theme && THEMES.includes(snapshot.theme)) {
          accountThemes.set(url, snapshot.theme);
          settingsStore.setTheme(snapshot.theme);
          if (!activeUrl || activeUrl === url) lastThemeUrl = url;
        }
        const record = recordFor(url);
        const fingerprint = JSON.stringify(snapshot);
        if (record) {
          const runtimeData = runtimeFor(url);
          if (fingerprint !== runtimeData.lastAuthSent) {
            const previous = runtimeData.lastAuthSent
              ? JSON.parse(runtimeData.lastAuthSent)
              : null;
            runtimeData.lastAuthSent = fingerprint;
            const justLoggedIn =
              previous?.status === "pending" && snapshot.status === "ready";
            sendWebAuth(url, {
              forcedStatus: justLoggedIn ? "success" : null,
            });
            if (snapshot.status === "ready" && snapshot.tunnelAccess) {
              const instance = instanceStore.get(url);
              if (instance) {
                void loadTargets(instance);
                void loadConnectionPolicy(instance);
              }
            }
          }
        }
        sendState();
      },
    });
    tunnelProjection = new TunnelProjection({ post: postTunnelProjection });
    // Node TLS ignores the OS keychain; private CA for the relay only.
    const relayCa = relayCaBundle({ userData: app.getPath("userData") });
    tunnels = new TunnelManager(
      () => {
        broadcastTunnels();
        if (!IS_TEST) tunnelProjection?.sync(tunnels.list());
      },
      {
        connectTarget,
        forwardOut,
        relayTarget: async (row) => {
          const target = new URL(row.url);
          return {
            url: relayUrl(
              row.url,
              row.server.serverId,
              row.service
                ? { serviceId: row.service.id }
                : { serverApplicationId: row.target.serverApplicationId },
              row.id,
            ),
            headers: await relayHeadersFor(row.url),
            // ws has its own TLS stack; mirror the loopback exception used by
            // the instance partition during local development.
            rejectUnauthorized: !(
              allowLoopbackCertificates && isLoopback(target.hostname)
            ),
            ca: relayCa,
          };
        },
      },
    );

    const localInstances = IS_TEST ? [] : settingsStore.localInstances;
    if (localInstances.length === 0 && process.env.DESKTOP_STANDALONE === "1")
      localInstances.push({ id: "default", name: "InfraOrgIT locale" });
    const previousInstances = instanceStore.list();
    for (const instance of previousInstances) {
      if (
        instance.environment === "Locale" &&
        instance.url.startsWith("http://127.0.0.1:")
      )
        instanceStore.remove(instance.url);
    }
    const localErrors = [];
    localStartupTask = (async () => {
      for (const local of localInstances) {
        if (quitting) break;
        try {
          const server = await startStandalone({
            app,
            safeStorage,
            root: __dirname,
            enabled: true,
            allowUnprotectedCredentialKey:
              settingsStore.allowUnprotectedCredentialKey,
            dataDirectory: localDataDirectory(local),
            logName: `standalone-api-${local.id}.log`,
            shouldAbort: () => quitting,
          });
          if (quitting) {
            await server?.stop();
            break;
          }
          if (!server) continue;
          standaloneServers.set(local.id, server);
          instanceStore.add({
            name: local.name,
            url: server.url,
            environment: "Locale",
            openAtStartup: localStartupFlag(previousInstances, local.name),
          });
          const localSession = session.fromPartition(partitionFor(server.url));
          const response = await localSession.fetch(
            `${server.url}/auth/local/session`,
            {
              method: "POST",
              headers: { "X-InfraOrgIT-Local": server.secret },
            },
          );
          if (response.status !== 204)
            throw new Error(
              `Bootstrap della sessione locale fallito (HTTP ${response.status}).`,
            );
        } catch (error) {
          if (!quitting)
            localErrors.push(`${local.name}: ${error?.message || String(error)}`);
        }
      }
      if (localErrors.length > 0 && !quitting)
        dialog.showErrorBox(
          "Istanze locali non avviate",
          localErrors.join("\n"),
        );
    })();
    await localStartupTask;
    localStartupTask = null;
    if (quitting) return;
    seedTestInstances();
    await startTestTunnels();
    createMainWindow();
    startupComplete = true;
    registerIpc();
    if (!IS_TEST) startUpdateScheduler();
    buildMenu();

    ipcMain.on("desktop-message", (event, raw) => {
      void handleDesktopMessage(event.sender, raw);
    });

    nativeTheme.on("updated", () => {
      if (activeThemePreference() === "system") applyThemeToManager();
    });

    openStartupTabs();
    authRenewTimer = setInterval(
      () => void renewOpenInstanceAuth(),
      AUTH_RENEW_INTERVAL,
    );
    setInterval(
      () => void keepOpenInstanceSessionsAlive(),
      SESSION_KEEPALIVE_INTERVAL,
    );
    setTimeout(() => void keepOpenInstanceSessionsAlive(), 30_000);
    setInterval(() => void flushOutbox(), OUTBOX_SYNC_INTERVAL);
    setTimeout(() => void flushOutbox(), 30_000);
    powerMonitor.on("resume", () => void renewOpenInstanceAuth());
    setTimeout(() => primeLandingCounts(), 1200);

    if (IS_TEST) {
      if (!activeUrl) activateTab(instanceStore.list()[0]?.url);
      setTimeout(() => void runTest(), 500);
    }
  });

  app.on("before-quit", (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    shuttingDown = true;
    quitting = true;
    if (authRenewTimer) clearInterval(authRenewTimer);
    for (const record of [...remoteConsoles.values()]) record.shell.close();
    tunnels?.stopAll();
    void (async () => {
      await localStartupTask?.catch(() => {});
      await Promise.all(
        [...standaloneServers.values()].map((server) => server.stop()),
      );
      // Publish the stopped sessions so the central /tunnels page does not
      // keep ghost rows until the stale cleanup runs.
      await tunnelProjection?.flush(2000);
      tunnelProjection?.dispose();
      desktopAuth?.dispose();
      await Promise.all(
        [tokenStore, offlineCache, outbox, credentialVault, deviceIdentity].map(
          (store) => store?.writing,
        ),
      );
      app.quit();
    })();
  });

  app.on("will-quit", () => {
    for (const server of standaloneServers.values()) server.killNow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" || quitting) app.quit();
  });

  app.on("activate", () => {
    if (!startupComplete) return;
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
      openStartupTabs();
    }
  });
}
