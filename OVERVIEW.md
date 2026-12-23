# Paseo Portal

VS Code-style local port forwarding for remote web apps, experiment dashboards, SSE streams, and WebSockets over end-to-end encrypted **Paseo Relay** — no SSH, VPN, public ports, or remote desktop required.

## Highlights

- **Relay-only transport**: Bridges `127.0.0.1` loopback web services through `wss://relay.paseo.sh:443/ws` (`v=2`) with `rt-<52>` preimage route authentication and mandatory `Noise_NK_25519_ChaChaPoly_SHA256` encryption (`minimumMode: "protected"`).
- **Full web protocol support**: Static assets, `GET`, `HEAD`, `POST`, query parameters, relative redirects, binary downloads, gzip responses, `ETag`/`304`, unbuffered Server-Sent Events (SSE), and bidirectional text/binary WebSockets with subprotocol negotiation.
- **Native local rendering**: All JS, Canvas charts, zooming, and filtering run natively in your Mac browser on `http://127.0.0.1:<freePort>/`.
- **Zero-SSH pairing & Agent hooks**: Pair once by switching the Paseo host picker; Agents receive `portal_register_preview` / `portal_unregister_preview` tools with user confirmation before exposure and automatic archive warnings/cleanup.
- **Enterprise proxy support**: Built-in `HTTPS_PROXY` / `HTTP_PROXY` / `NO_PROXY` support with automatic loopback bypass.
- **Clean-room Apache-2.0**: No code copied from AGPL plugins.
