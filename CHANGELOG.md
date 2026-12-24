# Changelog

All notable changes to **Paseo Portal** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.1] - 2026-12-24

### Fixed
- **Self-install bundle `ws` masking crash on older Node runtimes (`scripts/build-self-bundle.ts`, `scripts/check-bundles.ts`)**: fixed `bufferutil` / `utf-8-validate` optional addon stubs that returned `{ default: null }` instead of throwing `MODULE_NOT_FOUND`, which caused `ws.send()` to throw `TypeError: bufferUtil.mask is not a function` on frames `>= 48` bytes (including the 216-byte `e2ee_hello` Noise NK handshake) on embedded Node runtimes without `node:http.websocketMask`. Defined `WS_NO_BUFFER_UTIL` / `WS_NO_UTF_8_VALIDATE` at bundle time and added a bundle check guard plus a runtime regression test.
- **Handshake diagnostics & cold-start/reconnect `GET`/`HEAD` readiness (`server/remote-node.ts`, `server/client-node.ts`)**: logged sanitized error details on Noise handshake rejection/early socket close, and waited briefly for reconnection on idempotent `GET`/`HEAD` requests and WebSocket upgrades while keeping `POST`/mutating requests fail-fast (`503`) to prevent accidental replay.
- **`RpcBridgeRelay` lifecycle (`client/portal-screen.tsx`)**: stabilized `useRpc` refs so re-renders never tear down active bridge sockets, added a 12s retry cooldown on close/error, and waited until `reconnectAttempt >= 2` before activating the RPC fallback so initial Direct/Relay handshakes are not interrupted.

### Added
- **One-click local controller upgrade (`client/portal-screen.tsx`, `client/locales/*.json`)**: when viewing a remote host whose Portal version differs from the local controller (`v0.4.0` → `v0.4.1`), displays an inline update card with live diagnostic logs and automatic post-upgrade bundle re-sync and reconnect.

## [0.4.0] - 2026-12-24

Consolidated pre-1.0 release delivering the single-install Enhanced Paseo Web Viewer, workspace entry points, bidirectional one-click cross-host installer (with zero-CLI fallback and live diagnostic logs), local-host target filtering, offline manual install fallback, and the 3-page interactive showcase suite.

