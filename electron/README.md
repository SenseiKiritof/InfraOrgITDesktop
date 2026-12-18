# InfraOrgIT Desktop

Electron desktop shell for InfraOrgIT. The app opens a dark control-room
manager, then each InfraOrgIT instance in its own tab of the same window. Every
instance has a persistent Chromium session partition, so cookies and the BFF
login are isolated per URL.

![Manager with instance cards, tabs, command palette shortcut and tunnel drawer](../docs/screenshots/electron-landing.png)

The screenshots use fictitious demo instances, servers and tunnels.

## Features

- **Landing manager.** Instance cards show name, URL, environment, last use,
  server count and active tunnel count. **New instance**, **Open**,
  **Manage** and **Remove** are in the card; **Instances** returns home from
  any tab.
- **Instance tabs.** `+` creates a tab, switching tabs reuses the same main
  window, and **Open at startup** reopens selected tabs on launch. The landing
  screen remains the manager home.
- **Persistent sessions.** Each instance URL maps to
  `persist:instance-<hash>`; cookies never cross instances. A tab is a
  `WebContentsView`, so the shell chrome stays local while the SPA keeps its
  own navigation state.
- **Silent authentication.** At startup the desktop first checks
  `/api/session` through the instance partition. If the user already signed in
  from the Web tab, that BFF session is reused for the tunnel API and no
  Keycloak page appears. Without a BFF session it performs the OAuth 2.0 device
  flow with `infraorgit-mcp-desktop` and scopes
  `openid profile email offline_access mcp:read tunnels:operate`, opens the
  verification URL in the default browser, polls Keycloak and stores only the
  refresh token. The exchange at `POST /auth/desktop-session` extends the same
  seven-day BFF session every six hours and after system resume, so the user is
  not asked to log in again while the Keycloak offline token remains valid.
  Any failure falls back to the normal login page; a revoked or expired refresh
  token clears the local session.
- **Global tunnel drawer.** All instances in one place, grouped by instance
  and server. Each row shows `istanza · server · IP · porta locale`, an
  active/stopped state, and scoped start/stop/restart actions. Starting a
  tunnel uses only the API allowlist stored for that instance; a second tunnel
  on a busy local port is rejected before `ssh` starts. Start/stop/error and a
  30-second heartbeat are also posted to the instance, so the central
  `/tunnels` page shows the same session.
- **Server tunnel anagrafica.** The drawer and the manage dialog link to the
  existing Web server page (`/servers/{id}`) and the `/tunnels` page. The
  desktop does not duplicate the tunnel-service form.
- **Connection policy.** The instance admin page `/settings` (SystemAdmin)
  chooses `Server`, `Client` or `Auto` for the whole installation; `Auto` is
  the default. The desktop reads it before opening a tunnel, console, file
  session or action:
  - `Server`: the desktop opens a loopback listener and relays each TCP
    connection over a WebSocket to `GET /api/tunnels/relay`; the API node opens
    the SSH forward with the stored server credential. Only `Local` services
    and deployment targets are relayed. Console, console audit, files and
    actions run on the API.
  - `Client`: the system `ssh`/SFTP and `ssh2` open tunnels, console, files and
    actions with the local agent or a downloaded credential; `Local` tunnels
    work with both sources, while `Dynamic` and `Remote` require an agent key.
    No SSH connection starts from the server.
  - `Auto`: the desktop tests the first SSH hop (direct target or jump host).
    If it is reachable **and** a key-based agent or a downloaded credential is
    available it uses the client for every operation; otherwise it falls back
    to the server. A password credential without a downloaded copy relays.

  The policy is one row in the shared database, so a cluster with several API
  nodes uses the same mode everywhere. Relay connections are bound to the node
  that accepts the WebSocket; the load balancer must forward WebSocket upgrades
  and does not need sticky sessions because each local TCP connection opens
  its own relay. The central `/tunnels` page shows the transport (`Client` or
  `Server`) for every session; direct console/actions and file operations are
  also projected to the execution and audit logs.
- **Theme.** The shell inherits the account theme read from `/api/session`
  (falling back to `settings.json` before any instance is available). There is
  no desktop theme button: the Web app's toggle is the only control and cycles
  light, dark and system (the system icon follows the OS); its `theme.changed`
  message updates the shell immediately.
- **Tabs.** The top bar keeps one tab per open instance; `Cmd+W` on macOS and
  `Ctrl+W` on Windows/Linux closes the active tab and does nothing on the
  landing; `Cmd+Shift+W` / `Ctrl+Shift+W` closes the window.
