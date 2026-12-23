import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import type { Transport } from "@getpaseo/relay/e2ee";
import { z } from "zod";
import {
  decodeTransportFrame,
  encodeTransportFrame,
} from "../shared/bridge-codec.js";
import {
  AutoConnectBundleSchema,
  OptionalLocalPortSchema,
  OriginPathSchema,
  PortSchema,
  PortVisibilitySchema,
  UpdatePortalSettingsInputSchema,
} from "../shared/types.js";
import type { PortalService } from "./portal-service.js";
import type { SafeLogger } from "./redact.js";
import { rawDataToUint8Array, safeCloseWebSocket } from "./ws-utils.js";

export const DEFAULT_LOCAL_CONTROLLER_PORT_START = 18765;
export const DEFAULT_LOCAL_CONTROLLER_PORT_END = 18774;

const MAX_BODY_BYTES = 512 * 1024;

export function isAllowedLocalControllerOrigin(origin: string | undefined): boolean {
  if (!origin) return true;
  const trimmed = origin.trim();
  if (!trimmed) return false;
  if (trimmed === "null") return true; // Electron file:// / sandboxed renderer
  if (trimmed === "https://app.paseo.sh") return true;
  if (trimmed.startsWith("app://") || trimmed.startsWith("file://") || trimmed.startsWith("paseo://")) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  } catch {
    return false;
  }
}

const SyncBodySchema = z.object({
  bundle: AutoConnectBundleSchema.optional(),
  bundles: z.array(AutoConnectBundleSchema).max(64).optional(),
  sshTargetOverrides: z.record(z.string(), z.string().nullable()).optional(),
});

const OpenForwardBodySchema = z.object({
  bundle: AutoConnectBundleSchema.optional(),
  hostRefId: z.string().min(1).optional(),
  remotePort: PortSchema,
  path: OriginPathSchema.default("/"),
  name: z.string().max(120).optional(),
  preferredLocalPort: OptionalLocalPortSchema.default(0),
  visibility: PortVisibilitySchema.default("private"),
});

const UpdateForwardBodySchema = z.object({
  id: z.string().min(1),
  preferredLocalPort: OptionalLocalPortSchema.optional(),
  visibility: PortVisibilitySchema.optional(),
  path: OriginPathSchema.optional(),
  name: z.string().max(120).optional(),
});

const SetPortAttributeBodySchema = z.object({
  hostKey: z.string().min(1).max(160).default("self"),
  port: PortSchema,
  label: z.string().max(120).nullable().optional(),
  defaultPath: OriginPathSchema.nullable().optional(),
  autoForward: z.boolean().optional(),
  ignored: z.boolean().optional(),
});

const IdBodySchema = z.object({
  id: z.string().min(1),
});

const HostRefBodySchema = z.object({
  hostRefId: z.string().min(1),
});

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "BodyTooLargeError";
  }
}

export interface LocalControllerOptions {
  enabled?: boolean;
  preferredPort?: number;
  portRangeEnd?: number;
}

export class LocalControllerServer {
  readonly #service: PortalService;
  readonly #logger: SafeLogger;
  readonly #enabled: boolean;
  readonly #preferredPort: number;
  readonly #portRangeEnd: number;

  #server: Server | null = null;
  #wss: WebSocketServer | null = null;
  #port: number | null = null;

  constructor(
    service: PortalService,
    logger: SafeLogger,
    options: LocalControllerOptions = {},
  ) {
    this.#service = service;
    this.#logger = logger;
    this.#enabled = options.enabled ?? true;
    this.#preferredPort = options.preferredPort ?? DEFAULT_LOCAL_CONTROLLER_PORT_START;
    this.#portRangeEnd =
      options.preferredPort === 0
        ? 0
        : (options.portRangeEnd ?? DEFAULT_LOCAL_CONTROLLER_PORT_END);
  }

  get port(): number | null {
    return this.#port;
  }

  async start(): Promise<number | null> {
    if (!this.#enabled || this.#server) return this.#port;

    const server = createServer((req, res) => {
      void this.#handleHttp(req, res);
    });
    const wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      maxPayload: 32 * 1024 * 1024,
    });

