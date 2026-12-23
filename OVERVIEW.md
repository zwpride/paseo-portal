# Paseo Portal

Paseo Portal adds a VS Code-style Ports panel and an enhanced in-app web viewer to Paseo. Install it on a remote host once to discover listening loopback web services and preview them inside Paseo Web, Desktop, and Mobile without opening public ports or configuring SSH tunnels manually.

Each host view shows only the ports detected on that host, keeping multiple connected machines isolated under Paseo's native host selector.

## How it works

Portal supports two operating modes that share the same port list and preview interface:

- **In-app preview via RPC Virtual Browser Bridge**: The remote plugin fetches HTML, CSS, JavaScript, ES modules, and images from local loopback addresses (`127.0.0.1` or `::1`), inlines static assets for Paseo's sandboxed viewer frame, and proxies `fetch`, `XMLHttpRequest`, Server-Sent Events (`EventSource`), and bidirectional text or binary `WebSocket` traffic (including subprotocol negotiation) over the existing Paseo RPC connection.
- **Optional local port forwarding**: When Portal is also running on your local computer, the remote panel detects the local controller on `127.0.0.1:18765-18774` and unlocks external browser opening with end-to-end encrypted forwarding. The local controller selects across four transports (`direct`, `ssh`, `relay`, and `paseo-rpc`), prefers matching local port numbers, and supports `private` or `lan` visibility.

## Requirements and setup

- Paseo `>= 0.22.0` with plugin runtime enabled on the host running your web services.
- Node.js `>= 22` on macOS or Linux.
- `npm` on the daemon `PATH` when installing from Git so Paseo can run the dependency step defined in `paseo-plugin.json`.
- For external browser forwarding, install Portal on the local machine as well. Single-host in-app preview works without a local installation.

After enabling Portal in **Settings -> Plugins**, open the **Portal** sidebar view or a workspace **Ports** popover to inspect detected services. Use the composer port pill or `/ports <port> [path]` to open a service side-by-side beside an agent conversation.

## Capabilities and settings

- **Service discovery**: Scans listening ports, normalizes process labels, associates services with matching workspace directories, and probes HTTP status codes and `<title>` metadata.
- **Multi-port enhanced web viewer**: Provides per-port tabs, back, forward, reload, an editable `:port` and `/path` bar, live HTTP status, latency, `SSE`, and `WS` badges, viewport presets (`Auto`, `1280`, `390`), and a collapsible `Console` and `Network` drawer with one-click diagnostics copy.
- **Workspace surfaces**: Adds a workspace header `Ports` popover grouped by current workspace and other running services, independent `portal-web` split preview tabs, a lightweight chat footer notice for newly detected workspace services, and agent preview registration tools (`portal_register_preview`, `portal_unregister_preview`).
- **Host mode indicator**: Shows one of three states depending on the active host: local direct host view, remote host with local forwarding ready, or remote host in-app preview mode.
- **Settings**: Configures `relayEndpoint`, `relayUseTls`, `requireLocalAuth` (on by default), `defaultAutoOpen`, `autoForwardNewPorts` (off by default), and `notifyOnNewPort` (on by default).

## Data access and security boundaries

- **Loopback-only upstream by default**: The in-app viewer and forwarding node target `127.0.0.1` and `::1` only, and refuse Portal's internal control ports.
- **Local ingress verification**: Local forwarding endpoints enforce `Host` header validation (DNS rebinding protection), `Origin` and `Sec-Fetch-Site` checks, and `HttpOnly` session cookie authentication (`SameSite=Lax`) bootstrapped via a one-time token path. Connections using `lan` visibility always enforce session authentication even when loopback auth is turned off.
- **Workspace metadata**: Each host publishes a discovery record under the `portal/auto-discovery` workspace metadata key containing its host label, direct endpoints, relay route identifier, pairing token, and detected service summaries so connected Paseo hosts can coordinate local forwarding. Preview registrations from agents are stored under `portal/previews`.
- **Peer host deployment**: Portal includes an optional user-confirmed action to install Portal on another connected host over Paseo's native `terminals` API. It transfers the pre-bundled, human-readable `assets/self-install.tar.gz` archive built from the same repository source (with no runtime download from external registries) and runs only after explicit confirmation in the UI.
- **Local storage**: Configuration, keys, pairing records, and port attribute rules are stored locally under `${PASEO_HOME:-$HOME/.paseo}/portal`.

## Known limits

- The in-app viewer works best with web apps that use relative URLs for assets, API calls, redirects, SSE streams, and WebSockets; apps that hardcode absolute `http://127.0.0.1:<port>` origins or require full top-level browser cookies should use local port forwarding and an external browser.
- Inline asset bundling enforces size caps (`2 MB` HTML, `2.5 MB` total inline budget, `3 MB` proxied fetch body, `8 MB` decompressed body) to keep RPC messages bounded.
- Windows hosts are not currently supported by the POSIX terminal peer installer script.
- Network-bound (`0.0.0.0`) Tailscale direct links appear only when a local Tailscale address is detected on the remote host and the service explicitly binds outside loopback.