- **Command palette.** `Cmd+K` on macOS and `Ctrl+K` on Windows/Linux, also in
  an instance tab. It opens instances, creates an instance, toggles the tunnel
  drawer, reloads the active tab and opens tunnel URLs.
- **Local instance.** **New instance → Local (this computer only)** adds a
  self-contained API on loopback with SQLite under `userData/standalone` and
  signs in the local SystemAdmin without Keycloak; new instances start on the
  next launch. **Settings → Local instances** lists and removes them. The
  sidecar is restarted once after an unexpected exit; the packaged app ships
  `Resources/standalone` and `Resources/web`.

  ![New instance dialog with the Local instance type selected](../docs/screenshots/electron-local-instance.png)

- **Credentials.** The manager enrolls an RSA device key, lists downloadable
  server credentials, stores device-encrypted payloads in the `safeStorage`
  vault only with `AllowOffline`, and uses them in memory for console,
  SFTP/files, actions and `Local` Client tunnels.
- **Offline work.** The encrypted inventory cache keeps tunnel targets, policy
  and counts; the local check form runs TCP/TLS/HTTP checks and uses a
  searchable server autocomplete. Check results and failed tunnel events are
  queued in the encrypted outbox and synchronized when the instance returns.
- **Updates.** The shell checks the latest GitHub release on startup and every
  six hours; **Settings → Updates** checks, downloads, verifies `checksums.txt`
  with `update-public.pem` and the archive SHA-256, then installs the package.