    server.on("upgrade", (req, socket, head) => {
      const origin = firstHeader(req, "origin");
      if (!isAllowedLocalControllerOrigin(origin)) {
        socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      let parsed: URL;
      try {
        parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (parsed.pathname !== "/portal-local/v1/rpc-bridge") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const hostRefId = parsed.searchParams.get("hostRefId")?.trim() ?? "";
      if (!hostRefId) {
        socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        this.#handleBridgeSocket(hostRefId, ws);
      });
    });

    const boundPort = await this.#bindPort(server);
    if (boundPort === null) {
      wss.close();
      return null;
    }
    this.#server = server;
    this.#wss = wss;
    this.#port = boundPort;
    return boundPort;
  }

  async stop(): Promise<void> {
    const wss = this.#wss;
    const server = this.#server;
    this.#wss = null;
    this.#server = null;
    this.#port = null;
    const hadClients = Boolean(wss && wss.clients.size > 0);
    if (wss) {
      for (const client of wss.clients) {
        safeCloseWebSocket(client, 1001, "server stopping");
      }
      wss.close();
    }
    if (server?.listening) {
      await new Promise<void>((resolve) => {
        if (!hadClients) {
          server.close(() => resolve());
          server.closeAllConnections?.();
          return;
        }
        const timer = setTimeout(() => {
          if (wss) {
            for (const client of wss.clients) {
              try {
                client.terminate();
              } catch {
                // Ignore.
              }
            }
          }
          server.closeAllConnections?.();
          resolve();
        }, 250);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
        server.closeIdleConnections?.();
      });
    }
  }

  async #bindPort(server: Server): Promise<number | null> {
    const tryListen = (port: number) =>
      new Promise<number | null>((resolve) => {
        const onError = () => {
          server.off("listening", onListening);
          resolve(null);
        };
        const onListening = () => {
          server.off("error", onError);
          const addr = server.address();
          resolve(addr && typeof addr === "object" ? addr.port : null);
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, "127.0.0.1");
      });

