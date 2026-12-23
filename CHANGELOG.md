# Changelog

All notable changes to **Paseo Portal** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-23

Refined workspace entry points, independent per-port split preview tabs, smart External Browser guidance (with optional Tailscale direct open), Connection Mode status pill, and low-density row actions.

### Added
- **Smart External Browser modal & Connection Mode modal (`client/external-browser-modal.tsx`)**:
  - Live `discoverLocalControllerQuick` probe across `127.0.0.1:18765-18774` with automatic 1.5s polling while open; launches forwarding and closes automatically once a local Mac Portal controller is detected.
  - 2-step GUI install guide (`Settings → Plugins` → switch host to Mac & install Portal) paired with a compact inline CLI command (`paseo plugin install git:zwpride/paseo-portal`) and 1-click copy.
  - Optional **Tailscale Direct** action card when `tailscaleIp` is present and the service binds on the network (`bindScope === "network"`), or a quiet 1-line note explaining loopback-only (`127.0.0.1`) binding.
  - Clickable top-right **Mode Status Pill** in the Portal console header opening `ConnectionModeModal` (`In-App Preview Mode` vs `Local Forwarding Ready`) with host/local/transport/Tailscale details.
- **Workspace Header popover, independent per-port tabs & chat footer bar**:
  - Workspace header **Ports** popover grouping current-workspace services ahead of other running services with quick open and console jump.
  - Independent per-port split preview tabs inside the workspace panel.
  - Lightweight chat footer bar highlighting newly detected services with Split Preview, `↗ Browser`, and Dismiss actions.
- **Helpers & tests**: added `groupDetectedPortsForWorkspace` and `resolveTailscaleDirectUrl` in `client/portal-helpers.ts` with unit tests in `tests/client-ui-interactions.test.tsx`.

### Changed
- **Low-density VS Code / Linear row layout (`client/portal-screen.tsx`)**: each detected service row shows status dot, `:port`, label, compact badges (including `0.0.0.0` for network-bound services), and exactly 3 right-side controls: primary **Split Preview** / **Preview**, always-visible **`↗ Browser`**, and expandable **`⋯`** menu inside the row card (`Open in Tab`, `Desktop Tab`, `Copy URL`, `LAN`/`Private`, `Copy LAN URL`, `Edit`, `Stop`/`Ignore`).
- **Version bump**: synchronized `1.2.0` across `package.json` and `package-lock.json`.

## [1.1.0] - 2026-12-23

Single-install architecture: install **once** on the remote host and open remote web apps directly inside Paseo Web (`app.paseo.sh`), Desktop, and Mobile with an Enhanced Web Viewer — zero second install on Mac required.

### Added
- **Enhanced Paseo Web Viewer (`client/web-viewer.tsx` + `server/web-viewer.ts`)**:
  - Server-side loopback HTML/asset bundler (inlines relative CSS + `url(...)` assets, images/icons, JS, and ES module imports depth 2; handles `gzip`/`deflate`/`br` decompression with zip-bomb cap; follows same-port redirects; enforces strict loopback-only & blocks Portal internal ports).
  - Real-time RPC Virtual Browser Bridge (`portal.web.open`, `portal.web.fetch`, `portal.web.sse`, `portal.web.ws.subscribe`, `portal.web.ws.send`, `portal.web.ws.close`) proxying `fetch`, `XMLHttpRequest`, streaming `EventSource`/SSE, bidirectional text/binary `WebSocket` (with subprotocol negotiation), dynamic `<img>` relative URLs, `history.pushState`/`replaceState`, local `<a>` navigation, and `console`/runtime error capture inside `<HtmlFrame>`.
  - Developer browser chrome: multi-port tab bar, Back/Forward/Reload, editable `:port` + `/path` address bar, live HTTP status/latency/`SSE`/`WS` telemetry badge, responsive viewport presets (`Auto` / `1280` / `390`), and a collapsible **DevTools Drawer** (`Console` & `Network`) with 1-click **Copy diagnostics** formatted for pasting straight into Paseo Agent chat.
  - Dedicated `portal-web` workspace split panel: clicking **Open** in the Composer Pill or running `/ports <port> [path]` opens the live dashboard side-by-side (`beside`) next to the Agent conversation.