- **Downloads.** Server attachments use Chromium's native download into the
  configured folder (default: the user's Downloads) with a unique file name;
  progress, bytes and percentage are tracked per instance and shown in the
  management window. Generated API results and SFTP downloads use a native save
  dialog defaulting to the same folder. The Web file browser shows byte progress
  for direct SFTP downloads and uploads; larger uploads use the API path with
  the same percentage. **Settings → Download folder** changes the folder
  or restores the default. Dragging a remote file out of the SFTP panel uses
  Chromium's `DownloadURL`, which saves it through the same native download
  path.
- **Existing bridge.** The renderer still sees the narrow
  `window.infraorgitDesktop` bridge used by the download/tunnel panels of the
  Web app: `sendMessage`/`receiveMessage` of JSON strings only. No Node,
  `require`, `process` or `ipcRenderer` is exposed to the SPA.

![Command palette with instance, tunnel and application actions](../docs/screenshots/electron-command-palette.png)

![Instance tab rendered by the Web app inside the Electron shell in the dark theme](../docs/screenshots/electron-instance.png)

## Silent authentication sequence

1. On startup the main process checks `/api/session` through the instance
   partition. If the user already signed in from the Web tab, that BFF session
   is reused for the tunnel API and no Keycloak page appears.
2. Without a BFF session, “Accedi con Keycloak” starts the device flow: the main
   process calls the instance discovery document, requests a device code with
   PKCE S256 and opens `verification_uri_complete` with `shell.openExternal`.
3. The renderer only receives the user code and verification URL. The device
   code, PKCE verifier, access token and refresh token stay in the main
   process.
4. After approval, the refresh token is encrypted with Electron
   `safeStorage` into `userData/desktop-auth.bin`. The file contains only
   instance URL → refresh token; access tokens are never written.
5. On the next launch the main process refreshes the token with Keycloak, then
   calls `POST /auth/desktop-session` with
   `{ "refreshToken": "…" }` using `session.fromPartition(...).fetch`
   (`credentials: "include"`). Chromium stores the BFF `Set-Cookie` in that
   instance partition, and the tab loads the SPA directly.
6. The same exchange runs every six hours while an instance tab is open and
   after system resume. The API updates the existing desktop session and
   extends its seven-day cookie, so the login page only appears when the
   Keycloak offline token is revoked, expired or unavailable.
7. `401/404/502` or a network error fall back to the normal `/auth/login`
   page. Tokens are never sent to a renderer or written to `instances.json`.

The server side is `POST /auth/desktop-session` with the public desktop client
and `GET/PATCH /api/session[/theme]`. Tunnel endpoints accept either the BFF
session or a token with `tunnels:operate`.

![Global tunnel drawer grouped by instance and environment, with the searchable New tunnel form](../docs/screenshots/electron-tunnels.png)

The per-instance Web panel keeps the local tunnel detail; the drawer is the
multi-instance view, while start/stop/error and heartbeats are projected to the
central `/tunnels` page.

![Existing Web /tunnels panel with the desktop tunnel section](../docs/screenshots/electron-web-tunnels.png)

### Instance view recovery

A tab is never left on an empty page: an aborted navigation or a blank document
reloads once; a blank page after the retry, an HTTP error (`>= 400`), a crashed
renderer, an unresponsive page or a failed prepare show the instance stage with
the error and the “Riprova” action. Retry reloads the view and recreates it if
the web contents were destroyed. Failures and recoveries are appended to
`<userData>/logs/shell.log` (rotated at 2 MB). While a modal or the command
palette is open the native instance view is detached so the dialog stays
visible.

## Run

Requirements: Node 24+, npm, the local full stack (`make full` from
`AllInfraOrgIT`, `https://localhost:8443`) and a trusted Caddy CA, or the
development loopback exception.

```bash
cd electron
npm install
npm start
```

In development the shell accepts the local self-signed certificate only for
loopback hosts. Packaged builds require a trusted certificate; set
`DESKTOP_ALLOW_INSECURE_LOCALHOST=1` only for an explicit local test.

Chromium and Node use different trust stores: the instance tab reads the OS
keychain, the relay WebSocket (`ws`) does not. For a private CA, keep it
trusted by the OS and also put the root PEM at `<userData>/relay-ca.pem` or
point `DESKTOP_RELAY_CA` at it. Verification stays enabled and the bundle adds
the private root to Node's default roots.

Sign-in defaults to the Keycloak device flow: the system browser opens the
verification page, the app stores the offline token and the desktop session
lasts `Auth:DesktopSessionDays` (7 by default) with a renewal every six hours.
An existing web session is upgraded in the background the first time the tab
is prepared. If the device client is missing or the flow fails, the tab falls
back to the embedded Keycloak login. `DESKTOP_LOGIN_MODE=web` disables the
device flow entirely. The offline token is stored per Keycloak issuer, so every
instance that shares the same realm signs in once; instances backed by
different realms still need their own login.

While the manager is open, the main process pings `/api/session` every four
minutes (`DESKTOP_SESSION_KEEPALIVE_MS`) so a minimized window or a throttled
tab does not let the BFF session expire. After the app quits, a web session
follows Keycloak's SSO idle timeout; the device-flow offline token does not.

`DESKTOP_USER_DATA=/path` redirects all app files (instances, settings and the
encrypted token archive).

## Credentials

Each desktop installation generates an RSA-3072 key pair on first use. The
private key is encrypted with `safeStorage`; the public key is enrolled per
instance as a `DesktopDevice`. Credentials are marked `shared`
(installation-wide) or owned by a user; shared ones are downloadable by
operators of the environment where the credential is assigned, personal ones
only by their owner. A download is encrypted for the enrolled device (AES-256-GCM
payload, RSA-OAEP wrapped key), displayed in the manager's credential dialog and
never sent to a renderer. With `AllowOffline` the device-encrypted payload is
kept in the `safeStorage` vault; otherwise it stays in memory. Credential
version changes invalidate the cached copy, and a revoked device clears the
vault on the next enrollment attempt.

`localCredentialFor` decrypts the payload in the main process and attaches it
only to the in-memory target. Console (shell), SFTP/files and actions use it
through `ssh2`; `Local` Client tunnels create a loopback listener and forward
each connection with `forwardOut`. `Dynamic` and `Remote` tunnels reject a
downloaded credential with an explicit error because they need an agent key.
The credential is not stored in tunnel rows, command lines or logs, and a
restart resolves it from the vault again.

## Offline mode

When the InfraOrgIT instance is unreachable, the manager keeps working from the
last known inventory:

- `offline-cache.bin` (safeStorage-encrypted, no secrets) stores tunnel
  targets, the connection policy and server counts. There is no TTL: the data
  stays until an explicit logout, the instance is removed, or the user clears
  the app data.
- Tunnels are limited to the **Client** transport. The local `ssh`/`ssh2` path
  uses the agent for key-based credentials or a downloaded credential (including
  password credentials) for `Local` targets. `Dynamic`/`Remote` and tunnels
  without either source still require the server relay.
- "Verifica locale" runs TCP, TLS and HTTP checks from this Mac, or a TCP check
  from the first SSH jump host (`ssh -W`). The server field is a searchable
  autocomplete over the cached servers. Results and failed offline tunnel
  start/stop/error events go to an encrypted, hash-chained outbox; every five
  minutes (or immediately after an online check) they are posted to
  `/api/client-events` with idempotency and appear in `/audit` as
  `ClientCheck`/tunnel rows with `source=Desktop`. Unsynced events are dropped
  on logout or instance removal, together with the offline cache.
- Offline credential copies exist only when `AllowOffline` is enabled; they are
  dropped on logout, device revocation or a credential version change.
- Server relay, the embedded Web workspace and central tunnel projection are
  unavailable by definition; the drawer marks the instance `Offline` and shows
  when the cached data was captured.

The cache is removed on logout or instance removal; nothing is cached for an
instance that was never opened while authenticated.

## Tests

```bash
npm test                  # unit tests + Electron shell test (needs 8443 stack)
npm run test:unit         # fake-fetch device/session tests, stores, tunnel rules
npm run tunnel-test       # fake-ssh argument and lifecycle test
```

`npm test` writes screenshots to `test/*.png` (ignored) and exercises the real
tenant: login fallback, bridge, counts, command palette, drawer, `/tunnels`
panel, shell IPC and tab switching. The shell test seeds three fictitious
instances and a fake SSH process; it never opens a real tunnel. Set
`PROTO_USER`/`PROTO_PASSWORD` to override the local dev user.

The unit suite covers the device client (discovery, PKCE, polling,
`slow_down`, refresh, error mapping), the BFF session exchange (request body,
cookie landing, 401/404/502 fallback, no token in errors), device identity and
credential vault encryption, offline cache and outbox integrity, local checks,
ssh2 credential authentication, the safeStorage store, instance/settings
persistence and duplicate local-port protection.

`test/unit` runs with `node --test` and needs no display; the shell test starts
Electron and is what CI leaves out. `ci.yml` runs the unit suite and an
unsigned package build on Linux and Windows; `ci-macos.yml` runs the same on
macOS manually (`workflow_dispatch`), because hosted arm64 runners can be
unavailable.

## Package

The app is packaged with
[`@electron/packager`](https://github.com/electron/packager):

```bash
npm run package        # current platform and architecture
npm run package:mac    # darwin/arm64
npm run package:win    # win32/x64
npm run package:linux  # linux/x64
```

Output goes to `electron/dist/InfraOrgIT-<platform>-<arch>/`, with the app as
`InfraOrgIT.app` on macOS, `InfraOrgIT.exe` on Windows and `InfraOrgIT` on
Linux. The scripts select `assets/icon.icns`, `assets/icon.ico` or
`assets/icon.png` per platform; `python3 scripts/make-icons.py` regenerates
them from the brand mark. They enable `--asar`, overwrite an existing output
and ignore `test/`, `dist/`, `README.md`, `package-lock.json` and the packaging
scripts; production dependencies such as `ws` are packaged.

On macOS the script signs the app with the first available `Developer ID
Application` or `Apple Development` identity
(`security find-identity -v -p codesigning`, or `MACOS_SIGN_IDENTITY`). The
signature matters beyond distribution: the keychain ACL of the `safeStorage`
key records the app's code identity, so an ad-hoc bundle gets a new hash on
every rebuild and macOS shows the "wants to use the key" prompt again. A real
signature pins the ACL to the identifier and certificate instead. The sidecar
binary under `Contents/Resources/standalone` gets `scripts/entitlements.mac.plist`
(JIT and unsigned executable memory for the .NET host). Without an identity the
build still succeeds and stays ad-hoc, as before.

The `publish` workflow runs Electron Packager for all four release targets and
builds these archives:

| Platform | Archive | Contents |
|---|---|---|
| macOS Apple silicon | `InfraOrgIT-Desktop-<version>-osx-arm64.zip` | `InfraOrgIT.app` |
| macOS Intel | `InfraOrgIT-Desktop-<version>-osx-x64.zip` | `InfraOrgIT.app` |
| Windows x64 | `InfraOrgIT-Desktop-<version>-win-x64.zip` | `InfraOrgIT-win32-x64/` |
| Linux x64 | `InfraOrgIT-Desktop-<version>-linux-x64.tar.gz` | `InfraOrgIT-linux-x64/` |

Every archive ships with a `.sha256` file, and the release also publishes
`checksums.txt` signed with `UPDATE_SIGNING_KEY` (`checksums.txt.sig`). The
in-app updater verifies the signature against `update-public.pem`, refuses a
missing or invalid manifest, then checks the archive SHA-256 from the manifest
before installing. Code signing is applied only when the signing secrets are
configured: Developer ID, macOS notarization and Windows Authenticode are wired
in `publish.yml`, and without them the packages remain unsigned and need the
explicit Gatekeeper/SmartScreen confirmation described in the root README.

## Structure

```
main.js                   app lifecycle, main window, WebContentsView tabs, IPC
auth/login-policy.js      device-flow vs embedded web login choice
auth/device-client.js     OAuth device flow + PKCE, injected fetch/delay
auth/device-identity.js   RSA device key, safeStorage private key, payload decrypt
auth/session-client.js    /auth/desktop-session and /api/session contract
auth/refresh-store.js     safeStorage encrypted refresh-token file
auth/desktop-auth.js      BFF/device restore, tunnel access tokens
shell/instances.js        validation, atomic instances.json, old-list migration
shell/settings.js         atomic settings.json (theme fallback)
shell/credential-vault.js device-encrypted credential payloads, AllowOffline
shell/credential-rotation.js cached credential version reconciliation
shell/offline-cache.js    encrypted inventory/policy/counts snapshot
shell/outbox.js           encrypted hash-chained client-event queue
shell/view-recovery.js    tab error and blank-page recovery policy
standalone.js             local-instance sidecar lifecycle (bundled API + Web)
downloads.js              native download naming and progress tracking
i18n.js                   manager and drawer translations
local-checks.js           local TCP/TLS/HTTP checks, optional first jump host
ssh-client.js             ssh2 agent/credential connections, shell, SFTP, exec
tunnels.js                SSH argument builder, ssh2 local forward, relay, port guard
tunnel-projection.js      /api/tunnels start/stop/heartbeat projection
updates.js                GitHub release check, signed manifest verification, installer
update-public.pem         public key that verifies the update manifest signature
manager.html/js/css       control-room landing, tabs, drawer, palette, modal
preload.js                narrow SPA bridge, origin-gated
manager-preload.js        explicit shell IPC surface
scripts/                  packaging, macOS signing and icon generation
test/                     Electron shell test, fake SSH, unit tests
```

## Security boundaries and caveats

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true` for the
  manager, every instance view and both preloads.
- The SPA bridge is exposed only when the document origin equals the instance
  origin; Keycloak pages and external links loaded in the tab do not get it.
- External links open in the default browser. Remote instance URLs must use
  HTTPS; HTTP is accepted only for loopback development.
- The server relay accepts only a `serverId` plus an allowlisted `serviceId` or
  `serverApplicationId`; the target host and port are resolved server-side.
  `Dynamic` and `Remote` are rejected. The API checks `ServerOperator` on the
  environment, opens the SSH forward on `127.0.0.1` and relays bytes over the
  WebSocket. The stored server credential is used, not the user's agent, so
  this mode is a deliberate privilege boundary: only `Local` targets with a
  fixed host and port are reachable.
- Direct console/files/actions use `ssh2` with `SSH_AUTH_SOCK` (or the Windows
  OpenSSH named pipe) and fall back to a downloaded credential for the target
  hop. The credential stays in the main process, is used in memory and is never
  written to a command line or log. The API returns the stored host-key
  fingerprint; the first direct connection stores it through
  `/api/remote/host-key`, and later connections reject a mismatch. The API
  still authorizes the target (`ServerAdmin` for console/files,
  `ServerOperator` for actions) and records the execution/audit rows.
- safeStorage uses the macOS Keychain / Windows DPAPI / Linux Secret Service
  backend. If Linux has no keyring (`basic_text`), the store refuses to write
  and keeps the session in memory for that run. A native keychain wrapper is
  the next hardening step; safeStorage is the deliberate compromise for this
  implementation.
- The local 8443 stack serves `/auth/desktop-session`; the startup path reuses
  the instance BFF session when present and otherwise falls back to the device
  flow. The shell test uses seeded tunnel targets so it does not need a real
  SSH server.
- Keycloak refresh-token rotation can invalidate the copy stored in the BFF
  session if the API turns on `revokeRefreshToken`; the current realm leaves
  rotation reuse enabled. If rotation is enabled, the API should return the
  rotated token to the desktop or accept the access token.
- Tunnel definitions kept as “stopped” rows live in memory only. The OS port
  can still be occupied by another process; the app guards duplicate desktop
  tunnels and lets `ssh ExitOnForwardFailure` report the rest.
- Release packages are code-signed only when the signing secrets are
  configured (Developer ID, notarization and Authenticode are wired in
  `publish.yml`); otherwise macOS Gatekeeper and Windows SmartScreen warn on
  the first launch. The updater installs only from a signed `checksums.txt`
  manifest verified with `update-public.pem` and checks the archive SHA-256
  from that manifest.

## Packaging path

Release packaging uses Electron Packager (see the `package*` scripts and
`.github/workflows/publish.yml`). Keep the `preload`/IPC boundary, keep the
loopback certificate exception out of production, sign the macOS and Windows
builds, and keep the local manager page free of
remote content. Do not disable the Chromium sandbox to work around packaging.