    if (this.#preferredPort === 0) {
      return await tryListen(0);
    }
    for (let p = this.#preferredPort; p <= this.#portRangeEnd; p++) {
      const bound = await tryListen(p);
      if (bound !== null) return bound;
    }
    this.#logger.warn(
      `local controller ports ${this.#preferredPort}-${this.#portRangeEnd} busy`,
    );
    return null;
  }

  #setCorsHeaders(req: IncomingMessage, res: ServerResponse): boolean {
    const origin = firstHeader(req, "origin");
    if (!isAllowedLocalControllerOrigin(origin)) {
      return false;
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Paseo-Portal-Local");
      res.setHeader("Access-Control-Allow-Private-Network", "true");
      res.setHeader("Access-Control-Max-Age", "600");
    }
    return true;
  }

  async #handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const originAllowed = this.#setCorsHeaders(req, res);
    if (!originAllowed) {
      this.#writeJson(res, 403, { error: "Origin rejected by Portal local controller" });
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    // Require custom header on every GET/POST so third-party sites cannot read or trigger actions.
    if (firstHeader(req, "x-paseo-portal-local") !== "1") {
      this.#writeJson(res, 403, { error: "Missing X-Paseo-Portal-Local header" });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      this.#writeJson(res, 400, { error: "Invalid request URL" });
      return;
    }
    const pathname = parsedUrl.pathname;

    try {
      if (req.method === "GET" && pathname === "/portal-local/v1/state") {
        this.#writeJson(res, 200, this.#service.getState());
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/settings/update") {
        const body = UpdatePortalSettingsInputSchema.parse(await readJsonBody(req));
        const state = this.#service.updateSettings(body);
        this.#writeJson(res, 200, state);
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/hosts/sync") {
        const body = SyncBodySchema.parse(await readJsonBody(req));
        const list = [
          ...(body.bundle ? [body.bundle] : []),
          ...(body.bundles ?? []),
        ];
        const hosts = await this.#service.syncRemoteBundles(list, body.sshTargetOverrides);
        this.#writeJson(res, 200, { hosts, state: this.#service.getState() });
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/forwards/open") {
        const body = OpenForwardBodySchema.parse(await readJsonBody(req));
        let hostRefId = body.hostRefId;
        if (body.bundle) {
          const [synced] = await this.#service.syncRemoteBundles([body.bundle]);
          hostRefId = synced.id;
        }
        if (!hostRefId) {
          this.#writeJson(res, 400, { error: "hostRefId or bundle is required" });
          return;
        }
        const opened = await this.#service.openForward({
          hostRefId,
          remotePort: body.remotePort,
          path: body.path,
          name: body.name,
          preferredLocalPort: body.preferredLocalPort,
          visibility: body.visibility,
        });
        this.#writeJson(res, 200, opened);
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/forwards/update") {
        const body = UpdateForwardBodySchema.parse(await readJsonBody(req));
        const updated = await this.#service.updateForward(body);
        this.#writeJson(res, 200, updated);
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/ports/set-attribute") {
        const body = SetPortAttributeBodySchema.parse(await readJsonBody(req));
        const state = await this.#service.setPortAttribute(body);
        this.#writeJson(res, 200, state);
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/forwards/stop") {
        const body = IdBodySchema.parse(await readJsonBody(req));
        const state = await this.#service.stopForward(body.id);
        this.#writeJson(res, 200, state);
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/forwards/remove") {
        const body = IdBodySchema.parse(await readJsonBody(req));
        const state = await this.#service.removeForward(body.id);
        this.#writeJson(res, 200, state);
        return;
      }

      if (req.method === "POST" && pathname === "/portal-local/v1/hosts/reconnect") {
        const body = HostRefBodySchema.parse(await readJsonBody(req));
        const state = this.#service.reconnectHost(body.hostRefId);
        this.#writeJson(res, 200, state);
        return;
      }

      this.#writeJson(res, 404, { error: "Not found" });
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        req.resume();
        if (!res.headersSent && !res.destroyed) {
          res.setHeader("Connection", "close");
        }
        this.#writeJson(res, 400, { error: err.message });
        return;
      }
      if (err instanceof z.ZodError) {
        const msg = err.issues
          .map((issue) => (issue.path.length > 0 ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
          .join("; ");
        this.#writeJson(res, 400, { error: msg || "Invalid request payload" });
        return;
      }
      if (err instanceof SyntaxError) {
        this.#writeJson(res, 400, { error: "Invalid JSON body" });
        return;
      }
      const msg = err instanceof Error ? err.message : "Bad request";
      this.#writeJson(res, 400, { error: msg });
    }
  }

  #handleBridgeSocket(hostRefId: string, ws: WebSocket): void {
    const transport: Transport = {
      send: async (data: string | ArrayBuffer) => {
        const packet = encodeTransportFrame(data);
        await new Promise<void>((resolve, reject) => {
          ws.send(packet, { binary: true }, (err) => (err ? reject(err) : resolve()));
        });
      },
      close: (code?: number, reason?: string) => safeCloseWebSocket(ws, code, reason),
      onmessage: null,
      onclose: null,
      onerror: null,
    };

    ws.on("message", (raw: RawData) => {
      const bytes = rawDataToUint8Array(raw);
      const decoded = decodeTransportFrame(bytes);
      if (!decoded) return;
      transport.onmessage?.({ data: decoded.data, isBinary: decoded.isBinary });
    });

    ws.on("close", (code, reason) => {
      transport.onclose?.(code, reason.toString("utf8"));
    });

    ws.on("error", () => {
      this.#logger.debug(`local controller bridge ws error (${hostRefId})`);
    });

    void this.#service.attachBridgeTransport(hostRefId, transport, () => {
      safeCloseWebSocket(ws, 1000, "detached");
    });
  }

  #writeJson(res: ServerResponse, statusCode: number, data: unknown): void {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body)),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(body);
  }
}

function firstHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const contentLengthHeader = firstHeader(req, "content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      throw new BodyTooLargeError();
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > MAX_BODY_BYTES) {
      throw new BodyTooLargeError();
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
