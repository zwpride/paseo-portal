import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { WebSocket, type RawData } from "ws";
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
  ws: WebSocket;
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
  onStatusChange?: () => void;
}

export class PortalRemoteNode {
  readonly #logger: SafeLogger;
  readonly #callbacks: RemoteNodeCallbacks;
  readonly #reconnectBaseMs: number;
  readonly #reconnectMaxMs: number;
  readonly #heartbeatIntervalMs: number;

  #running = false;
  #status: RemoteRelayStatus = "disabled";
  #fault: PortalFault | null = null;
  #controlWs: WebSocket | null = null;
  #controlPingTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  #reconnectAttempt = 0;
  #dataSessions = new Map<string, DataSession>();

  constructor(
    callbacks: RemoteNodeCallbacks,
    logger: SafeLogger,
    options: {
      reconnectBaseMs?: number;
      reconnectMaxMs?: number;
      heartbeatIntervalMs?: number;
    } = {},
  ) {
    this.#callbacks = callbacks;
    this.#logger = logger;
    this.#reconnectBaseMs = options.reconnectBaseMs ?? 500;
    this.#reconnectMaxMs = options.reconnectMaxMs ?? 15_000;
    this.#heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
  }

  get status(): RemoteRelayStatus {
    return this.#status;
  }

