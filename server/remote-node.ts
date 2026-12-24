import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
} from "node:http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import {
  importPublicKey,
  importSecretKey,
  openDaemonSecureChannel,
  type KeyPair,
  type SecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import { formatRelayPreimageAuthHeader } from "@getpaseo/relay/route-auth";
import {
  decodeTransportFrame,
  encodeTransportFrame,
} from "../shared/bridge-codec.js";
import {
  createPortalFault,
  type PortalErrorCode,
  type PortalFault,
} from "../shared/errors.js";
import type {
  AuthorizedService,
  RemoteRelayStatus,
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
  rewriteRequestHeadersForUpstream,
  sanitizeResponseHeadersForTunnel,
  tuplesToHeaderObject,
} from "./http-headers.js";
import { buildPortalRelayWsUrl } from "./relay-url.js";
import { createRelayAgent } from "./proxy-agent.js";
import { sanitizePathForLog, type SafeLogger } from "./redact.js";
import type { PersistedPairing, RemoteIdentity } from "./storage.js";
import {
  normalizeWsCloseCode,
  rawDataToArrayBuffer,
  rawDataToUint8Array,
  safeCloseWebSocket,
  truncateWsReason,
} from "./ws-utils.js";

const ALWAYS_BLOCKED_PORTS = new Set([6767]);
const MAX_FALLBACK_REQ_BUFFER_BYTES = 1024 * 1024;
const MAX_WS_REASSEMBLY_BYTES = 32 * 1024 * 1024;

interface ControlMessage {
  type: "sync" | "connected" | "disconnected";
  connectionIds?: string[];
  connectionId?: string;
}

interface UpstreamHttpStream {
  kind: "http";
  streamId: number;
  req: ClientRequest | null;
  res: IncomingMessage | null;
  reqConnected: boolean;
  reqEnded: boolean;
  pendingChunks: Buffer[];
  pendingBytes: number;
  closed: boolean;
}

interface UpstreamWsStream {
  kind: "ws";
  streamId: number;
  ws: WebSocket;
  closed: boolean;
}

interface DataSession {
  connectionId: string;
  transportKind: "relay" | "direct" | "paseo-rpc";
  transport: Transport;
  closeUnderlying: (code?: number, reason?: string) => void;
  channel: SecureChannel | null;
  mux: PortalMuxSession | null;
  authenticatedPairingId: string | null;
  streams: Map<number, UpstreamHttpStream | UpstreamWsStream>;
  pingTimer: ReturnType<typeof setInterval> | null;
}

export interface RemoteNodeCallbacks {
  getIdentity: () => RemoteIdentity;
  getRelayConfig: () => { endpoint: string; useTls: boolean };
  getHostInfo: () => { hostId: string; hostLabel: string };
  getPairings: () => PersistedPairing[];
  touchPairing: (pairingId: string) => void;
  getAuthorizedServices: () => AuthorizedService[];
  getBlockedPorts?: () => Set<number>;
  onStatusChange?: () => void;
}

export interface RemoteNodeOptions {
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  heartbeatIntervalMs?: number;
  enableRelay?: boolean;
  enableDirect?: boolean;
  directBindHost?: string;
  restrictToAuthorizedPorts?: boolean;
}

export class PortalRemoteNode {
  readonly #logger: SafeLogger;
  readonly #callbacks: RemoteNodeCallbacks;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #heartbeatIntervalMs: number;
  readonly #enableRelay: boolean;
  readonly #enableDirect: boolean;
  readonly #directBindHost: string;
  readonly #restrictToAuthorizedPorts: boolean;

  #running = false;
  #status: RemoteRelayStatus = "disabled";
  #fault: PortalFault | null = null;
  #controlWs: WebSocket | null = null;
  #controlPingTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;

  #directServer: Server | null = null;
  #directWss: WebSocketServer | null = null;
  #directPort: number | null = null;
  #directReadyPromise: Promise<number | null> | null = null;
  #nextDirectSessionSeq = 1;

  #dataSessions = new Map<string, DataSession>();
  #wsReassembly = new Map<string, { chunks: Uint8Array[]; totalBytes: number; isBinary: boolean }>();

  constructor(
    callbacks: RemoteNodeCallbacks,
    logger: SafeLogger,
    options: RemoteNodeOptions = {},
  ) {
    this.#callbacks = callbacks;
    this.#logger = logger;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? 500;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.#enableRelay = options.enableRelay ?? true;
    this.#enableDirect = options.enableDirect ?? true;
    this.#directBindHost = options.directBindHost ?? "0.0.0.0";
    this.#restrictToAuthorizedPorts = options.restrictToAuthorizedPorts ?? false;
  }

  get status(): RemoteRelayStatus {
    return this.#status;
  }

  get fault(): PortalFault | null {
    return this.#fault;
  }

  get directPort(): number | null {
    return this.#directPort;
  }

  getMetrics(): {
    activeDataSessions: number;
    activeUpstreamStreams: number;
    activeUpstreamWebSockets: number;
    sessionCountByPairing: Map<string, number>;
  } {
    let activeUpstreamStreams = 0;
    let activeUpstreamWebSockets = 0;
    const sessionCountByPairing = new Map<string, number>();
    for (const session of this.#dataSessions.values()) {
      if (session.authenticatedPairingId) {
        sessionCountByPairing.set(
          session.authenticatedPairingId,
          (sessionCountByPairing.get(session.authenticatedPairingId) ?? 0) + 1,
        );
      }
      for (const stream of session.streams.values()) {
        if (stream.kind === "http") activeUpstreamStreams += 1;
        else activeUpstreamWebSockets += 1;
      }
    }
    return {
      activeDataSessions: this.#dataSessions.size,
      activeUpstreamStreams,
      activeUpstreamWebSockets,
      sessionCountByPairing,
    };
  }

