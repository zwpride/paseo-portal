# Paseo Portal

Single-install Enhanced Paseo Web Viewer and VS Code-style `PORTS` panel for Paseo (`>=0.22.0`). Install once on your remote host to discover listening services and open live dashboards directly inside Paseo Web (`app.paseo.sh`), Desktop, and Mobile — no Mac plugin install, pairing code, or public port required.

## Highlights (v1.1.0)

- **Single-install, zero-nag UX**: Works out of the box from a single installation on the remote host across Paseo Web, Desktop, and Mobile, with optional local port forwarding shown quietly only when a local daemon controller is detected.
- **Enhanced Paseo Web Viewer**: Multi-port tabs, Back/Forward/Reload, editable `:port` + `/path` bar, live HTTP status/latency/`SSE`/`WS` badges, viewport presets (`Auto` / `1280` / `390`), and a collapsible `Console` / `Network` DevTools drawer with 1-click **Copy diagnostics** to paste straight into Agent chat.
- **Full RPC Virtual Browser Bridge**: Server-side loopback HTML/CSS/JS/image/ES-module bundler paired with live `portal.web.*` RPC proxies for `fetch`, `XMLHttpRequest`, unbuffered SSE (`EventSource`), bidirectional text/binary `WebSocket` (with subprotocol negotiation), SPA navigation, and runtime error capture.
- **Split-panel workspace integration**: Dedicated `portal-web` split panel opened side-by-side next to the Agent conversation via the Composer Pill, `Ports` panel, or `/ports <port> [path]`.
- **Optional 4-transport local forwarding**: Full E2EE local binding (`Direct/Tailscale`, `SSH`, `Paseo Relay`, `Paseo RPC`), same-port preference, and `private`/`lan` sharing when running locally.
- **Clean-room Apache-2.0**: Independent implementation (`Copyright 2026 zwpride`; see `LICENSE` and `NOTICE`).
