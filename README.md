<div align="center">

# Paseo Portal

**English** | [简体中文](README.zh-CN.md)

**Single-install enhanced in-app web viewer and VS Code-style `PORTS` panel for [Paseo](https://paseo.sh).**

Open, interact with, and debug remote loopback web apps directly inside Paseo Web, Desktop, and Mobile — with live HTTP, SSE, and WebSocket support, built-in DevTools, strict **1-host-1-view** isolation, and optional E2EE local port forwarding.

[![License: Apache-2.0](https://img.shields.io/badge/License-Apache%202.0-blue.svg)](LICENSE)
[![Paseo](https://img.shields.io/badge/Paseo-%3E%3D0.22.0-5B8DEF.svg)](https://paseo.sh)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](https://nodejs.org)
[![Release](https://img.shields.io/badge/Release-v0.4.1-success.svg)](https://github.com/zwpride/paseo-portal/releases/tag/v0.4.1)
[![Marketplace](https://img.shields.io/badge/Paseo%20Marketplace-zwpride%2Fportal-6E56CF.svg)](https://paseo.sh/plugins/zwpride/portal)

<br />

![Paseo Portal Interface](assets/screenshot-en.png)

[Quick Start](#installation) · [Architecture](#architecture) · [Features](#features-v041) · [Usage](#usage) · [Security](#security-boundaries) · [Contributing](#community--contributing) · [Changelog](CHANGELOG.md)

</div>

---

## Why Paseo Portal?

When an AI coding agent builds a dashboard, Jupyter notebook, Vite dev server, or experiment report on a remote Linux host, previewing it usually requires SSH port forwarding, VPNs, exposing public ports, or manually downloading static HTML exports.

**Paseo Portal** removes that friction:

- **Install once on the remote host**: Immediately preview and interact with remote `127.0.0.1` web apps inside `https://app.paseo.sh`, Paseo Desktop, and Mobile — no second install, no pairing code, no SSH tunnel, and no public port required.
- **Native client-side rendering & live data**: Your browser executes the page's JavaScript locally while streaming live JSON, Server-Sent Events (SSE), and bidirectional WebSockets over Paseo's existing RPC channel.
- **Zero-nag optional local forwarding**: When you also want `http://127.0.0.1:<port>` in Chrome, Safari, or `curl`, install Portal locally (or use explicit user-confirmed 1-click peer deployment) to unlock 4-transport end-to-end encrypted local forwarding.

---

## Installation

Requirements: **Paseo `>= 0.22.0`**, **Node.js `>= 22`**, macOS or Linux, and `npm` on the daemon `PATH` when installing from Git.

```bash
# Install from the official Paseo Plugin Marketplace
paseo plugin add zwpride/portal

# Or install the latest commit directly from GitHub
paseo plugin add git:zwpride/paseo-portal

# Or install from a local checkout
paseo plugin add /path/to/paseo-portal

# Verify status
paseo plugin ls
```

> **Offline / air-gapped environments**: Download the pre-bundled, unminified `paseo-portal-0.4.1.tar.gz` archive from [Releases](https://github.com/zwpride/paseo-portal/releases/tag/v0.4.1), extract it, and install the extracted directory with `paseo plugin add <extracted-dir>`. Ensure **Portal** is enabled under **Settings → Plugins**.

### Update, Reload & Uninstall

```bash
# Update to the latest revision
paseo plugin update paseo-portal

# Hot-reload during local development
paseo plugin reload paseo-portal

# Disable & remove
paseo plugin disable paseo-portal
paseo plugin remove paseo-portal

# Optional: remove persisted Portal state and keys
rm -rf "${PASEO_HOME:-$HOME/.paseo}/portal"
```

---

## Architecture

```text
+-----------------------------------------------------------------------------+
| Paseo Web (app.paseo.sh) / Paseo Desktop / Mobile                           |
| - 1-host-1-view: strictly scoped to the host selected in the top-right bar  |
| - Enhanced Web Viewer (PortalWebViewer: tabs, viewports, Console / Network) |
| - Workspace Ports popover, split portal-web panel, Composer Pill, /ports    |
+--------------------------------------+--------------------------------------+
                                       | Existing Paseo RPC (portal.web.*)
                                       | fetch / XHR / SSE / WebSocket
                                       v
+-----------------------------------------------------------------------------+
| Remote Paseo Portal Plugin (v0.4.1 — install once here)                     |
| - PortalWebViewerService (loopback HTML/CSS/JS/image bundler + SSE/WS proxy)|
| - Port scanner + HTTP status / <title> probe + internal-port protection     |
+--------------------------------------+--------------------------------------+
                                       | Loopback only by default (127.0.0.1 / ::1)
                                       v
+-----------------------------------------------------------------------------+
| Remote Loopback Web App (Dashboards / JupyterLab / Vite / Streamlit / APIs) |
+-----------------------------------------------------------------------------+
```

> **Optional Local Forwarding Mode**: When Portal is also running on your local computer, the top-right status pill switches to **Local Forward** and probes `127.0.0.1:18765-18774` automatically. This unlocks launching remote services in your external system browser or `curl` via encrypted 4-transport routing (`Direct/Tailscale` → `SSH` → `Paseo Relay` → `Paseo RPC`). Without a local controller, Portal stays in zero-setup **In-App Preview** mode.

---

## Features (v0.4.1)

| Feature | Description |
| --- | --- |
| **Single-install, all clients** | Install once on your remote host and open live dashboards inside Paseo Web (`app.paseo.sh`), Desktop, and Mobile |
| **1-host-1-view isolation** | `Portal · <Host>` strictly displays only the selected host's listening ports and scoped forwards; no cross-host leakage or stale tabs |
| **3-state Mode Status Pill** | Clearly distinguishes **This Machine**, **Local Forward**, and **In-App Preview**, with a popover showing controller, transport, and Tailscale details |
| **VS Code-style `PORTS` UX** | Workspace header `Ports` popover grouped into current workspace vs. other services, hoverable rows with `Split`, `↗`, and `⋯`, plus chat footer alerts |
| **Enhanced Web Viewer** | Multi-port tab bar, Back/Forward/Reload, unified `:port` + `/path` omnibox, live `HTTP 200 · latency · SSE / WS` badge, and `Auto / 1280 / 390` viewport presets |
| **Built-in DevTools Drawer** | Real-time `Console` & `Network` capture with color-coded statuses and 1-click **Copy diagnostics** formatted for pasting straight into Agent chat |
| **Full RPC Virtual Browser Bridge** | Server-side loopback inlining for CSS/images/JS/ES modules plus live `portal.web.*` proxies for `fetch`, `XHR`, streaming SSE, and bidirectional text/binary WebSockets (with subprotocol negotiation) |
| **User-confirmed 1-click peer install** | Ships unminified `assets/self-install.tar.gz` built from the same repo source; deploys over Paseo's native `terminals` API only after explicit click, with live logs and zero-CLI fallback |
| **Optional 4-transport E2EE forwarding** | Same-port preference, `private`/`lan` sharing with auth enforcement, and automatic selection across `Direct/Tailscale`, `SSH`, `Paseo Relay`, and `Paseo RPC` |

Additional documentation: [Architecture](docs/ARCHITECTURE.md) · [Install & Operations](docs/INSTALL_AND_OPERATIONS.md) · [App Compatibility](docs/APP_COMPATIBILITY.md) · [Acceptance Report](docs/ACCEPTANCE_REPORT.md)

---

## Usage

### Entry Points Inside Paseo

1. **Sidebar `Portal` screen**: Full host console showing detected listening services, unified `:port | /path` quick open bar, active forwards, and 3-state connection pill.
2. **Workspace header `Ports` button**: Grouped dropdown showing current-workspace services ahead of other running services on the host.
3. **Composer Pill (`:port`)**: Lightweight pill above the Agent input bar when services match the workspace directory; click a row to open a split preview beside the conversation.
4. **Slash command**: Run `/ports` to open the workspace `Ports` panel, or `/ports <port> [path]` (e.g. `/ports 8000 /report/`) to jump straight into a split `portal-web` preview tab.
5. **External Browser (`↗`)**: Opens directly on `127.0.0.1` when viewing your local machine, offers a **Tailscale Direct** link for `0.0.0.0` services when Tailscale is present, or guides you through optional local forwarding setup.

### Prompt Template for Remote Agents

Paste this into your remote Paseo Agent when asking it to build a dashboard:

```text
Create a lightweight web dashboard in the current directory compatible with Paseo Portal's Enhanced Web Viewer:
1. Bind strictly to 127.0.0.1 and respect the PORT environment variable (default 8000).
2. Use relative URLs for all HTML, CSS, JS, images, API fetches, SSE streams, and WebSockets (e.g., ./app.js, ./api/metrics, ./events). Never hardcode http://127.0.0.1:<port>.
3. Use relative paths for backend redirects (e.g., /report/).
4. Include a clear HTML <title> so Portal labels the port automatically.
5. For WebSockets, derive ws:/wss: from location.protocol and connect using a relative path.
```

---

## Security Boundaries

- **Loopback-only upstream by default**: Both the in-app Web Viewer and the remote forwarding node only connect to `127.0.0.1` and `::1`, and explicitly block Portal's own internal control ports.
- **Strict local ingress protection**: The local forwarding server enforces `Host` (DNS rebinding defense), `Origin`, and `Sec-Fetch-Site` validation, bootstrapping an `HttpOnly`, `SameSite=Lax` session cookie from a one-time token. Non-loopback requests under `lan` visibility always require authentication.
- **Metadata & storage scope**: Auto-discovery summaries are written under workspace metadata key `portal/auto-discovery` and Agent preview registrations under `portal/previews`. Persisted keys and settings live under `${PASEO_HOME:-$HOME/.paseo}/portal` (`0o700` dir / `0o600` file).
- **Auditable self-install archive**: `assets/self-install.tar.gz` is built with `minifyWhitespace: false` and `minifySyntax: false` so every line is human-readable and verifiable by both users and the `getpaseo/plugins` security review process.

---

## Development & Showcase Suite

```bash
npm install
npm run build:self-bundle      # Rebuild deterministic, unminified assets/self-install.tar.gz
npm run typecheck              # TypeScript checks across client, server, shared, and tests
npm run check:bundles          # Client/server boundary & forbidden-global checks
npm test                       # Full Vitest suite (11 files / 78 tests)
```

Try the included zero-dependency interactive preview apps locally:

```bash
npm run demo:start             # Experiment comparison dashboard on http://127.0.0.1:18000/report/
npm run showcase:start         # 3 showcase apps:
                               #   :18081 LLM SSE Streaming Playground
                               #   :18082 60FPS Particle Gravity Canvas
                               #   :18083 WebSocket RTT Oscilloscope & Topology Demo
```

---

## Community & Contributing

**We'd love for you to try Paseo Portal!** Compatibility reports across frameworks (JupyterLab, Streamlit, TensorBoard, Vite, Gradio, Marimo, custom dashboards), UI suggestions, bug reports, and pull requests are all warmly welcome.

- **Report bugs or request features**: Open a [GitHub Issue](https://github.com/zwpride/paseo-portal/issues) with your Paseo version, framework/app name, reproduction steps, and redacted output from **DevTools → Copy diagnostics**.
- **Submit a PR**: Read [CONTRIBUTING.md](CONTRIBUTING.md) for the development workflow, Marketplace rules, and PR checklist. Please ensure `npm run build:self-bundle && npm run typecheck && npm run check:bundles && npm test` passes before opening a PR.
- **License**: Released under the [Apache License 2.0](LICENSE), `Copyright 2026 zwpride` (see [NOTICE](NOTICE)).