- **Unit tests (`tests/web-viewer.test.ts`)**: covers virtual URL normalization across `about:srcdoc` quirks, full dashboard HTML/CSS/PNG/JS bundling, RPC `fetch`, streaming SSE, bidirectional text/binary WebSocket + subprotocol negotiation, blocked-port and CRLF rejection, redirects, and CSP extraction.

### Changed
- **Zero-nag single-install UI**: removed the Mac install banner and Mac setup modal from `client/portal-screen.tsx`. Clicking **Open** opens directly in the Enhanced Web Viewer everywhere (`app.paseo.sh`, Desktop, Mobile). Paseo Desktop's native **Desktop Tab** and **Local Browser** forwarding remain as quiet optional secondary actions only when available.
- **Version bump**: synchronized `1.1.0` across `package.json`, `package-lock.json`, and `PortalService`.

## [1.0.0] - 2026-12-23

First stable Apache-2.0 open-source release by **zwpride**, delivering zero-config VS Code `PORTS` parity, dual open modes, and a hardened 4-transport engine.

### Added
- **Zero-config, zero-pairing discovery & 4-transport engine**: automatic host/port discovery via Paseo workspace metadata (`portal/auto-discovery`) with automatic transport selection across `Direct/Tailscale`, `SSH` stdio tunnel, `Paseo Relay` (`wss://relay.paseo.sh:443/ws`, `v=2`, `rt-<52>` preimage + `Noise_NK_25519_ChaChaPoly_SHA256`), and `Paseo RPC` binary bridge.
- **VS Code `PORTS` parity**: same-port local binding with dual-stack (`127.0.0.1` / `[::1]`) conflict fallback, live HTTP status & HTML `<title>` probing, `private` / `lan` visibility toggle with authenticated LAN share URL, live telemetry (transport, HTTP status, first-byte latency, active streams/WebSockets, byte counters), ignore/restore, custom labels & default paths, global & per-port auto-forward toggles, and workspace surfaces (split `Ports` panel, sidebar port badge, composer pill popover, `/ports` slash command).
- **Dual open modes with Mac setup wizard**: one-click Paseo Desktop built-in `Web` tab (works even without the Mac plugin installed) and system browser via local port forwarding, plus an interactive Mac setup wizard when the local controller is not yet detected.
- **Release packaging**: explicit `package.json` `"files"` allowlist for clean tarballs and synchronized `1.0.0` version metadata across `package.json` and `package-lock.json`.

### Fixed & Hardened
- **Cross-host workspace filtering**: scoped `useWorkspaces` lookups to the active host so opening Paseo Desktop built-in `Web` never targets a foreign host's workspace ID; wrapped `openBrowser` calls with explicit error feedback.
- **Local-host view port visibility**: retained and displayed local detected ports when viewing the local host itself (`__local__` selector), allowing direct local browser/Web launch even with zero paired remote hosts.
- **Auto-forward toggle sync & UI responsiveness**: kept the `autoForwardNewPorts` toggle synchronized between host state and the local controller, upgraded `ActionButton` tactile/loading feedback, added synchronous `ExternalLink` rendering on active forward URLs to avoid popup blockers, and surfaced errors via toasts across actions.
- **Browser PNA CORS preflight**: added Chromium Private Network Access (PNA) preflight support on the local controller so web clients such as `https://app.paseo.sh` can communicate cleanly with `127.0.0.1`.
- **Security & process hardening**: enforced atomic `0o600` config persistence (`0o700` directory), hardened SSH child process cleanup on disconnect/shutdown, and normalized `node-MainThread` / VS Code Web process detection in the port scanner.

### Licensing
- Released under the **Apache License 2.0** (`Copyright 2026 zwpride`), independent clean-room implementation (see `LICENSE` and `NOTICE`).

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
