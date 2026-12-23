# Paseo Portal

Zero-config, zero-pairing VS Code-style `PORTS` panel and local port forwarding for Paseo (`>=0.22.0`). Automatically discover remote web apps, experiment dashboards, SSE streams, and WebSockets — open them in Paseo Desktop's built-in `Web` tab or on your Mac's `127.0.0.1:<port>` without manual pairing codes or public ports.

## Highlights (v1.0.0)

- **Zero-config discovery & 4-transport E2EE engine**: Automatic host/port discovery via `portal/auto-discovery` workspace metadata, selecting the best transport across `Direct/Tailscale`, `SSH` stdio tunnel, `Paseo Relay` (`wss://relay.paseo.sh:443/ws`, `v=2`, `rt-<52>` preimage + `Noise_NK_25519_ChaChaPoly_SHA256`, `minimumMode: "protected"`), and `Paseo RPC` binary bridge.
- **Dual open modes**: Launch instantly in Paseo Desktop's built-in `Web` tab (works even without the Mac plugin installed) or bind real local ports for Chrome, Safari, Arc, `curl`, and local scripts (with an interactive Mac setup wizard if needed).
- **VS Code `PORTS` parity**: Same-port local binding with dual-stack conflict avoidance, HTTP status and `<title>` probing, `private` ↔ `lan` visibility with authenticated LAN share URLs, live telemetry, ignore/restore, labels/default paths, and global/per-port auto-forward toggles.
- **Workspace integration & Agent hooks**: Split `Ports` panel, sidebar port badges, composer pill popover, `/ports` slash command, `portal_register_preview` / `portal_unregister_preview` Agent tools, and archive lifecycle hooks.
- **Full web protocol & security hardening**: HTTP/HTTPS-proxied requests, gzip, `ETag`/`304`, unbuffered SSE, bidirectional text/binary WebSockets with subprotocol negotiation, `Host`/`Origin`/`Sec-Fetch-Site`/cookie checks, Chromium PNA CORS preflight for `app.paseo.sh`, atomic `0o600` config storage, and built-in `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` support.
- **Clean-room Apache-2.0**: Independent implementation (`Copyright 2026 zwpride`; see `LICENSE` and `NOTICE`).