  start(): void {
    if (this.#running) return;
    this.#running = true;
    this.#reconnectAttempt = 0;
    if (this.#enableDirect) {
      this.#directReadyPromise = this.#startDirectServer();
    }
    if (this.#enableRelay) {
      this.#connectControl();
    } else if (this.#enableDirect) {
      this.#setStatus("ready", null);
    }
  }

  async waitForDirectReady(): Promise<number | null> {
    if (!this.#directReadyPromise) return this.#directPort;
    return await this.#directReadyPromise;
  }

  stop(): void {
    this.#running = false;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    if (this.#controlPingTimer) {
      clearInterval(this.#controlPingTimer);
      this.#controlPingTimer = null;
    }
    if (this.#controlWs) {
      const ws = this.#controlWs;
      this.#controlWs = null;
      safeCloseWebSocket(ws, 1000, "remote sharing disabled");
    }
    this.#stopDirectServer();
    for (const session of Array.from(this.#dataSessions.values())) {
      this.#closeDataSession(session, 1000, "remote sharing disabled");
    }
    this.#wsReassembly.clear();
    this.#setStatus("disabled", null);
  }

  restart(): void {
    const wasRunning = this.#running;
    this.stop();
    if (wasRunning) this.start();
  }

  broadcastServicesSnapshot(): void {
    const meta: ServicesSnapshotMeta = {
      services: this.#getPublicServiceSummaries(),
    };
    for (const session of this.#dataSessions.values()) {
      if (session.authenticatedPairingId && session.mux?.isOpen) {
        session.mux.sendControl(FrameType.SERVICES_SNAPSHOT, 0, { meta });
      }
    }
  }

  revokePairing(pairingId: string): void {
    for (const session of Array.from(this.#dataSessions.values())) {
      if (session.authenticatedPairingId === pairingId) {
        if (session.mux?.isOpen) {
          session.mux.sendControl(FrameType.AUTH_ERROR, 0, {
            meta: {
              code: "AUTH_REVOKED",
              message: "Pairing has been revoked by the remote host.",
            } satisfies ErrorMeta,
          });
        }
        this.#closeDataSession(session, 1008, "pairing revoked");
      }
    }
  }

  disconnectAllDataForTesting(): void {
    for (const session of Array.from(this.#dataSessions.values())) {
      try {
        session.closeUnderlying(1006, "test disconnect");
      } catch {
        // Ignore.
      }
    }
  }

  openRpcBridgeSession(
    sessionId: string,
    sendToClient: (bytes: Uint8Array) => void,
    onClosed?: () => void,
  ): void {
    const key = `rpc:${sessionId}`;
    const existing = this.#dataSessions.get(key);
    if (existing) {
      this.#closeDataSession(existing, 1000, "replaced");
    }
    const transport: Transport = {
      send: async (data: string | ArrayBuffer) => {
        const packet = encodeTransportFrame(data);
        queueMicrotask(() => {
          if (this.#dataSessions.has(key)) {
            sendToClient(packet);
          }
        });
      },
      close: () => {
        onClosed?.();
      },
      onmessage: null,
      onclose: null,
      onerror: null,
    };
    this.#attachTransportSession(
      key,
      "paseo-rpc",
      transport,
      () => {
        onClosed?.();
      },
    );
  }

  handleRpcBridgeData(sessionId: string, bytes: Uint8Array): void {
    const key = `rpc:${sessionId}`;
    const session = this.#dataSessions.get(key);
    if (!session) return;
    session.mux?.markInboundAlive();
    const decoded = decodeTransportFrame(bytes);
    if (!decoded) return;
    queueMicrotask(() => {
      const current = this.#dataSessions.get(key);
      if (!current || current !== session) return;
      current.transport.onmessage?.({
        data: decoded.data,
        isBinary: decoded.isBinary,
      });
    });
  }

  closeRpcBridgeSession(sessionId: string): void {
    const session = this.#dataSessions.get(`rpc:${sessionId}`);
    if (!session) return;
    session.transport.onclose?.(1000, "rpc bridge closed");
    this.#closeDataSession(session, 1000, "rpc bridge closed");
  }

  #setStatus(status: RemoteRelayStatus, fault: PortalFault | null): void {
    if (
      this.#status === status &&
      this.#fault?.code === fault?.code &&
      this.#fault?.message === fault?.message
    ) {
      return;
    }
    this.#status = status;
    this.#fault = fault;
    this.#callbacks.onStatusChange?.();
  }

  #startDirectServer(): Promise<number | null> {
    if (this.#directServer) {
      return Promise.resolve(this.#directPort);
    }
    return new Promise((resolve) => {
      const server = createServer((_req, res) => {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Paseo Portal endpoint");
      });
      const wss = new WebSocketServer({
        noServer: true,
        perMessageDeflate: false,
        maxPayload: 32 * 1024 * 1024,
      });

      server.on("upgrade", (req, socket, head) => {
        const pathname = (req.url ?? "/").split("?")[0];
        if (pathname !== "/portal") {
          socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          this.#handleDirectConnection(ws);
        });
      });

      server.once("error", (err) => {
        this.#logger.warn(`direct portal listener failed: ${err.message}`);
        this.#directServer = null;
        this.#directWss = null;
        this.#directPort = null;
        resolve(null);
      });

      server.listen(0, this.#directBindHost, () => {
        if (!this.#running) {
          wss.close();
          server.close();
          server.closeAllConnections?.();
          resolve(null);
          return;
        }
        const addr = server.address();
        if (!addr || typeof addr === "string") {
          wss.close();
          server.close();
          server.closeAllConnections?.();
          this.#directPort = null;
          resolve(null);
          return;
        }
        this.#directServer = server;
        this.#directWss = wss;
        this.#directPort = addr.port;
        this.#callbacks.onStatusChange?.();
        resolve(addr.port);
      });
    });
  }

  #stopDirectServer(): void {
    const wss = this.#directWss;
    const server = this.#directServer;
    this.#directWss = null;
    this.#directServer = null;
    this.#directPort = null;
    this.#directReadyPromise = null;
    if (wss) {
      for (const client of wss.clients) {
        safeCloseWebSocket(client, 1001, "remote sharing disabled");
      }
      wss.close();
    }
    if (server?.listening) {
      try {
        server.close();
        server.closeAllConnections?.();
      } catch {
        // Ignore.
      }
    }
  }