### Fixed & Hardened (`0.4.0`)
- **Bulletproof 1-click peer host installer (`client/peer-installer.ts`, `scripts/build-self-bundle.ts`)**:
  - Switched primary archive transport from fire-and-forget PTY stdin writes (which overflowed macOS XNU's 1 KB `TTYHOG` ring buffer and dropped `__PORTAL_EOF__`) to direct `argv` positional arguments, cutting `assets/self-install.tar.gz` size via `esbuild` minification (`minifyWhitespace` / `minifySyntax` / `keepNames`) and verifying decoded byte length before extraction.
  - Fixed POSIX shell escape bug (`line=${line%\r}` stripped trailing base64 `r` characters); added stop-and-wait ACKed `<= 512`-byte stdin fallback using `tr -d ' \t\r\n'` if `createTerminal` ever rejects large `args`.
  - Added login-shell (`zsh -lc` / `bash -lc`) `PATH` lookup for `paseo`, plus a zero-CLI `ownerEndpoint` Unix-socket WebSocket fallback (via `python3` stdlib) for DMG `Paseo.app` installations without `@getpaseo/cli`.
  - Captured full terminal scrollback (`start: 0, stripAnsi: true`), surfaced full `paseo plugin install` output, delayed terminal exit to avoid PTY truncation races, and returned structured `PeerInstallError` logs to the UI.
- **Local machine filtering in `ExternalBrowserModal` (`client/external-browser-modal.tsx`, `client/peer-installer.ts`)**: classified online peers by workspace/project paths and host labels so remote Linux servers (`cl-0`, `PJLab`) are no longer listed as `"Install & open browser"` targets on macOS.
- **Live install & diagnostic logs UI**: added expandable monospace install logs with 1-click **Copy diagnostic logs** in both `ExternalBrowserModal` and `PortalScreen` reverse-install banner, auto-expanded on any failure.
- **Offline manual install fallback**: fixed `showManual` hydration and removed the misplaced pulsing auto-detect indicator outside collapsed manual install; added 1-click **Download offline bundle (`paseo-portal-0.4.0.tar.gz`)**, working local `tar -xzf && paseo plugin install` command, and manual **Recheck local connection** button (keeping `git:zwpride/paseo-portal` as a secondary note until published).
- **Versioning**: reset release versioning back to `0.x` (`0.4.0`) and removed unpushed local `v1.*` tags.
- **Cross-host workspace filtering & local controller security**: scoped `useWorkspaces` lookups to the active host, retained local detected ports under `__local__`, added Chromium Private Network Access (PNA) CORS preflight support, enforced atomic `0o600` config persistence (`0o700` dir), hardened SSH child cleanup, and normalized `node-MainThread` / VS Code Web scanner labels.

### Added
- **Enhanced Paseo Web Viewer (`client/web-viewer.tsx`, `server/web-viewer.ts`)**:
  - Server-side loopback HTML/asset bundler (inlines relative CSS + `url(...)`, images/icons, JS, ES module imports depth 2; handles `gzip`/`deflate`/`br` with zip-bomb cap; same-port redirects; strict loopback-only & internal-port blocking).
  - Real-time RPC Virtual Browser Bridge (`portal.web.open`, `portal.web.fetch`, `portal.web.sse`, `portal.web.ws.subscribe`, `portal.web.ws.send`, `portal.web.ws.close`) proxying `fetch`, `XMLHttpRequest`, streaming `EventSource`/SSE, bidirectional text/binary `WebSocket` (with subprotocol negotiation), dynamic `<img>` URLs, `history.pushState`/`replaceState`, local `<a>` navigation, and `console`/runtime error capture inside `<HtmlFrame>`.
  - Multi-port tab bar, Back/Forward/Reload, editable `:port` + `/path` address bar, telemetry badge, viewport presets (`Auto` / `1280` / `390`), collapsible `Console / Network` DevTools drawer with 1-click **Copy diagnostics**, and dedicated `portal-web` workspace split panel.
- **Workspace Header popover, independent per-port tabs, chat footer bar & low-density rows (`client/external-browser-modal.tsx`, `client/portal-screen.tsx`)**:
  - Smart External Browser modal with silent background `127.0.0.1:18765-18774` probing, optional **Tailscale Direct** action card (`bindScope === "network"`), clickable top-right **Mode Status Pill** (`ConnectionModeModal`), workspace header **Ports** popover, independent per-port split preview tabs, chat footer bar, and 3-control rows (`Preview` / `Split Preview`, `↗ Browser`, expandable `⋯`).
- **Pre-bundled zero-`node_modules` self-install archive (`assets/self-install.tar.gz`)**: built by `scripts/build-self-bundle.ts` (`npm run build:self-bundle`), exposed via `portal.self.bundle` RPC (`server/self-bundle.ts`).
- **Interactive showcase suite (`examples/showcase-suite/server.ts`, `npm run showcase:start`)**: 3 zero-external-asset pages on `127.0.0.1`: `:18081` **LLM 推理流式游乐场**, `:18082` **粒子引力场 · 60FPS 交互沙盒**, and `:18083` **API 测速与响应式看板**.
- **Release packaging**: explicit `package.json` `"files"` allowlist for clean Apache-2.0 tarballs (`Copyright 2026 zwpride`).

## [0.3.0] - 2026-12-23

### Added
- VS Code `PORTS` alignment: same-port local binding with conflict avoidance and editable local port rebinding.
- Lightweight HTTP status and HTML `<title>` probing (`server/port-probe.ts`) with caching, timeout, and 16 KiB sniff cap.
- Per-port attribute rules (label, default path, auto-forward, ignore/restore) and global `autoForwardNewPorts` / `notifyOnNewPort` settings.
- `private` (`127.0.0.1`) ↔ `lan` (`0.0.0.0`) visibility toggle with mandatory session authentication on non-loopback requests.
- Real-time forward telemetry (transport, status code, latency, active streams/WebSockets, traffic bytes).
- Workspace surfaces: split `Ports` panel, sidebar port badge, composer pill popover, and `/ports` slash command.

## [0.2.0] - 2026-12-23

### Added
- Zero-config auto-discovery via `portal/auto-discovery` workspace metadata (`server/paseo-sync.ts`) and automatic migration from v0.1.0 configs (`zeroConfigMigrated`).
- Listening port scanner (`server/port-scanner.ts`) and candidate direct TCP endpoint discovery (`server/net-discovery.ts`, prioritizing Tailscale over LAN).
- Multi-transport engine supporting `Direct/Tailscale`, `SSH` stdio tunnel, `Paseo Relay`, and `Paseo RPC` binary bridge (`shared/bridge-codec.ts`).
- Loopback `LocalControllerServer` (`127.0.0.1:18765-18774`) allowing the Paseo client UI to drive local forwards seamlessly across hosts.

## [0.1.0] - 2026-12-23

### Added
- Initial Relay-only port forwarding plugin over `wss://relay.paseo.sh:443/ws` (`v=2`) with `rt-<52>` preimage route authentication and `Noise_NK_25519_ChaChaPoly_SHA256` (`minimumMode: "protected"`).
- Custom 15-byte binary multiplexing protocol with 512 KiB per-stream credit flow control, HTTP/SSE streaming, and bidirectional text/binary WebSocket bridging with subprotocol negotiation.
- Loopback ingress security (`Host`, `Origin`, `Sec-Fetch-Site`, `HttpOnly` session cookie), upstream header rewriting, enterprise `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` tunnel agent, and log redaction.
- Agent tools (`portal_register_preview`, `portal_unregister_preview`), workspace archive lifecycle hooks, `SafeStaticServer`, example experiment dashboard, and real-Relay acceptance/benchmark/compatibility scripts (`docs/artifacts/*.json`).
