import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  openClientSecureChannel,
  type SecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import {
  createPortalFault,
  httpStatusForPortalError,
  type PortalErrorCode,
  type PortalFault,
} from "../shared/errors.js";
import type {
  ForwardEntryState,
  ForwardStatus,
  PairedHostStatus,
  PairedRemoteHost,
  RemoteServiceSummary,
} from "../shared/types.js";
import {
  FrameType,
  WsFrameFlag,
  splitPayloadIntoChunks,
  type AuthHelloMeta,
  type AuthOkMeta,
  type ErrorMeta,
  type HttpReqHeadMeta,
  type HttpResHeadMeta,
  type MuxFrame,
  type ServicesSnapshotMeta,
  type WsCloseMeta,
  type WsOpenMeta,
  type WsOpenOkMeta,
} from "./protocol.js";
import { PortalMuxSession } from "./mux-session.js";
import {
  firstHeaderValue,
  parseWsProtocols,
  rewriteResponseHeadersForClient,
  sanitizeRequestHeadersForTunnel,
  tuplesToRawHeaders,
} from "./http-headers.js";
import {
  buildLocalLaunchUrl,
  createLocalAuthState,
  validateLocalIngressRequest,
  type LocalAuthState,
} from "./local-security.js";
import { buildPortalRelayWsUrl } from "./relay-url.js";
import { createRelayAgent } from "./proxy-agent.js";
import { sanitizePathForLog, type SafeLogger } from "./redact.js";
import type { PersistedForward, PersistedPairedHost } from "./storage.js";
import {
  normalizeWsCloseCode,
  rawDataToArrayBuffer,
  rawDataToUint8Array,
  safeCloseWebSocket,
  truncateWsReason,
} from "./ws-utils.js";

interface PendingHttpStream {
  kind: "http";
  streamId: number;
  forwardId: string;
  req: IncomingMessage;
  res: ServerResponse;
  clientHostHeader: string;
  remotePort: number;
  headersSent: boolean;
  finished: boolean;
}

interface PendingWsStream {
  kind: "ws";
  streamId: number;
  forwardId: string;
  req: IncomingMessage;
  socket: Duplex;
  head: Buffer;
  clientHostHeader: string;
  remotePort: number;
  wss: WebSocketServer;
  clientWs: WebSocket | null;
  opened: boolean;
  finished: boolean;
  reassembly: { chunks: Uint8Array[]; isBinary: boolean } | null;
}

type ClientStream = PendingHttpStream | PendingWsStream;

interface HostConnection {
  host: PersistedPairedHost;
  status: PairedHostStatus;
  fault: PortalFault | null;
  reconnectAttempt: number;
  remoteServices: RemoteServiceSummary[];
  lastConnectedAt: string | null;
  ws: WebSocket | null;
  channel: SecureChannel | null;
  mux: PortalMuxSession | null;
  authenticated: boolean;
  nextStreamId: number;
  streams: Map<number, ClientStream>;
  pingTimer: ReturnType<typeof setInterval> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  readyWaiters: Set<(ok: boolean) => void>;
  stopped: boolean;
}

interface ForwardRuntime {
  config: PersistedForward;
  auth: LocalAuthState;
  server: Server;
  wss: WebSocketServer;
  actualPort: number;
  bytesIn: number;
  bytesOut: number;
  activeStreams: number;
  activeWebSockets: number;
  lastFault: PortalFault | null;
  status: ForwardStatus;
}

export interface ClientNodeCallbacks {
  getClientLabel: () => string;
  getRequireLocalAuth: () => boolean;
  onPairedHostConnected: (hostRefId: string, remoteLabel: string) => void;
  onStateChange: () => void;
}

export class PortalClientNode {
  readonly #logger: SafeLogger;
  readonly #callbacks: ClientNodeCallbacks;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #heartbeatIntervalMs: number;
  readonly #connectTimeoutMs: number;

  #hosts = new Map<string, HostConnection>();
  #forwards = new Map<string, ForwardRuntime>();