  #handleDirectConnection(ws: WebSocket): void {
    if (!this.#running) {
      safeCloseWebSocket(ws, 1001, "stopping");
      return;
    }
    const connectionId = `direct:${this.#nextDirectSessionSeq++}`;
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

    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.ping();
    }, 25_000);
    pingTimer.unref?.();

    const session = this.#attachTransportSession(
      connectionId,
      "direct",
      transport,
      (code, reason) => safeCloseWebSocket(ws, code, reason),
      pingTimer,
    );

    ws.on("message", (raw, isBinary) => {
      session.mux?.markInboundAlive();
      const data = isBinary
        ? rawDataToArrayBuffer(raw)
        : Buffer.from(rawDataToUint8Array(raw)).toString("utf8");
      transport.onmessage?.({ data, isBinary });
    });

    ws.on("pong", () => {
      session.mux?.markInboundAlive();
    });

    ws.on("error", () => {
      this.#logger.debug(`remote direct socket error (${connectionId})`);
    });

    ws.on("close", (code, reason) => {
      transport.onclose?.(code, reason.toString("utf8"));
      this.#closeDataSession(session, code, reason.toString("utf8"));
    });
  }

  #connectControl(): void {
    if (!this.#running) return;
    const identity = this.#callbacks.getIdentity();
    const relay = this.#callbacks.getRelayConfig();
    const wsUrl = buildPortalRelayWsUrl({
      endpoint: relay.endpoint,
      useTls: relay.useTls,
      routeId: identity.routeId,
      role: "server",
    });

    this.#setStatus(this.#reconnectAttempt === 0 ? "connecting" : "reconnecting", this.#fault);

    const ws = new WebSocket(wsUrl, {
      agent: createRelayAgent(wsUrl),
      headers: {
        Authorization: formatRelayPreimageAuthHeader(identity.routeSecret),
      },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
    });
    this.#controlWs = ws;

    ws.on("open", () => {
      if (this.#controlWs !== ws || !this.#running) {
        ws.terminate();
        return;
      }
      this.#reconnectAttempt = 0;
      this.#setStatus("ready", null);
      this.#logger.info(`remote relay control ready (${relay.endpoint})`);
      if (this.#controlPingTimer) clearInterval(this.#controlPingTimer);
      this.#controlPingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.ping();
        }
      }, 25_000);
      this.#controlPingTimer.unref?.();
    });

    ws.on("message", (raw) => {
      if (this.#controlWs !== ws || !this.#running) return;
      const msg = parseControlMessage(raw);
      if (!msg) return;
      if (msg.type === "sync" && Array.isArray(msg.connectionIds)) {
        for (const connId of msg.connectionIds) {
          this.#openRelayDataSession(connId);
        }
      } else if (msg.type === "connected" && msg.connectionId) {
        this.#openRelayDataSession(msg.connectionId);
      } else if (msg.type === "disconnected" && msg.connectionId) {
        const existing = this.#dataSessions.get(msg.connectionId);
        if (existing) {
          this.#closeDataSession(existing, 1000, "client disconnected");
        }
      }
    });

    ws.on("error", (err) => {
      if (this.#controlWs !== ws) return;
      this.#logger.warn(`remote relay control error: ${err.message}`);
    });

    ws.on("close", (code) => {
      if (this.#controlWs !== ws) return;
      this.#controlWs = null;
      if (this.#controlPingTimer) {
        clearInterval(this.#controlPingTimer);
        this.#controlPingTimer = null;
      }
      if (!this.#running) return;
      const fault = createPortalFault(
        code === 1008 || code === 403 ? "AUTH_INVALID" : "RELAY_UNREACHABLE",
        `Relay control socket closed (${code}). Reconnecting...`,
      );
      this.#setStatus("reconnecting", fault);
      this.#scheduleReconnect();
    });
  }

  #scheduleReconnect(): void {
    if (!this.#running || !this.#enableRelay || this.#reconnectTimer) return;
    const base = Math.min(
      this.#reconnectMaxMs,
      this.#reconnectBaseMs * Math.pow(2, Math.min(this.#reconnectAttempt, 6)),
    );
    const delay = Math.round(base * (0.8 + Math.random() * 0.4));
    this.#reconnectAttempt += 1;
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#connectControl();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  #openRelayDataSession(connectionId: string): void {
    if (!this.#running || this.#dataSessions.has(connectionId)) return;
    const identity = this.#callbacks.getIdentity();
    const relay = this.#callbacks.getRelayConfig();
    const wsUrl = buildPortalRelayWsUrl({
      endpoint: relay.endpoint,
      useTls: relay.useTls,
      routeId: identity.routeId,
      role: "server",
      connectionId,
    });

    const ws = new WebSocket(wsUrl, {
      agent: createRelayAgent(wsUrl),
      headers: {
        Authorization: formatRelayPreimageAuthHeader(identity.routeSecret),
      },
      handshakeTimeout: 10_000,
      perMessageDeflate: false,
    });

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

    const session: DataSession = {
      connectionId,
      transportKind: "relay",
      transport,
      closeUnderlying: (code, reason) => safeCloseWebSocket(ws, code, reason),
      channel: null,
      mux: null,
      authenticatedPairingId: null,
      streams: new Map(),
      pingTimer: null,
    };
    this.#dataSessions.set(connectionId, session);

    ws.on("open", () => {
      if (!this.#running || !this.#dataSessions.has(connectionId)) {
        ws.terminate();
        return;
      }
      session.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 25_000);
      session.pingTimer.unref?.();
      this.#runNoiseDaemonHandshake(session);
    });

    ws.on("message", (raw, isBinary) => {
      session.mux?.markInboundAlive();
      const data = isBinary
        ? rawDataToArrayBuffer(raw)
        : Buffer.from(rawDataToUint8Array(raw)).toString("utf8");
      transport.onmessage?.({ data, isBinary });
    });

    ws.on("pong", () => {
      session.mux?.markInboundAlive();
    });

    ws.on("error", () => {
      this.#logger.debug(`remote data socket error (${connectionId.slice(0, 8)})`);
    });

    ws.on("close", (code, reason) => {
      transport.onclose?.(code, reason.toString("utf8"));
      this.#closeDataSession(session, code, reason.toString("utf8"));
    });
  }

  #attachTransportSession(
    connectionId: string,
    transportKind: DataSession["transportKind"],
    transport: Transport,
    closeUnderlying: (code?: number, reason?: string) => void,
    pingTimer: ReturnType<typeof setInterval> | null = null,
  ): DataSession {
    const session: DataSession = {
      connectionId,
      transportKind,
      transport,
      closeUnderlying,
      channel: null,
      mux: null,
      authenticatedPairingId: null,
      streams: new Map(),
      pingTimer,
    };
    this.#dataSessions.set(connectionId, session);
    this.#runNoiseDaemonHandshake(session);
    return session;
  }

  #runNoiseDaemonHandshake(session: DataSession): void {
    const identity = this.#callbacks.getIdentity();
    const keyPair: KeyPair = {
      publicKey: importPublicKey(identity.publicKeyB64),
      secretKey: importSecretKey(identity.secretKeyB64),
    };
    const earlyMessages: Array<string | ArrayBuffer> = [];
    const drainEarly = () => {
      while (earlyMessages.length > 0 && session.mux && !session.mux.isClosed) {
        session.mux.handleRawMessage(earlyMessages.shift()!);
      }
    };

    void openDaemonSecureChannel(session.transport, {
      daemonKeyPair: keyPair,
      minimumMode: "protected",
      events: {
        onopen: () => {
          if (!session.channel) return;
          session.mux = new PortalMuxSession({
            channel: session.channel,
            logger: this.#logger,
            label: `remote:${session.transportKind}:${session.connectionId.slice(0, 8)}`,
            heartbeatIntervalMs: this.#heartbeatIntervalMs,
            onFrame: (frame, ack) => this.#handleMuxFrame(session, frame, ack),
            onClose: () => this.#closeDataSession(session, 1000, "mux closed"),
          });
          drainEarly();
        },
        onmessage: (data) => {
          if (session.mux) {
            session.mux.handleRawMessage(data);
          } else {
            earlyMessages.push(data);
          }
        },
        onclose: () => {
          earlyMessages.length = 0;
          this.#closeDataSession(session, 1000, "secure channel closed");
        },
        onerror: () => {
          this.#logger.debug(`remote secure channel error (${session.connectionId.slice(0, 8)})`);
        },
      },
    })
      .then((channel) => {
        if (!this.#dataSessions.has(session.connectionId)) {
          channel.close(1000, "session cancelled");
          return;
        }
        session.channel = channel;
        if (!session.mux && channel.isOpen()) {
          session.mux = new PortalMuxSession({
            channel,
            logger: this.#logger,
            label: `remote:${session.transportKind}:${session.connectionId.slice(0, 8)}`,
            heartbeatIntervalMs: this.#heartbeatIntervalMs,
            onFrame: (frame, ack) => this.#handleMuxFrame(session, frame, ack),
            onClose: () => this.#closeDataSession(session, 1000, "mux closed"),
          });
          drainEarly();
        }
      })
      .catch((err: unknown) => {
        earlyMessages.length = 0;
        const rawMsg = err instanceof Error ? err.message : String(err);
        const closedEarly = rawMsg.startsWith("Connection closed during handshake");
        const prefix = closedEarly
          ? "remote data socket closed before handshake completed"
          : "remote Noise handshake rejected";
        this.#logger.warn(`${prefix} (${session.connectionId.slice(0, 8)}): ${rawMsg.slice(0, 140)}`);
        this.#closeDataSession(session, 1008, "secure handshake failed");
      });
  }

  #closeDataSession(session: DataSession, code: number, reason: string): void {
    if (!this.#dataSessions.delete(session.connectionId)) return;
    if (session.pingTimer) {
      clearInterval(session.pingTimer);
      session.pingTimer = null;
    }
    for (const stream of session.streams.values()) {
      this.#abortUpstreamStream(stream);
    }
    session.streams.clear();
    const reassemblyPrefix = `${session.connectionId}:`;
    for (const key of Array.from(this.#wsReassembly.keys())) {
      if (key.startsWith(reassemblyPrefix)) {
        this.#wsReassembly.delete(key);
      }
    }
    session.mux?.close(code, reason);
    try {
      session.closeUnderlying(code, reason);
    } catch {
      // Ignore.
    }
    this.#callbacks.onStatusChange?.();
  }

  #handleMuxFrame(
    session: DataSession,
    frame: MuxFrame,
    ackConsumed: (bytes: number) => void,
  ): void {
    if (frame.type === FrameType.AUTH_HELLO) {
      this.#handleAuthHello(session, frame.meta as AuthHelloMeta | null);
      return;
    }
    if (!session.authenticatedPairingId) {
      session.mux?.sendControl(FrameType.AUTH_ERROR, 0, {
        meta: {
          code: "AUTH_INVALID",
          message: "Authenticate before opening streams.",
        } satisfies ErrorMeta,
      });
      this.#closeDataSession(session, 1008, "unauthenticated");
      return;
    }

    switch (frame.type) {
      case FrameType.LIST_SERVICES:
        session.mux?.sendControl(FrameType.SERVICES_SNAPSHOT, 0, {
          meta: { services: this.#getPublicServiceSummaries() } satisfies ServicesSnapshotMeta,
        });
        break;
      case FrameType.HTTP_REQ_HEAD:
        this.#handleHttpReqHead(session, frame.streamId, frame.meta as HttpReqHeadMeta);
        break;
      case FrameType.HTTP_REQ_DATA:
        this.#handleHttpReqData(session, frame.streamId, frame.payload, ackConsumed);
        break;
      case FrameType.HTTP_REQ_END:
        this.#handleHttpReqEnd(session, frame.streamId);
        break;
      case FrameType.WS_OPEN:
        this.#handleWsOpen(session, frame.streamId, frame.meta as WsOpenMeta);
        break;
      case FrameType.WS_FRAME:
        this.#handleWsFrameFromClient(session, frame, ackConsumed);
        break;
      case FrameType.WS_CLOSE:
        this.#handleWsCloseFromClient(session, frame.streamId, frame.meta as WsCloseMeta | null);
        break;
      case FrameType.STREAM_RESET: {
        const existing = session.streams.get(frame.streamId);
        if (existing) {
          session.streams.delete(frame.streamId);
          this.#abortUpstreamStream(existing);
        }
        break;
      }
      default:
        break;
    }
  }

  #handleAuthHello(session: DataSession, meta: AuthHelloMeta | null): void {
    if (!meta || !meta.pairingId || !meta.pairingToken) {
      session.mux?.sendControl(FrameType.AUTH_ERROR, 0, {
        meta: { code: "AUTH_INVALID", message: "Invalid pairing hello." } satisfies ErrorMeta,
      });
      this.#closeDataSession(session, 1008, "invalid auth hello");
      return;
    }
    const pairings = this.#callbacks.getPairings();
    const record = pairings.find((p) => p.id === meta.pairingId);
    if (!record) {
      session.mux?.sendControl(FrameType.AUTH_ERROR, 0, {
        meta: { code: "AUTH_INVALID", message: "Unknown pairing." } satisfies ErrorMeta,
      });
      this.#closeDataSession(session, 1008, "unknown pairing");
      return;
    }
    if (record.revokedAt) {
      session.mux?.sendControl(FrameType.AUTH_ERROR, 0, {
        meta: { code: "AUTH_REVOKED", message: "Pairing was revoked." } satisfies ErrorMeta,
      });
      this.#closeDataSession(session, 1008, "pairing revoked");
      return;
    }

    const expectedHex = Buffer.from(record.tokenHash, "hex");
    const actualHex = hashTokenBytes(meta.pairingToken);
    if (
      expectedHex.byteLength !== actualHex.byteLength ||
      !timingSafeEqual(expectedHex, actualHex)
    ) {
      session.mux?.sendControl(FrameType.AUTH_ERROR, 0, {
        meta: { code: "AUTH_INVALID", message: "Invalid pairing credential." } satisfies ErrorMeta,
      });
      this.#closeDataSession(session, 1008, "invalid credential");
      return;
    }

    session.authenticatedPairingId = record.id;
    this.#callbacks.touchPairing(record.id);
    const hostInfo = this.#callbacks.getHostInfo();
    session.mux?.sendControl(FrameType.AUTH_OK, 0, {
      meta: {
        hostId: hostInfo.hostId,
        hostLabel: hostInfo.hostLabel,
        services: this.#getPublicServiceSummaries(),
      } satisfies AuthOkMeta,
    });
    this.#callbacks.onStatusChange?.();
  }

  #resolveTargetPort(port: number): { targetHost: "127.0.0.1" | "::1"; port: number } | null {
    const authorized = this.#callbacks
      .getAuthorizedServices()
      .find((svc) => svc.enabled && svc.port === port);

    if (this.#restrictToAuthorizedPorts) {
      return authorized ? { targetHost: authorized.targetHost, port: authorized.port } : null;
    }

    if (ALWAYS_BLOCKED_PORTS.has(port) || port === this.#directPort) {
      return null;
    }
    const extraBlocked = this.#callbacks.getBlockedPorts?.();
    if (extraBlocked?.has(port)) {
      return null;
    }
    return {
      targetHost: authorized?.targetHost ?? "127.0.0.1",
      port,
    };
  }

  #getPublicServiceSummaries(): RemoteServiceSummary[] {
    return this.#callbacks
      .getAuthorizedServices()
      .filter((svc) => svc.enabled)
      .map((svc) => ({
        port: svc.port,
        label: svc.label,
        defaultPath: svc.defaultPath,
        source: svc.source,
        workspaceId: svc.workspaceId,
      }));
  }

  #handleHttpReqHead(session: DataSession, streamId: number, meta: HttpReqHeadMeta): void {
    const mux = session.mux;
    if (!mux) return;
    if (
      !meta ||
      !Number.isInteger(meta.port) ||
      meta.port < 1 ||
      meta.port > 65535 ||
      typeof meta.path !== "string" ||
      !meta.path.startsWith("/") ||
      meta.path.startsWith("//") ||
      meta.path.includes("\r") ||
      meta.path.includes("\n") ||
      meta.path.includes("\0")
    ) {
      mux.sendControl(FrameType.STREAM_RESET, streamId, {
        meta: { code: "PROTOCOL_UNSUPPORTED", message: "Malformed HTTP request head." } satisfies ErrorMeta,
      });
      return;
    }

    const target = this.#resolveTargetPort(meta.port);
    if (!target) {
      this.#logger.warn(`blocked disallowed HTTP port ${meta.port}`);
      mux.sendControl(FrameType.STREAM_RESET, streamId, {
        meta: {
          code: "PORT_NOT_AUTHORIZED",
          message: `Remote port ${meta.port} is not authorized on this host.`,
          statusCode: 403,
        } satisfies ErrorMeta,
      });
      return;
    }

    this.#logger.debug(
      `HTTP ${meta.method} :${meta.port}${sanitizePathForLog(meta.path)}`,
    );

    const stream: UpstreamHttpStream = {
      kind: "http",
      streamId,
      req: null,
      res: null,
      reqConnected: false,
      reqEnded: false,
      pendingChunks: [],
      pendingBytes: 0,
      closed: false,
    };
    session.streams.set(streamId, stream);
    mux.initStream(streamId);

    const attemptRequest = (host: "127.0.0.1" | "::1", isFallback: boolean) => {
      if (stream.closed || mux.isClosed) return;
      const upstreamHeaders = tuplesToHeaderObject(
        rewriteRequestHeadersForUpstream(meta.headers, host, target.port),
      );
      const req = httpRequest(
        {
          hostname: host,
          port: target.port,
          method: meta.method,
          path: meta.path,
          headers: upstreamHeaders,
        },
        (res) => {
          if (stream.closed || mux.isClosed) {
            res.destroy();
            return;
          }
          stream.reqConnected = true;
          stream.pendingChunks = [];
          stream.pendingBytes = 0;
          stream.res = res;
          const headers = sanitizeResponseHeadersForTunnel(res.rawHeaders);
          const headMeta: HttpResHeadMeta = {
            statusCode: res.statusCode ?? 502,
            statusMessage: res.statusMessage,
            headers,
          };
          mux.sendControl(FrameType.HTTP_RES_HEAD, streamId, { meta: headMeta });

          if (meta.method.toUpperCase() === "HEAD") {
            mux.sendControl(FrameType.HTTP_RES_END, streamId);
            res.resume();
            this.#finishStream(session, streamId);
            return;
          }

          let pumping = false;
          const pumpQueue: Uint8Array[] = [];
          let ended = false;

          const drainPump = async () => {
            if (pumping) return;
            pumping = true;
            try {
              while (pumpQueue.length > 0 && !stream.closed && !mux.isClosed) {
                const chunk = pumpQueue.shift()!;
                for (const slice of splitPayloadIntoChunks(chunk)) {
                  const ok = await mux.sendDataWithCredits(
                    streamId,
                    FrameType.HTTP_RES_DATA,
                    slice,
                  );
                  if (!ok) {
                    res.destroy();
                    return;
                  }
                }
              }
              if (pumpQueue.length === 0 && !stream.closed) {
                res.resume();
              }
              if (ended && pumpQueue.length === 0 && !stream.closed && !mux.isClosed) {
                mux.sendControl(FrameType.HTTP_RES_END, streamId);
                this.#finishStream(session, streamId);
              }
            } finally {
              pumping = false;
            }
          };

          res.on("data", (chunk: Buffer) => {
            if (stream.closed || mux.isClosed) return;
            pumpQueue.push(chunk);
            if (pumpQueue.length > 4) {
              res.pause();
            }
            void drainPump();
          });

          res.on("end", () => {
            ended = true;
            void drainPump();
          });

          res.on("error", () => {
            if (!stream.closed && !mux.isClosed) {
              mux.sendControl(FrameType.STREAM_RESET, streamId, {
                meta: {
                  code: "CONNECTION_INTERRUPTED",
                  message: "Upstream response stream interrupted.",
                } satisfies ErrorMeta,
              });
            }
            this.#finishStream(session, streamId);
          });
        },
      );

      req.setNoDelay(true);
      req.once("socket", (socket) => {
        if (!socket.connecting) {
          stream.reqConnected = true;
          return;
        }
        socket.once("connect", () => {
          stream.reqConnected = true;
          stream.pendingChunks = [];
          stream.pendingBytes = 0;
        });
      });

      stream.req = req;
      if (isFallback) {
        for (const chunk of stream.pendingChunks) {
          req.write(chunk);
        }
        if (stream.reqEnded) {
          req.end();
        }
      }

      req.on("error", (err) => {
        if (stream.closed || mux.isClosed) return;
        const errCode = (err as NodeJS.ErrnoException).code;
        if (
          !isFallback &&
          !stream.reqConnected &&
          errCode === "ECONNREFUSED" &&
          stream.pendingBytes <= MAX_FALLBACK_REQ_BUFFER_BYTES
        ) {
          const fallbackHost: "127.0.0.1" | "::1" = host === "127.0.0.1" ? "::1" : "127.0.0.1";
          attemptRequest(fallbackHost, true);
          return;
        }
        const code: PortalErrorCode =
          errCode === "ECONNREFUSED" || errCode === "EHOSTUNREACH"
            ? "REMOTE_SERVICE_UNAVAILABLE"
            : "CONNECTION_INTERRUPTED";
        const message =
          code === "REMOTE_SERVICE_UNAVAILABLE"
            ? `No service is listening on remote loopback port ${target.port}.`
            : `Upstream HTTP error on remote port ${target.port}.`;
        mux.sendControl(FrameType.STREAM_RESET, streamId, {
          meta: {
            code,
            message,
            statusCode: code === "REMOTE_SERVICE_UNAVAILABLE" ? 502 : 503,
          } satisfies ErrorMeta,
        });
        this.#finishStream(session, streamId);
      });
    };

    attemptRequest(target.targetHost, false);
  }

  #handleHttpReqData(
    session: DataSession,
    streamId: number,
    payload: Uint8Array,
    ackConsumed: (bytes: number) => void,
  ): void {
    const stream = session.streams.get(streamId);
    if (!stream || stream.kind !== "http" || stream.closed || !stream.req) {
      return;
    }
    const copy = Buffer.from(payload);
    if (!stream.reqConnected && stream.pendingBytes + copy.byteLength <= MAX_FALLBACK_REQ_BUFFER_BYTES) {
      stream.pendingChunks.push(copy);
      stream.pendingBytes += copy.byteLength;
    } else if (!stream.reqConnected) {
      stream.pendingChunks = [];
      stream.pendingBytes = MAX_FALLBACK_REQ_BUFFER_BYTES + 1;
    }
    const written = stream.req.write(copy);
    if (written) {
      ackConsumed(payload.byteLength);
    } else {
      stream.req.once("drain", () => ackConsumed(payload.byteLength));
    }
  }

  #handleHttpReqEnd(session: DataSession, streamId: number): void {
    const stream = session.streams.get(streamId);
    if (!stream || stream.kind !== "http" || stream.closed || !stream.req) {
      return;
    }
    stream.reqEnded = true;
    stream.req.end();
  }

  #handleWsOpen(session: DataSession, streamId: number, meta: WsOpenMeta): void {
    const mux = session.mux;
    if (!mux) return;
    if (
      !meta ||
      !Number.isInteger(meta.port) ||
      meta.port < 1 ||
      meta.port > 65535 ||
      typeof meta.path !== "string" ||
      !meta.path.startsWith("/") ||
      meta.path.startsWith("//") ||
      meta.path.includes("\r") ||
      meta.path.includes("\n") ||
      meta.path.includes("\0")
    ) {
      mux.sendControl(FrameType.WS_OPEN_ERR, streamId, {
        meta: {
          code: "PROTOCOL_UNSUPPORTED",
          message: "Malformed WebSocket open request.",
          statusCode: 400,
        } satisfies ErrorMeta,
      });
      return;
    }

    const target = this.#resolveTargetPort(meta.port);
    if (!target) {
      this.#logger.warn(`blocked disallowed WS port ${meta.port}`);
      mux.sendControl(FrameType.WS_OPEN_ERR, streamId, {
        meta: {
          code: "PORT_NOT_AUTHORIZED",
          message: `Remote port ${meta.port} is not authorized on this host.`,
          statusCode: 403,
        } satisfies ErrorMeta,
      });
      return;
    }

    let currentStream: UpstreamWsStream | null = null;
    session.streams.set(streamId, {
      kind: "ws",
      streamId,
      ws: null as unknown as WebSocket,
      closed: false,
    });
    mux.initStream(streamId);

    const attemptWs = (host: "127.0.0.1" | "::1", isFallback: boolean) => {
      if (mux.isClosed) return;
      const existing = session.streams.get(streamId);
      if (!existing || existing.kind !== "ws" || existing.closed) return;

      const hostLiteral = host === "::1" ? `[::1]:${target.port}` : `127.0.0.1:${target.port}`;
      const wsUrl = `ws://${hostLiteral}${meta.path}`;
      const headersObj = tuplesToHeaderObject(
        rewriteRequestHeadersForUpstream(meta.headers, host, target.port, {
          isWebSocket: true,
        }),
      );

      const upstreamWs = new WebSocket(wsUrl, meta.protocols.length > 0 ? meta.protocols : undefined, {
        headers: headersObj as Record<string, string>,
        perMessageDeflate: false,
        handshakeTimeout: 10_000,
        maxPayload: 32 * 1024 * 1024,
      });

      const stream: UpstreamWsStream = {
        kind: "ws",
        streamId,
        ws: upstreamWs,
        closed: false,
      };
      currentStream = stream;
      session.streams.set(streamId, stream);

      let opened = false;
      let retried = false;

      upstreamWs.on("upgrade", (res) => {
        if (stream.closed || mux.isClosed || currentStream !== stream) return;
        opened = true;
        const rawProto = res.headers["sec-websocket-protocol"];
        const negotiatedProto =
          (Array.isArray(rawProto) ? rawProto[0] : rawProto) ||
          upstreamWs.protocol ||
          undefined;
        const okMeta: WsOpenOkMeta = {
          protocol: negotiatedProto,
          headers: sanitizeResponseHeadersForTunnel(res.rawHeaders).filter(
            ([name]) => name.toLowerCase() === "set-cookie",
          ),
        };
        mux.sendControl(FrameType.WS_OPEN_OK, streamId, { meta: okMeta });
      });

      upstreamWs.on("open", () => {
        if (!opened && !stream.closed && !mux.isClosed && currentStream === stream) {
          opened = true;
          mux.sendControl(FrameType.WS_OPEN_OK, streamId, {
            meta: { protocol: upstreamWs.protocol || undefined } satisfies WsOpenOkMeta,
          });
        }
      });

      upstreamWs.on("unexpected-response", (_req, res) => {
        if (stream.closed || mux.isClosed || currentStream !== stream) {
          res.resume();
          return;
        }
        res.resume();
        mux.sendControl(FrameType.WS_OPEN_ERR, streamId, {
          meta: {
            code: res.statusCode === 401 || res.statusCode === 403 ? "AUTH_INVALID" : "PROTOCOL_UNSUPPORTED",
            message: `Upstream WebSocket upgrade rejected with HTTP ${res.statusCode ?? 502}.`,
            statusCode: res.statusCode ?? 502,
          } satisfies ErrorMeta,
        });
        this.#finishStream(session, streamId);
      });

      let wsSendChain: Promise<void> = Promise.resolve();
      upstreamWs.on("message", (raw: RawData, isBinary: boolean) => {
        if (stream.closed || mux.isClosed || currentStream !== stream) return;
        const bytes = rawDataToUint8Array(raw);
        const chunks = splitPayloadIntoChunks(bytes);
        wsSendChain = wsSendChain.then(async () => {
          if (chunks.length === 0) {
            await mux.sendDataWithCredits(streamId, FrameType.WS_FRAME, new Uint8Array(0), {
              flags: (isBinary ? WsFrameFlag.BINARY : 0) | WsFrameFlag.FIN,
            });
            return;
          }
          for (let i = 0; i < chunks.length; i++) {
            if (stream.closed || mux.isClosed) break;
            const isLast = i === chunks.length - 1;
            const flags = (isBinary ? WsFrameFlag.BINARY : 0) | (isLast ? WsFrameFlag.FIN : 0);
            await mux.sendDataWithCredits(streamId, FrameType.WS_FRAME, chunks[i], { flags });
          }
        });
      });

      upstreamWs.on("close", (code, reason) => {
        if (retried || stream.closed || currentStream !== stream) return;
        wsSendChain.finally(() => {
          if (retried || stream.closed || mux.isClosed || currentStream !== stream) return;
          mux.sendControl(FrameType.WS_CLOSE, streamId, {
            meta: {
              code: normalizeWsCloseCode(code),
              reason: truncateWsReason(reason.toString("utf8")),
            } satisfies WsCloseMeta,
          });
          this.#finishStream(session, streamId);
        });
      });

      upstreamWs.on("error", (err) => {
        if (stream.closed || mux.isClosed || currentStream !== stream) return;
        const errCode = (err as NodeJS.ErrnoException).code;
        if (!opened && !isFallback && errCode === "ECONNREFUSED") {
          retried = true;
          const fallbackHost: "127.0.0.1" | "::1" = host === "127.0.0.1" ? "::1" : "127.0.0.1";
          attemptWs(fallbackHost, true);
          return;
        }
        if (!opened) {
          mux.sendControl(FrameType.WS_OPEN_ERR, streamId, {
            meta: {
              code: errCode === "ECONNREFUSED" ? "REMOTE_SERVICE_UNAVAILABLE" : "CONNECTION_INTERRUPTED",
              message:
                errCode === "ECONNREFUSED"
                  ? `No WebSocket service listening on remote loopback port ${target.port}.`
                  : `Upstream WebSocket error on remote port ${target.port}.`,
              statusCode: 502,
            } satisfies ErrorMeta,
          });
          this.#finishStream(session, streamId);
        }
      });
    };

    attemptWs(target.targetHost, false);
  }

  #handleWsFrameFromClient(
    session: DataSession,
    frame: MuxFrame,
    ackConsumed: (bytes: number) => void,
  ): void {
    const stream = session.streams.get(frame.streamId);
    if (!stream || stream.kind !== "ws" || stream.closed || !stream.ws) return;
    const isBinary = (frame.flags & WsFrameFlag.BINARY) !== 0;
    const isFin = (frame.flags & WsFrameFlag.FIN) !== 0;
    const key = `${session.connectionId}:${frame.streamId}`;

    if (!isFin) {
      let state = this.#wsReassembly.get(key);
      if (!state) {
        state = { chunks: [], totalBytes: 0, isBinary };
        this.#wsReassembly.set(key, state);
      }
      state.totalBytes += frame.payload.byteLength;
      if (state.totalBytes > MAX_WS_REASSEMBLY_BYTES) {
        this.#wsReassembly.delete(key);
        safeCloseWebSocket(stream.ws, 1009, "message too large");
        session.mux?.sendControl(FrameType.WS_CLOSE, frame.streamId, {
          meta: { code: 1009, reason: "message too large" } satisfies WsCloseMeta,
        });
        this.#finishStream(session, frame.streamId);
        return;
      }
      state.chunks.push(new Uint8Array(frame.payload));
      ackConsumed(frame.payload.byteLength);
      return;
    }

    const pending = this.#wsReassembly.get(key);
    let data: Buffer;
    if (pending) {
      this.#wsReassembly.delete(key);
      data = Buffer.concat([...pending.chunks, frame.payload]);
    } else {
      data = Buffer.from(frame.payload);
    }

    if (stream.ws.readyState === WebSocket.OPEN) {
      stream.ws.send(
        (pending ? pending.isBinary : isBinary) ? data : data.toString("utf8"),
        { binary: pending ? pending.isBinary : isBinary },
        () => ackConsumed(frame.payload.byteLength),
      );
    }
  }

  #handleWsCloseFromClient(
    session: DataSession,
    streamId: number,
    meta: WsCloseMeta | null,
  ): void {
    const stream = session.streams.get(streamId);
    if (!stream || stream.kind !== "ws") return;
    this.#wsReassembly.delete(`${session.connectionId}:${streamId}`);
    if (stream.ws) {
      safeCloseWebSocket(stream.ws, meta?.code ?? 1000, meta?.reason);
    }
    this.#finishStream(session, streamId);
  }

  #finishStream(session: DataSession, streamId: number): void {
    const stream = session.streams.get(streamId);
    if (stream) {
      stream.closed = true;
      session.streams.delete(streamId);
    }
    this.#wsReassembly.delete(`${session.connectionId}:${streamId}`);
    session.mux?.releaseStream(streamId);
  }

  #abortUpstreamStream(stream: UpstreamHttpStream | UpstreamWsStream): void {
    if (stream.closed) return;
    stream.closed = true;
    if (stream.kind === "http") {
      try {
        stream.req?.destroy();
      } catch {
        // Ignore.
      }
      try {
        stream.res?.destroy();
      } catch {
        // Ignore.
      }
    } else if (stream.ws) {
      safeCloseWebSocket(stream.ws, 1001, "stream reset");
    }
  }
}

function hashTokenBytes(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

function parseControlMessage(raw: RawData): ControlMessage | null {
  try {
    const text = Buffer.from(rawDataToUint8Array(raw)).toString("utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (parsed.type === "sync" && Array.isArray(parsed.connectionIds)) {
      return {
        type: "sync",
        connectionIds: parsed.connectionIds.filter((id): id is string => typeof id === "string"),
      };
    }
    if (parsed.type === "connected" && typeof parsed.connectionId === "string") {
      return { type: "connected", connectionId: parsed.connectionId };
    }
    if (parsed.type === "disconnected" && typeof parsed.connectionId === "string") {
      return { type: "disconnected", connectionId: parsed.connectionId };
    }
    return null;
  } catch {
    return null;
  }
}
