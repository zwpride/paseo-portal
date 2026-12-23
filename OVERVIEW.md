# Paseo Portal

Single-install Enhanced Paseo Web Viewer and VS Code-style `PORTS` panel for Paseo (`>=0.22.0`). Install once on your remote host to discover listening services and open live dashboards directly inside Paseo Web (`app.paseo.sh`), Desktop, and Mobile — no Mac plugin install, pairing code, or public port required.

## Highlights (v1.3.0)

- **Bidirectional 1-click peer host install (`Mac ↔ Linux`)**: Pre-bundled zero-`node_modules` `assets/self-install.tar.gz` deployed directly over Paseo's native `terminals` API via `portal.self.bundle` — no `npm`, `git`, or internet required on the target host.
- **Interactive showcase suite (`npm run showcase:start`)**: 3 ready-to-preview apps on `127.0.0.1:18081-18083` (LLM SSE streaming playground, 60FPS particle gravity canvas, WebSocket RTT oscilloscope & multi-page topology demo).

- **Single-install UX with Mode Status Pill**: Works out of the box from a single installation on the remote host across Paseo Web, Desktop, and Mobile, with a quiet clickable pill (`In-App Preview Mode` / `Local Forwarding Ready`) displaying host, local controller, transport, and Tailscale details.
- **Workspace Header Popover, Per-Port Tabs & Chat Footer**: Grouped `Ports` popover (`Current workspace` / `Other running services`), independent per-port split preview tabs, and a lightweight chat footer bar for newly detected services.
- **Smart `↗ Browser` & Tailscale Direct**: Always-visible external browser action probes local forwarding (`18765-18774`), highlights a **Tailscale Direct** link for network-bound (`0.0.0.0`) services when available, or opens a 2-step GUI Mac install guide with live auto-detection.
- **Low-density VS Code / Linear rows**: Clean service rows with status dot, compact badges (`HTTP`, `Workspace`, `0.0.0.0`), and 3 controls (**Split Preview / Preview**, **`↗ Browser`**, inline expandable **`⋯`** menu).
- **Enhanced Paseo Web Viewer**: Multi-port tabs, Back/Forward/Reload, editable `:port` + `/path` bar, live HTTP status/latency/`SSE`/`WS` badges, viewport presets (`Auto` / `1280` / `390`), and a collapsible `Console` / `Network` DevTools drawer with 1-click **Copy diagnostics** to paste straight into Agent chat.
- **Full RPC Virtual Browser Bridge**: Server-side loopback HTML/CSS/JS/image/ES-module bundler paired with live `portal.web.*` RPC proxies for `fetch`, `XMLHttpRequest`, unbuffered SSE (`EventSource`), bidirectional text/binary `WebSocket` (with subprotocol negotiation), SPA navigation, and runtime error capture.
- **Split-panel workspace integration**: Dedicated `portal-web` split panel opened side-by-side next to the Agent conversation via the Composer Pill, `Ports` panel, or `/ports <port> [path]`.
- **Optional 4-transport local forwarding**: Full E2EE local binding (`Direct/Tailscale`, `SSH`, `Paseo Relay`, `Paseo RPC`), same-port preference, and `private`/`lan` sharing when running locally.
- **Clean-room Apache-2.0**: Independent implementation (`Copyright 2026 zwpride`; see `LICENSE` and `NOTICE`).