  get fault(): PortalFault | null {
    return this.#fault;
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
    this.#connectControl();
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
    for (const session of Array.from(this.#dataSessions.values())) {
      this.#closeDataSession(session, 1000, "remote sharing disabled");
    }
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
        session.ws.terminate();
      } catch {
        // Ignore.
      }
    }
  }

  #setStatus(status: RemoteRelayStatus, fault: PortalFault | null): void {
    if (this.#status === status && this.#fault?.code === fault?.code && this.#fault?.message === fault?.message) {
      return;
    }
    this.#status = status;
    this.#fault = fault;
    this.#callbacks.onStatusChange?.();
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
          this.#openDataSession(connId);
        }
      } else if (msg.type === "connected" && msg.connectionId) {
        this.#openDataSession(msg.connectionId);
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
    if (!this.#running || this.#reconnectTimer) return;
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

  #openDataSession(connectionId: string): void {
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

    const session: DataSession = {
      connectionId,
      ws,
      channel: null,
      mux: null,
      authenticatedPairingId: null,
      streams: new Map(),
      pingTimer: null,
    };
    this.#dataSessions.set(connectionId, session);

    const keyPair: KeyPair = {
      publicKey: importPublicKey(identity.publicKeyB64),
      secretKey: importSecretKey(identity.secretKeyB64),
    };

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
      if (!this.#running || !this.#dataSessions.has(connectionId)) {
        ws.terminate();
        return;
      }
      session.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.ping();
      }, 25_000);
      session.pingTimer.unref?.();

      void openDaemonSecureChannel(transport, {
        daemonKeyPair: keyPair,
        minimumMode: "protected",
        events: {
          onopen: () => {
            if (!session.channel) return;
            session.mux = new PortalMuxSession({
              channel: session.channel,
              logger: this.#logger,
              label: `remote:${connectionId.slice(0, 8)}`,
              heartbeatIntervalMs: this.#heartbeatIntervalMs,
              onFrame: (frame, ack) => this.#handleMuxFrame(session, frame, ack),
              onClose: () => this.#closeDataSession(session, 1000, "mux closed"),
            });
          },
          onmessage: (data) => {
            session.mux?.handleRawMessage(data);
          },
          onclose: () => {
            this.#closeDataSession(session, 1000, "secure channel closed");
          },
          onerror: () => {
            this.#logger.debug(`remote secure channel error (${connectionId.slice(0, 8)})`);
          },
        },
      })
        .then((channel) => {
          if (!this.#dataSessions.has(connectionId)) {
            channel.close(1000, "session cancelled");
            return;
          }
          session.channel = channel;
          if (!session.mux && channel.isOpen()) {
            session.mux = new PortalMuxSession({
              channel,
              logger: this.#logger,
              label: `remote:${connectionId.slice(0, 8)}`,
              heartbeatIntervalMs: this.#heartbeatIntervalMs,
              onFrame: (frame, ack) => this.#handleMuxFrame(session, frame, ack),
              onClose: () => this.#closeDataSession(session, 1000, "mux closed"),
            });
          }
        })
        .catch(() => {
          this.#logger.warn(`remote Noise handshake rejected (${connectionId.slice(0, 8)})`);
          this.#closeDataSession(session, 1008, "secure handshake failed");
        });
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
    session.mux?.close(code, reason);
    safeCloseWebSocket(session.ws, code, reason);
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
    if (expectedHex.byteLength !== actualHex.byteLength || !timingSafeEqual(expectedHex, actualHex)) {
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

  #findAuthorizedService(port: number): AuthorizedService | undefined {
    return this.#callbacks
      .getAuthorizedServices()
      .find((svc) => svc.enabled && svc.port === port);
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
      meta.path.startsWith("//")
    ) {
      mux.sendControl(FrameType.STREAM_RESET, streamId, {
        meta: { code: "PROTOCOL_UNSUPPORTED", message: "Malformed HTTP request head." } satisfies ErrorMeta,
      });
      return;
    }

    const service = this.#findAuthorizedService(meta.port);
    if (!service) {
      this.#logger.warn(`blocked unauthorized HTTP port ${meta.port}`);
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

    const upstreamHeaders = tuplesToHeaderObject(
      rewriteRequestHeadersForUpstream(meta.headers, service.targetHost, service.port),
    );
    const stream: UpstreamHttpStream = {
      kind: "http",
      streamId,
      req: null,
      res: null,
      closed: false,
    };
    session.streams.set(streamId, stream);
    mux.initStream(streamId);

    const req = httpRequest(
      {
        hostname: service.targetHost,
        port: service.port,
        method: meta.method,
        path: meta.path,
        headers: upstreamHeaders,
      },
      (res) => {
        if (stream.closed || mux.isClosed) {
          res.destroy();
          return;
        }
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
          // Apply gentle backpressure if buffered chunks grow large.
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
    stream.req = req;

    req.on("error", (err) => {
      if (stream.closed || mux.isClosed) return;
      const errCode = (err as NodeJS.ErrnoException).code;
      const code: PortalErrorCode =
        errCode === "ECONNREFUSED" || errCode === "EHOSTUNREACH"
          ? "REMOTE_SERVICE_UNAVAILABLE"
          : "CONNECTION_INTERRUPTED";
      const message =
        code === "REMOTE_SERVICE_UNAVAILABLE"
          ? `No service is listening on remote 127.0.0.1:${service.port}.`
          : `Upstream HTTP error on remote port ${service.port}.`;
      mux.sendControl(FrameType.STREAM_RESET, streamId, {
        meta: {
          code,
          message,
          statusCode: code === "REMOTE_SERVICE_UNAVAILABLE" ? 502 : 503,
        } satisfies ErrorMeta,
      });
      this.#finishStream(session, streamId);
    });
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
      meta.path.startsWith("//")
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

    const service = this.#findAuthorizedService(meta.port);
    if (!service) {
      this.#logger.warn(`blocked unauthorized WS port ${meta.port}`);
      mux.sendControl(FrameType.WS_OPEN_ERR, streamId, {
        meta: {
          code: "PORT_NOT_AUTHORIZED",
          message: `Remote port ${meta.port} is not authorized on this host.`,
          statusCode: 403,
        } satisfies ErrorMeta,
      });
      return;
    }

    const hostLiteral = service.targetHost === "::1" ? `[::1]:${service.port}` : `127.0.0.1:${service.port}`;
    const wsUrl = `ws://${hostLiteral}${meta.path}`;
    const headersObj = tuplesToHeaderObject(
      rewriteRequestHeadersForUpstream(meta.headers, service.targetHost, service.port, {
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
    session.streams.set(streamId, stream);
    mux.initStream(streamId);

    let opened = false;

    upstreamWs.on("upgrade", (res) => {
      if (stream.closed || mux.isClosed) return;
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
      if (!opened && !stream.closed && !mux.isClosed) {
        opened = true;
        mux.sendControl(FrameType.WS_OPEN_OK, streamId, {
          meta: { protocol: upstreamWs.protocol || undefined } satisfies WsOpenOkMeta,
        });
      }
    });

    upstreamWs.on("unexpected-response", (_req, res) => {
      if (stream.closed || mux.isClosed) {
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
      if (stream.closed || mux.isClosed) return;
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
      if (stream.closed) return;
      wsSendChain.finally(() => {
        if (stream.closed || mux.isClosed) return;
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
      if (stream.closed || mux.isClosed) return;
      if (!opened) {
        const errCode = (err as NodeJS.ErrnoException).code;
        mux.sendControl(FrameType.WS_OPEN_ERR, streamId, {
          meta: {
            code: errCode === "ECONNREFUSED" ? "REMOTE_SERVICE_UNAVAILABLE" : "CONNECTION_INTERRUPTED",
            message:
              errCode === "ECONNREFUSED"
                ? `No WebSocket service listening on remote 127.0.0.1:${service.port}.`
                : `Upstream WebSocket error on remote port ${service.port}.`,
            statusCode: 502,
          } satisfies ErrorMeta,
        });
        this.#finishStream(session, streamId);
      }
    });
  }

  #wsReassembly = new Map<string, { chunks: Uint8Array[]; isBinary: boolean }>();

  #handleWsFrameFromClient(
    session: DataSession,
    frame: MuxFrame,
    ackConsumed: (bytes: number) => void,
  ): void {
    const stream = session.streams.get(frame.streamId);
    if (!stream || stream.kind !== "ws" || stream.closed) return;
    const isBinary = (frame.flags & WsFrameFlag.BINARY) !== 0;
    const isFin = (frame.flags & WsFrameFlag.FIN) !== 0;
    const key = `${session.connectionId}:${frame.streamId}`;

    if (!isFin) {
      let state = this.#wsReassembly.get(key);
      if (!state) {
        state = { chunks: [], isBinary };
        this.#wsReassembly.set(key, state);
      }
      state.chunks.push(new Uint8Array(frame.payload));
      ackConsumed(frame.payload.byteLength);
      return;
    }

    const pending = this.#wsReassembly.get(key);
    let data: Buffer;
    let totalBytes = frame.payload.byteLength;
    if (pending) {
      this.#wsReassembly.delete(key);
      const parts = [...pending.chunks, frame.payload];
      totalBytes = parts.reduce((sum, p) => sum + p.byteLength, 0);
      data = Buffer.concat(parts);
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
    void totalBytes;
  }

  #handleWsCloseFromClient(
    session: DataSession,
    streamId: number,
    meta: WsCloseMeta | null,
  ): void {
    const stream = session.streams.get(streamId);
    if (!stream || stream.kind !== "ws") return;
    this.#wsReassembly.delete(`${session.connectionId}:${streamId}`);
    safeCloseWebSocket(stream.ws, meta?.code ?? 1000, meta?.reason);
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
    } else {
      safeCloseWebSocket(stream.ws, 1001, "stream reset");
    }
  }
}

import { createHash } from "node:crypto";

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