  constructor(
    callbacks: ClientNodeCallbacks,
    logger: SafeLogger,
    options: {
      reconnectBaseMs?: number;
      reconnectMaxMs?: number;
      heartbeatIntervalMs?: number;
      connectTimeoutMs?: number;
    } = {},
  ) {
    this.#callbacks = callbacks;
    this.#logger = logger;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? 500;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  }

  registerHost(host: PersistedPairedHost): void {
    const existing = this.#hosts.get(host.id);
    if (existing) {
      existing.host = host;
      return;
    }
    this.#hosts.set(host.id, {
      host,
      status: "disconnected",
      fault: null,
      reconnectAttempt: 0,
      remoteServices: [],
      lastConnectedAt: host.lastConnectedAt,
      ws: null,
      channel: null,
      mux: null,
      authenticated: false,
      nextStreamId: 1,
      streams: new Map(),
      pingTimer: null,
      reconnectTimer: null,
      readyWaiters: new Set(),
      stopped: false,
    });
  }

  removeHost(hostRefId: string): void {
    for (const [fwdId, fwd] of Array.from(this.#forwards.entries())) {
      if (fwd.config.hostRefId === hostRefId) {
        void this.stopForward(fwdId);
        this.#forwards.delete(fwdId);
      }
    }
    const conn = this.#hosts.get(hostRefId);
    if (conn) {
      this.#disposeHostConnection(conn);
      this.#hosts.delete(hostRefId);
    }
    this.#callbacks.onStateChange();
  }

  async connectHost(hostRefId: string, timeoutMs = this.#connectTimeoutMs): Promise<boolean> {
    const conn = this.#hosts.get(hostRefId);
    if (!conn) return false;
    conn.stopped = false;
    if (conn.authenticated && conn.mux?.isOpen) return true;
    if (conn.status === "auth_failed") {
      conn.status = "disconnected";
      conn.fault = null;
      conn.reconnectAttempt = 0;
    }
    if (!conn.ws && !conn.reconnectTimer) {
      this.#dialHost(conn);
    } else if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
      this.#dialHost(conn);
    }

    return await new Promise<boolean>((resolve) => {
      if (conn.authenticated && conn.mux?.isOpen) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => {
        conn.readyWaiters.delete(waiter);
        resolve(conn.authenticated && Boolean(conn.mux?.isOpen));
      }, timeoutMs);
      const waiter = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok);
      };
      conn.readyWaiters.add(waiter);
    });
  }

  reconnectHost(hostRefId: string): void {
    const conn = this.#hosts.get(hostRefId);
    if (!conn) return;
    conn.stopped = false;
    conn.reconnectAttempt = 0;
    conn.fault = null;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    if (conn.ws) {
      const ws = conn.ws;
      conn.ws = null;
      this.#teardownActiveSocket(conn, "manual reconnect");
      safeCloseWebSocket(ws, 1000, "manual reconnect");
    }
    this.#dialHost(conn);
  }

  refreshHostServices(hostRefId: string): void {
    const conn = this.#hosts.get(hostRefId);
    if (!conn) return;
    if (conn.authenticated && conn.mux?.isOpen) {
      conn.mux.sendControl(FrameType.LIST_SERVICES, 0);
    } else {
      void this.connectHost(hostRefId);
    }
  }

  getPairedHostStates(): PairedRemoteHost[] {
    return Array.from(this.#hosts.values()).map((conn) => ({
      id: conn.host.id,
      hostId: conn.host.hostId,
      label: conn.host.label,
      relayEndpoint: conn.host.relayEndpoint,
      relayUseTls: conn.host.relayUseTls,
      routeIdPreview:
        conn.host.routeId.length > 16
          ? `${conn.host.routeId.slice(0, 10)}...${conn.host.routeId.slice(-6)}`
          : conn.host.routeId,
      status: conn.status,
      fault: conn.fault,
      reconnectAttempt: conn.reconnectAttempt,
      remoteServices: conn.remoteServices,
      lastConnectedAt: conn.lastConnectedAt,
    }));
  }

  async openForward(
    config: PersistedForward,
  ): Promise<{
    state: ForwardEntryState;
    launchUrl: string | null;
    displayUrl: string | null;
    reused: boolean;
  }> {
    const conn = this.#hosts.get(config.hostRefId);
    if (!conn) {
      throw new Error("Remote host is not paired.");
    }

    // Reuse existing running forward for the same (hostRefId, remotePort).
    for (const existing of this.#forwards.values()) {
      if (
        existing.config.hostRefId === config.hostRefId &&
        existing.config.remotePort === config.remotePort &&
        existing.server.listening
      ) {
        existing.config = { ...existing.config, defaultPath: config.defaultPath, name: config.name };
        const urls = buildLocalLaunchUrl(
          existing.actualPort,
          existing.config.defaultPath,
          existing.auth,
          this.#callbacks.getRequireLocalAuth(),
        );
        this.#callbacks.onStateChange();
        return {
          state: this.#toForwardEntryState(existing),
          launchUrl: urls.launchUrl,
          displayUrl: urls.displayUrl,
          reused: true,
        };
      }
    }

    const auth = createLocalAuthState();
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 32 * 1024 * 1024,
    });
    const server = createServer();
    const runtime: ForwardRuntime = {
      config,
      auth,
      server,
      wss,
      actualPort: 0,
      bytesIn: 0,
      bytesOut: 0,
      activeStreams: 0,
      activeWebSockets: 0,
      lastFault: null,
      status: "starting",
    };

    server.maxConnections = 256;
    server.headersTimeout = 15_000;
    server.requestTimeout = 0;

    server.on("request", (req, res) => {
      this.#handleLocalHttpRequest(runtime, req, res);
    });
    server.on("connect", (_req, socket) => {
      socket.write("HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\n\r\n");
      socket.destroy();
    });
    server.on("upgrade", (req, socket, head) => {
      this.#handleLocalUpgrade(runtime, req, socket, head);
    });

    await this.#listenWithFallback(server, config.preferredLocalPort);
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Unable to bind local loopback listener.");
    }
    runtime.actualPort = addr.port;
    this.#forwards.set(config.id, runtime);

    // Trigger relay connection (non-fatal if currently unreachable; listener remains bound for A6 recovery).
    const connected = await this.connectHost(config.hostRefId, Math.min(this.#connectTimeoutMs, 6_000));
    if (connected) {
      runtime.status = "active";
      runtime.lastFault = null;
    } else if (conn.status === "auth_failed") {
      runtime.status = "error";
      runtime.lastFault = conn.fault;
    } else {
      runtime.status = "reconnecting";
      runtime.lastFault =
        conn.fault ?? createPortalFault("RELAY_UNREACHABLE", "Waiting for Relay connection...");
    }

    const urls = buildLocalLaunchUrl(
      runtime.actualPort,
      runtime.config.defaultPath,
      runtime.auth,
      this.#callbacks.getRequireLocalAuth(),
    );
    this.#callbacks.onStateChange();
    return {
      state: this.#toForwardEntryState(runtime),
      launchUrl: urls.launchUrl,
      displayUrl: urls.displayUrl,
      reused: false,
    };
  }

  getForwardAccessTokenForTesting(forwardId: string): string | null {
    return this.#forwards.get(forwardId)?.auth.localAccessToken ?? null;
  }

  async stopForward(forwardId: string): Promise<void> {
    const runtime = this.#forwards.get(forwardId);
    if (!runtime) return;
    this.#forwards.delete(forwardId);

    const conn = this.#hosts.get(runtime.config.hostRefId);
    if (conn) {
      for (const [streamId, stream] of Array.from(conn.streams.entries())) {
        if (stream.forwardId === forwardId) {
          conn.streams.delete(streamId);
          conn.mux?.sendControl(FrameType.STREAM_RESET, streamId, {
            meta: { code: "CONNECTION_INTERRUPTED", message: "Forward stopped." } satisfies ErrorMeta,
          });
          this.#abortClientStream(stream, createPortalFault("CONNECTION_INTERRUPTED", "Forward stopped."));
        }
      }
    }

    runtime.wss.close();
    if (runtime.server.listening) {
      await new Promise<void>((resolve) => {
        runtime.server.close(() => resolve());
        runtime.server.closeAllConnections?.();
      });
    }
    runtime.status = "stopped";
    this.#callbacks.onStateChange();
  }

  getForwardStates(savedForwards: PersistedForward[]): ForwardEntryState[] {
    const result: ForwardEntryState[] = [];
    for (const cfg of savedForwards) {
      const runtime = this.#forwards.get(cfg.id);
      if (runtime) {
        result.push(this.#toForwardEntryState(runtime));
      } else {
        const host = this.#hosts.get(cfg.hostRefId);
        result.push({
          id: cfg.id,
          hostRefId: cfg.hostRefId,
          hostLabel: host?.host.label ?? "Unknown host",
          name: cfg.name,
          remotePort: cfg.remotePort,
          defaultPath: cfg.defaultPath,
          preferredLocalPort: cfg.preferredLocalPort,
          actualLocalPort: null,
          localOrigin: null,
          openUrl: null,
          copyUrl: null,
          enabled: false,
          status: "stopped",
          fault: null,
          activeStreams: 0,
          activeWebSockets: 0,
          bytesIn: 0,
          bytesOut: 0,
        });
      }
    }
    return result;
  }

  async stopAll(): Promise<void> {
    for (const id of Array.from(this.#forwards.keys())) {
      await this.stopForward(id);
    }
    for (const conn of Array.from(this.#hosts.values())) {
      this.#disposeHostConnection(conn);
    }
    this.#hosts.clear();
  }

  getActiveListenerPorts(): number[] {
    return Array.from(this.#forwards.values())
      .filter((f) => f.server.listening)
      .map((f) => f.actualPort);
  }

  #toForwardEntryState(runtime: ForwardRuntime): ForwardEntryState {
    const host = this.#hosts.get(runtime.config.hostRefId);
    const urls = runtime.actualPort
      ? buildLocalLaunchUrl(
          runtime.actualPort,
          runtime.config.defaultPath,
          runtime.auth,
          this.#callbacks.getRequireLocalAuth(),
        )
      : null;

    let status: ForwardStatus = runtime.status;
    let fault = runtime.lastFault;
    if (host) {
      if (host.authenticated && host.mux?.isOpen) {
        status = "active";
        fault = runtime.lastFault?.code === "REMOTE_SERVICE_UNAVAILABLE" || runtime.lastFault?.code === "PORT_NOT_AUTHORIZED"
          ? runtime.lastFault
          : null;
      } else if (host.status === "auth_failed") {
        status = "error";
        fault = host.fault;
      } else if (host.status === "reconnecting" || host.status === "connecting") {
        status = "reconnecting";
        fault = host.fault;
      }
    }

    return {
      id: runtime.config.id,
      hostRefId: runtime.config.hostRefId,
      hostLabel: host?.host.label ?? "Unknown host",
      name: runtime.config.name,
      remotePort: runtime.config.remotePort,
      defaultPath: runtime.config.defaultPath,
      preferredLocalPort: runtime.config.preferredLocalPort,
      actualLocalPort: runtime.actualPort || null,
      localOrigin: runtime.actualPort ? `http://127.0.0.1:${runtime.actualPort}` : null,
      openUrl: urls?.launchUrl ?? null,
      copyUrl: urls?.displayUrl ?? null,
      enabled: true,
      status,
      fault,
      activeStreams: runtime.activeStreams,
      activeWebSockets: runtime.activeWebSockets,
      bytesIn: runtime.bytesIn,
      bytesOut: runtime.bytesOut,
    };
  }

  async #listenWithFallback(server: Server, preferredPort: number): Promise<void> {
    if (preferredPort > 0) {
      try {
        server.listen(preferredPort, "127.0.0.1");
        await once(server, "listening");
        return;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE") {
          throw err;
        }
        this.#logger.info(`local port ${preferredPort} busy, assigning free loopback port`);
      }
    }
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  #dialHost(conn: HostConnection): void {
    if (conn.stopped) return;
    conn.status = conn.reconnectAttempt === 0 ? "connecting" : "reconnecting";
    this.#callbacks.onStateChange();

    const wsUrl = buildPortalRelayWsUrl({
      endpoint: conn.host.relayEndpoint,
      useTls: conn.host.relayUseTls,
      routeId: conn.host.routeId,
      role: "client",
    });

    const ws = new WebSocket(wsUrl, {
      agent: createRelayAgent(wsUrl),
      handshakeTimeout: this.#connectTimeoutMs,
      perMessageDeflate: false,
    });
    conn.ws = ws;

    const transport: Transport = {
      send: async (data: string | ArrayBuffer) => {
        await new Promise<void>((resolve, reject) => {
          ws.send(data, (err) => (err ? reject(err) : resolve()));
        });
      },
      close: (code?: number, reason?: string) => safeCloseWebSocket(ws, code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };

    ws.on("open", () => {
      if (conn.ws !== ws || conn.stopped) {
        ws.terminate();
        return;
      }
      conn.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 25_000);
      conn.pingTimer.unref?.();

      void openClientSecureChannel(transport, {
        daemonPublicKeyB64: conn.host.publicKeyB64,
        minimumMode: "protected",
        events: {
          onopen: () => {
            if (!conn.channel || conn.ws !== ws) return;
            this.#attachMuxAndSendAuth(conn, conn.channel);
          },
          onmessage: (data) => {
            conn.mux?.handleRawMessage(data);
          },
          onclose: () => {
            if (conn.ws === ws) {
              this.#handleHostDisconnect(
                conn,
                createPortalFault("CONNECTION_INTERRUPTED", "Relay session closed."),
              );
            }
          },
          onerror: () => {
            this.#logger.debug(`client secure channel error (${conn.host.label})`);
          },
        },
      })
        .then((channel) => {
          if (conn.ws !== ws || conn.stopped) {
            channel.close(1000, "cancelled");
            return;
          }
          conn.channel = channel;
          if (!conn.mux && channel.isOpen()) {
            this.#attachMuxAndSendAuth(conn, channel);
          }
        })
        .catch(() => {
          if (conn.ws === ws) {
            this.#handleHostDisconnect(
              conn,
              createPortalFault(
                "RELAY_UNREACHABLE",
                "Failed Noise NK handshake with remote host (remote may be offline or key changed).",
              ),
            );
          }
        });
    });

    ws.on("message", (raw: RawData, isBinary: boolean) => {
      conn.mux?.markInboundAlive();
      const data = isBinary
        ? rawDataToArrayBuffer(raw)
        : Buffer.from(rawDataToUint8Array(raw)).toString("utf8");
      transport.onmessage?.({ data, isBinary });
    });

    ws.on("pong", () => {
      conn.mux?.markInboundAlive();
    });

    ws.on("error", () => {
      this.#logger.debug(`client relay socket error (${conn.host.label})`);
    });

    ws.on("close", (code, reason) => {
      transport.onclose?.(code, reason.toString("utf8"));
      if (conn.ws !== ws) return;
      this.#handleHostDisconnect(
        conn,
        conn.fault?.code === "AUTH_REVOKED" || conn.fault?.code === "AUTH_INVALID"
          ? conn.fault
          : createPortalFault(
              "RELAY_UNREACHABLE",
              `Disconnected from Relay (${code}). Reconnecting...`,
            ),
      );
    });
  }

  #attachMuxAndSendAuth(conn: HostConnection, channel: SecureChannel): void {
    if (conn.mux) return;
    conn.mux = new PortalMuxSession({
      channel,
      logger: this.#logger,
      label: `client:${conn.host.label}`,
      heartbeatIntervalMs: this.#heartbeatIntervalMs,
      onFrame: (frame, ack) => this.#handleMuxFrame(conn, frame, ack),
      onClose: () => {
        if (conn.mux) {
          this.#handleHostDisconnect(
            conn,
            createPortalFault("CONNECTION_INTERRUPTED", "Encrypted session ended."),
          );
        }
      },
    });
    const hello: AuthHelloMeta = {
      pairingId: conn.host.pairingId,
      pairingToken: conn.host.pairingToken,
      clientLabel: this.#callbacks.getClientLabel(),
    };
    conn.mux.sendControl(FrameType.AUTH_HELLO, 0, { meta: hello });
  }

  #handleHostDisconnect(conn: HostConnection, fault: PortalFault): void {
    this.#teardownActiveSocket(conn, fault.message);
    if (conn.stopped) return;

    if (fault.code === "AUTH_REVOKED" || fault.code === "AUTH_INVALID") {
      conn.status = "auth_failed";
      conn.fault = fault;
      this.#resolveWaiters(conn, false);
      this.#callbacks.onStateChange();
      return;
    }

    conn.status = "reconnecting";
    conn.fault = fault;
    this.#resolveWaiters(conn, false);
    this.#callbacks.onStateChange();

    // Only auto-reconnect when at least one forward or active watcher uses this host.
    const hasForward = Array.from(this.#forwards.values()).some(
      (f) => f.config.hostRefId === conn.host.id,
    );
    if (!hasForward && conn.reconnectAttempt >= 3) {
      conn.status = "disconnected";
      this.#callbacks.onStateChange();
      return;
    }

    if (conn.reconnectTimer) return;
    const base = Math.min(
      this.#reconnectMaxMs,
      this.#reconnectBaseMs * Math.pow(2, Math.min(conn.reconnectAttempt, 5)),
    );
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    conn.reconnectAttempt += 1;
    conn.reconnectTimer = setTimeout(() => {
      conn.reconnectTimer = null;
      this.#dialHost(conn);
    }, delay);
    conn.reconnectTimer.unref?.();
  }

  #teardownActiveSocket(conn: HostConnection, reason: string): void {
    if (conn.pingTimer) {
      clearInterval(conn.pingTimer);
      conn.pingTimer = null;
    }
    conn.authenticated = false;
    const mux = conn.mux;
    conn.mux = null;
    conn.channel = null;
    const ws = conn.ws;
    conn.ws = null;
    mux?.close(1012, reason);
    if (ws) safeCloseWebSocket(ws, 1012, reason);

    // Fail all in-flight streams immediately. NEVER replay POST/mutating HTTP requests!
    const interruptFault = createPortalFault(
      "CONNECTION_INTERRUPTED",
      "Relay connection interrupted while request was in flight.",
    );
    for (const stream of Array.from(conn.streams.values())) {
      this.#abortClientStream(stream, interruptFault);
    }
    conn.streams.clear();
  }

  #disposeHostConnection(conn: HostConnection): void {
    conn.stopped = true;
    if (conn.reconnectTimer) {
      clearTimeout(conn.reconnectTimer);
      conn.reconnectTimer = null;
    }
    this.#teardownActiveSocket(conn, "host removed");
    this.#resolveWaiters(conn, false);
  }

  #resolveWaiters(conn: HostConnection, ok: boolean): void {
    for (const waiter of Array.from(conn.readyWaiters)) {
      conn.readyWaiters.delete(waiter);
      waiter(ok);
    }
  }

  #handleMuxFrame(
    conn: HostConnection,
    frame: MuxFrame,
    ackConsumed: (bytes: number) => void,
  ): void {
    switch (frame.type) {
      case FrameType.AUTH_OK: {
        const meta = frame.meta as AuthOkMeta;
        conn.authenticated = true;
        conn.status = "connected";
        conn.fault = null;
        conn.reconnectAttempt = 0;
        conn.remoteServices = Array.isArray(meta?.services) ? meta.services : [];
        conn.lastConnectedAt = new Date().toISOString();
        if (meta?.hostLabel && meta.hostLabel !== conn.host.label) {
          this.#callbacks.onPairedHostConnected(conn.host.id, meta.hostLabel);
        }
        for (const fwd of this.#forwards.values()) {
          if (fwd.config.hostRefId === conn.host.id) {
            fwd.status = "active";
            if (fwd.lastFault?.code === "RELAY_UNREACHABLE" || fwd.lastFault?.code === "CONNECTION_INTERRUPTED") {
              fwd.lastFault = null;
            }
          }
        }
        this.#resolveWaiters(conn, true);
        this.#callbacks.onStateChange();
        break;
      }
      case FrameType.AUTH_ERROR: {
        const err = frame.meta as ErrorMeta;
        const code: PortalErrorCode =
          err?.code === "AUTH_REVOKED" ? "AUTH_REVOKED" : "AUTH_INVALID";
        conn.fault = createPortalFault(code, err?.message ?? "Authentication rejected.", false);
        conn.status = "auth_failed";
        this.#handleHostDisconnect(conn, conn.fault);
        break;
      }
      case FrameType.SERVICES_SNAPSHOT: {
        const meta = frame.meta as ServicesSnapshotMeta;
        if (Array.isArray(meta?.services)) {
          conn.remoteServices = meta.services;
          this.#callbacks.onStateChange();
        }
        break;
      }
      case FrameType.HTTP_RES_HEAD:
        this.#handleHttpResHead(conn, frame.streamId, frame.meta as HttpResHeadMeta);
        break;
      case FrameType.HTTP_RES_DATA:
        this.#handleHttpResData(conn, frame.streamId, frame.payload, ackConsumed);
        break;
      case FrameType.HTTP_RES_END:
        this.#handleHttpResEnd(conn, frame.streamId);
        break;
      case FrameType.WS_OPEN_OK:
        this.#handleWsOpenOk(conn, frame.streamId, frame.meta as WsOpenOkMeta);
        break;
      case FrameType.WS_OPEN_ERR:
        this.#handleWsOpenErr(conn, frame.streamId, frame.meta as ErrorMeta);
        break;
      case FrameType.WS_FRAME:
        this.#handleWsFrameFromRemote(conn, frame, ackConsumed);
        break;
      case FrameType.WS_CLOSE:
        this.#handleWsCloseFromRemote(conn, frame.streamId, frame.meta as WsCloseMeta | null);
        break;
      case FrameType.STREAM_RESET: {
        const meta = frame.meta as ErrorMeta | null;
        const stream = conn.streams.get(frame.streamId);
        if (stream) {
          conn.streams.delete(frame.streamId);
          const fault = createPortalFault(
            meta?.code ?? "CONNECTION_INTERRUPTED",
            meta?.message ?? "Remote stream reset.",
          );
          const runtime = this.#forwards.get(stream.forwardId);
          if (runtime && (fault.code === "PORT_NOT_AUTHORIZED" || fault.code === "REMOTE_SERVICE_UNAVAILABLE")) {
            runtime.lastFault = fault;
            this.#callbacks.onStateChange();
          }
          this.#abortClientStream(stream, fault, meta?.statusCode);
        }
        break;
      }
      default:
        break;
    }
  }

  #handleLocalHttpRequest(
    runtime: ForwardRuntime,
    req: IncomingMessage,
    res: ServerResponse,
  ): void {
    const decision = validateLocalIngressRequest(req, res, {
      localPort: runtime.actualPort,
      auth: runtime.auth,
      requireLocalAuth: this.#callbacks.getRequireLocalAuth(),
    });
    if (decision.kind === "auth-handled") return;
    if (decision.kind === "reject") {
      this.#writeJsonError(res, decision.statusCode, "LOCAL_ORIGIN_REJECTED", decision.message);
      return;
    }

    const conn = this.#hosts.get(runtime.config.hostRefId);
    if (!conn || !conn.authenticated || !conn.mux?.isOpen) {
      const fault =
        conn?.fault ??
        createPortalFault("RELAY_UNREACHABLE", "Relay connection is currently unavailable.");
      this.#writeJsonError(res, httpStatusForPortalError(fault.code), fault.code, fault.message);
      return;
    }

    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      this.#writeJsonError(res, 400, "PROTOCOL_UNSUPPORTED", "Only origin-form request paths are supported.");
      return;
    }

    const streamId = conn.nextStreamId++;
    const stream: PendingHttpStream = {
      kind: "http",
      streamId,
      forwardId: runtime.config.id,
      req,
      res,
      clientHostHeader: decision.clientHostHeader,
      remotePort: runtime.config.remotePort,
      headersSent: false,
      finished: false,
    };
    conn.streams.set(streamId, stream);
    conn.mux.initStream(streamId);
    runtime.activeStreams += 1;

    this.#logger.debug(
      `forward :${runtime.actualPort}->:${runtime.config.remotePort} ${req.method} ${sanitizePathForLog(rawUrl)}`,
    );

    const headMeta: HttpReqHeadMeta = {
      port: runtime.config.remotePort,
      method: req.method ?? "GET",
      path: rawUrl,
      headers: sanitizeRequestHeadersForTunnel(req.rawHeaders),
    };
    conn.mux.sendControl(FrameType.HTTP_REQ_HEAD, streamId, { meta: headMeta });

    let sendChain: Promise<void> = Promise.resolve();
    req.on("data", (chunk: Buffer) => {
      if (stream.finished || !conn.mux?.isOpen) return;
      runtime.bytesOut += chunk.byteLength;
      const slices = splitPayloadIntoChunks(chunk);
      sendChain = sendChain.then(async () => {
        for (const slice of slices) {
          if (stream.finished || !conn.mux?.isOpen) break;
          await conn.mux.sendDataWithCredits(streamId, FrameType.HTTP_REQ_DATA, slice);
        }
      });
    });

    req.on("end", () => {
      sendChain.finally(() => {
        if (stream.finished || !conn.mux?.isOpen) return;
        conn.mux.sendControl(FrameType.HTTP_REQ_END, streamId);
      });
    });

    const onClientAbort = () => {
      if (stream.finished) return;
      stream.finished = true;
      conn.streams.delete(streamId);
      runtime.activeStreams = Math.max(0, runtime.activeStreams - 1);
      conn.mux?.sendControl(FrameType.STREAM_RESET, streamId, {
        meta: { code: "CONNECTION_INTERRUPTED", message: "Client aborted request." } satisfies ErrorMeta,
      });
      conn.mux?.releaseStream(streamId, { dropQueued: true });
    };
    res.on("close", () => {
      if (!res.writableEnded) onClientAbort();
    });
    req.on("error", onClientAbort);
  }

  #handleHttpResHead(conn: HostConnection, streamId: number, meta: HttpResHeadMeta): void {
    const stream = conn.streams.get(streamId);
    if (!stream || stream.kind !== "http" || stream.finished) return;
    const rewritten = rewriteResponseHeadersForClient(
      meta.headers,
      stream.clientHostHeader,
      stream.remotePort,
    );
    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime && runtime.lastFault?.code === "REMOTE_SERVICE_UNAVAILABLE") {
      runtime.lastFault = null;
      this.#callbacks.onStateChange();
    }
    stream.res.writeHead(meta.statusCode, meta.statusMessage, tuplesToRawHeaders(rewritten));
    // Flush headers immediately so SSE and streaming responses reach the browser with zero delay.
    stream.res.flushHeaders?.();
    stream.headersSent = true;
  }

  #handleHttpResData(
    conn: HostConnection,
    streamId: number,
    payload: Uint8Array,
    ackConsumed: (bytes: number) => void,
  ): void {
    const stream = conn.streams.get(streamId);
    if (!stream || stream.kind !== "http" || stream.finished) return;
    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime) runtime.bytesIn += payload.byteLength;
    const buf = Buffer.from(payload);
    const ok = stream.res.write(buf);
    if (ok) {
      ackConsumed(payload.byteLength);
    } else {
      stream.res.once("drain", () => ackConsumed(payload.byteLength));
    }
  }

  #handleHttpResEnd(conn: HostConnection, streamId: number): void {
    const stream = conn.streams.get(streamId);
    if (!stream || stream.kind !== "http" || stream.finished) return;
    stream.finished = true;
    conn.streams.delete(streamId);
    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime) runtime.activeStreams = Math.max(0, runtime.activeStreams - 1);
    conn.mux?.releaseStream(streamId);
    stream.res.end();
  }

  #handleLocalUpgrade(
    runtime: ForwardRuntime,
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): void {
    const upgradeHeader = firstHeaderValue(req.headers, "upgrade")?.toLowerCase();
    if (upgradeHeader !== "websocket") {
      socket.write("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const decision = validateLocalIngressRequest(req, null, {
      localPort: runtime.actualPort,
      auth: runtime.auth,
      requireLocalAuth: this.#callbacks.getRequireLocalAuth(),
      isWebSocket: true,
    });
    if (decision.kind !== "allow") {
      const msg = decision.kind === "reject" ? decision.message : "Forbidden";
      socket.write(
        `HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${msg}`,
      );
      socket.destroy();
      return;
    }

    const conn = this.#hosts.get(runtime.config.hostRefId);
    if (!conn || !conn.authenticated || !conn.mux?.isOpen) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\nRelay unavailable",
      );
      socket.destroy();
      return;
    }

    const rawUrl = req.url ?? "/";
    if (!rawUrl.startsWith("/") || rawUrl.startsWith("//")) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const streamId = conn.nextStreamId++;
    const stream: PendingWsStream = {
      kind: "ws",
      streamId,
      forwardId: runtime.config.id,
      req,
      socket,
      head,
      clientHostHeader: decision.clientHostHeader,
      remotePort: runtime.config.remotePort,
      wss: runtime.wss,
      clientWs: null,
      opened: false,
      finished: false,
      reassembly: null,
    };
    conn.streams.set(streamId, stream);
    conn.mux.initStream(streamId);

    const openMeta: WsOpenMeta = {
      port: runtime.config.remotePort,
      path: rawUrl,
      protocols: parseWsProtocols(firstHeaderValue(req.headers, "sec-websocket-protocol")),
      headers: sanitizeRequestHeadersForTunnel(req.rawHeaders, { isWebSocket: true }),
    };
    conn.mux.sendControl(FrameType.WS_OPEN, streamId, { meta: openMeta });

    socket.on("close", () => {
      if (!stream.opened && !stream.finished) {
        stream.finished = true;
        conn.streams.delete(streamId);
        conn.mux?.sendControl(FrameType.WS_CLOSE, streamId, {
          meta: { code: 1001, reason: "client disconnected" } satisfies WsCloseMeta,
        });
        conn.mux?.releaseStream(streamId);
      }
    });
  }

  #handleWsOpenOk(conn: HostConnection, streamId: number, meta: WsOpenOkMeta): void {
    const stream = conn.streams.get(streamId);
    if (!stream || stream.kind !== "ws" || stream.finished) return;
    stream.opened = true;

    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime) runtime.activeWebSockets += 1;

    // Replace ws's auto-selected subprotocol with the exact one negotiated by upstream.
    const negotiated = meta?.protocol;
    const headersListener = (responseHeaders: string[]) => {
      for (let i = responseHeaders.length - 1; i >= 0; i--) {
        if (responseHeaders[i].toLowerCase().startsWith("sec-websocket-protocol:")) {
          responseHeaders.splice(i, 1);
        }
      }
      if (negotiated) {
        responseHeaders.push(`Sec-WebSocket-Protocol: ${negotiated}`);
      }
      if (meta?.headers) {
        for (const [k, v] of meta.headers) {
          responseHeaders.push(`${k}: ${v}`);
        }
      }
    };
    stream.wss.once("headers", headersListener);

    stream.wss.handleUpgrade(stream.req, stream.socket, stream.head, (ws) => {
      stream.clientWs = ws;
      this.#callbacks.onStateChange();

      let wsChain: Promise<void> = Promise.resolve();
      ws.on("message", (raw: RawData, isBinary: boolean) => {
        if (stream.finished || !conn.mux?.isOpen) return;
        const bytes = rawDataToUint8Array(raw);
        if (runtime) runtime.bytesOut += bytes.byteLength;
        const chunks = splitPayloadIntoChunks(bytes);
        wsChain = wsChain.then(async () => {
          if (chunks.length === 0) {
            await conn.mux?.sendDataWithCredits(streamId, FrameType.WS_FRAME, new Uint8Array(0), {
              flags: (isBinary ? WsFrameFlag.BINARY : 0) | WsFrameFlag.FIN,
            });
            return;
          }
          for (let i = 0; i < chunks.length; i++) {
            if (stream.finished || !conn.mux?.isOpen) break;
            const isLast = i === chunks.length - 1;
            const flags = (isBinary ? WsFrameFlag.BINARY : 0) | (isLast ? WsFrameFlag.FIN : 0);
            await conn.mux?.sendDataWithCredits(streamId, FrameType.WS_FRAME, chunks[i], { flags });
          }
        });
      });

      ws.on("close", (code, reason) => {
        if (stream.finished) return;
        stream.finished = true;
        conn.streams.delete(streamId);
        if (runtime) runtime.activeWebSockets = Math.max(0, runtime.activeWebSockets - 1);
        wsChain.finally(() => {
          conn.mux?.sendControl(FrameType.WS_CLOSE, streamId, {
            meta: {
              code: normalizeWsCloseCode(code),
              reason: truncateWsReason(reason.toString("utf8")),
            } satisfies WsCloseMeta,
          });
          conn.mux?.releaseStream(streamId);
        });
        this.#callbacks.onStateChange();
      });

      ws.on("error", () => {
        if (!stream.finished) {
          safeCloseWebSocket(ws, 1011, "local socket error");
        }
      });
    });
  }

  #handleWsOpenErr(conn: HostConnection, streamId: number, meta: ErrorMeta): void {
    const stream = conn.streams.get(streamId);
    if (!stream || stream.kind !== "ws" || stream.finished) return;
    stream.finished = true;
    conn.streams.delete(streamId);
    conn.mux?.releaseStream(streamId);
    const status = meta?.statusCode ?? httpStatusForPortalError(meta?.code ?? "PROTOCOL_UNSUPPORTED");
    const msg = meta?.message ?? "WebSocket upgrade rejected";
    stream.socket.write(
      `HTTP/1.1 ${status} Rejected\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${msg}`,
    );
    stream.socket.destroy();
    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime && (meta?.code === "PORT_NOT_AUTHORIZED" || meta?.code === "REMOTE_SERVICE_UNAVAILABLE")) {
      runtime.lastFault = createPortalFault(meta.code, msg);
      this.#callbacks.onStateChange();
    }
  }

  #handleWsFrameFromRemote(
    conn: HostConnection,
    frame: MuxFrame,
    ackConsumed: (bytes: number) => void,
  ): void {
    const stream = conn.streams.get(frame.streamId);
    if (!stream || stream.kind !== "ws" || stream.finished || !stream.clientWs) return;
    const isBinary = (frame.flags & WsFrameFlag.BINARY) !== 0;
    const isFin = (frame.flags & WsFrameFlag.FIN) !== 0;
    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime) runtime.bytesIn += frame.payload.byteLength;

    if (!isFin) {
      if (!stream.reassembly) {
        stream.reassembly = { chunks: [], isBinary };
      }
      stream.reassembly.chunks.push(new Uint8Array(frame.payload));
      ackConsumed(frame.payload.byteLength);
      return;
    }

    let data: Buffer;
    let sendBinary = isBinary;
    if (stream.reassembly) {
      sendBinary = stream.reassembly.isBinary;
      data = Buffer.concat([...stream.reassembly.chunks, frame.payload]);
      stream.reassembly = null;
    } else {
      data = Buffer.from(frame.payload);
    }

    if (stream.clientWs.readyState === WebSocket.OPEN) {
      stream.clientWs.send(sendBinary ? data : data.toString("utf8"), { binary: sendBinary }, () =>
        ackConsumed(frame.payload.byteLength),
      );
    }
  }

  #handleWsCloseFromRemote(
    conn: HostConnection,
    streamId: number,
    meta: WsCloseMeta | null,
  ): void {
    const stream = conn.streams.get(streamId);
    if (!stream || stream.kind !== "ws" || stream.finished) return;
    stream.finished = true;
    conn.streams.delete(streamId);
    conn.mux?.releaseStream(streamId);
    const runtime = this.#forwards.get(stream.forwardId);
    if (runtime && stream.opened) {
      runtime.activeWebSockets = Math.max(0, runtime.activeWebSockets - 1);
    }
    if (stream.clientWs) {
      safeCloseWebSocket(stream.clientWs, meta?.code ?? 1000, meta?.reason);
    } else {
      stream.socket.destroy();
    }
    this.#callbacks.onStateChange();
  }

  #abortClientStream(
    stream: ClientStream,
    fault: PortalFault,
    statusCodeOverride?: number,
  ): void {
    if (stream.finished) return;
    stream.finished = true;
    const runtime = this.#forwards.get(stream.forwardId);
    if (stream.kind === "http") {
      if (runtime) runtime.activeStreams = Math.max(0, runtime.activeStreams - 1);
      if (!stream.headersSent && !stream.res.headersSent) {
        this.#writeJsonError(
          stream.res,
          statusCodeOverride ?? httpStatusForPortalError(fault.code),
          fault.code,
          fault.message,
        );
      } else {
        stream.res.destroy();
      }
    } else {
      if (runtime && stream.opened) {
        runtime.activeWebSockets = Math.max(0, runtime.activeWebSockets - 1);
      }
      if (stream.clientWs) {
        safeCloseWebSocket(stream.clientWs, 1012, fault.message);
      } else {
        stream.socket.write(
          `HTTP/1.1 ${statusCodeOverride ?? 503} Service Unavailable\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n${fault.message}`,
        );
        stream.socket.destroy();
      }
    }
  }

  #writeJsonError(
    res: ServerResponse,
    statusCode: number,
    code: PortalErrorCode,
    message: string,
  ): void {
    if (res.headersSent || res.writableEnded) {
      res.destroy();
      return;
    }
    const body = JSON.stringify({ error: { code, message } });
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body)),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  }
}
