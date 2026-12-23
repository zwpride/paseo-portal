import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import { generateDemoData } from "./generate-data.js";

const DEFAULT_PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "public");
const DEFAULT_DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), ".generated");

export interface DemoServerOptions {
  port?: number;
  hostLabel?: string;
  dataDir?: string;
  publicDir?: string;
  sseIntervalMs?: number;
  sseMaxEvents?: number;
}

export class ExperimentDashboardServer {
  readonly hostLabel: string;
  readonly dataDir: string;
  readonly publicDir: string;
  readonly #sseIntervalMs: number;
  readonly #sseMaxEvents: number;
  #server: Server;
  #wss: WebSocketServer;
  #port = 0;
  #annotations: Array<{ id: number; text: string; ts: string }> = [];
  #sseClients = new Set<ServerResponse>();
  #sseTimers = new Set<ReturnType<typeof setInterval>>();

  constructor(options: DemoServerOptions = {}) {
    this.hostLabel = options.hostLabel ?? "remote-linux-demo";
    this.dataDir = options.dataDir ?? DEFAULT_DATA_DIR;
    this.publicDir = options.publicDir ?? DEFAULT_PUBLIC_DIR;
    this.#sseIntervalMs = options.sseIntervalMs ?? 1000;
    this.#sseMaxEvents = options.sseMaxEvents ?? 0;

    if (!existsSync(join(this.dataDir, "experiments.json"))) {
      generateDemoData(this.dataDir);
    }

    this.#server = createServer((req, res) => {
      this.#handleRequest(req, res);
    });
    this.#wss = new WebSocketServer({
      noServer: true,
      perMessageDeflate: false,
      handleProtocols: (protocols) => {
        if (protocols.has("portal-demo.v1")) return "portal-demo.v1";
        return false;
      },
    });
    this.#server.on("upgrade", (req, socket, head) => {
      const pathOnly = (req.url ?? "/").split("?")[0];
      if (pathOnly !== "/ws") {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      this.#wss.handleUpgrade(req, socket, head, (ws) => {
        ws.on("message", (data, isBinary) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(data, { binary: isBinary });
          }
        });
      });
    });
  }

  get port(): number {
    return this.#port;
  }

  get annotationCount(): number {
    return this.#annotations.length;
  }

  get activeWebSocketCount(): number {
    return this.#wss.clients.size;
  }

  notifyFileUpdated(experimentId: string): void {
    const payload = `data: ${JSON.stringify({ type: "file_updated", experimentId, ts: Date.now() })}\n\n`;
    for (const res of this.#sseClients) {
      res.write(payload);
    }
  }

  async start(preferredPort = 0): Promise<number> {
    this.#server.listen(preferredPort, "127.0.0.1");
    await once(this.#server, "listening");
    const addr = this.#server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind demo server");
    this.#port = addr.port;
    return this.#port;
  }

  async stop(): Promise<void> {
    for (const timer of this.#sseTimers) clearInterval(timer);
    this.#sseTimers.clear();
    for (const res of this.#sseClients) {
      res.end();
    }
    this.#sseClients.clear();
    for (const client of this.#wss.clients) {
      client.close(1000, "demo stopping");
    }
    this.#wss.close();
    if (this.#server.listening) {
      await new Promise<void>((resolve) => {
        this.#server.close(() => resolve());
        this.#server.closeAllConnections?.();
      });
    }
  }

  #sendWithEtagAndGzip(
    req: IncomingMessage,
    res: ServerResponse,
    contentType: string,
    body: Buffer,
    extraHeaders: Record<string, string> = {},
  ): void {
    const method = (req.method ?? "GET").toUpperCase();
    const etag = `W/"${createHash("sha1").update(body).digest("hex").slice(0, 16)}"`;
    if (req.headers["if-none-match"] === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache", ...extraHeaders });
      res.end();
      return;
    }
    const acceptGzip = String(req.headers["accept-encoding"] ?? "").includes("gzip");
    const shouldGzip = acceptGzip && body.byteLength > 256 && !contentType.startsWith("image/") && !contentType.includes("octet-stream");
    const out = shouldGzip ? gzipSync(body) : body;
    const headers: Record<string, string> = {
      "Content-Type": contentType,
      "Content-Length": String(out.byteLength),
      ETag: etag,
      "Cache-Control": "no-cache",
      Vary: "Accept-Encoding",
      ...extraHeaders,
    };
    if (shouldGzip) headers["Content-Encoding"] = "gzip";
    res.writeHead(200, headers);
    if (method === "HEAD") {
      res.end();
      return;
    }
    res.end(out);
  }

  #handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${this.#port}`);
    const pathname = parsedUrl.pathname;

    // Strictly reject traversal attempts.
    if (pathname.includes("..") || pathname.includes("\0") || pathname.includes("\\")) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Forbidden");
      return;
    }

    // Relative redirect routes.
    if (pathname === "/" || pathname === "/report") {
      res.writeHead(302, { Location: "/report/" });
      res.end();
      return;
    }

    // Static allow-listed assets under /report/
    if (method === "GET" || method === "HEAD") {
      if (pathname === "/report/" || pathname === "/report/index.html") {
        this.#sendWithEtagAndGzip(req, res, "text/html; charset=utf-8", readFileSync(join(this.publicDir, "index.html")));
        return;
      }
      if (pathname === "/report/styles.css") {
        this.#sendWithEtagAndGzip(req, res, "text/css; charset=utf-8", readFileSync(join(this.publicDir, "styles.css")));
        return;
      }
      if (pathname === "/report/app.js") {
        this.#sendWithEtagAndGzip(req, res, "text/javascript; charset=utf-8", readFileSync(join(this.publicDir, "app.js")));
        return;
      }
      if (pathname === "/report/logo.png") {
        this.#sendWithEtagAndGzip(req, res, "image/png", readFileSync(join(this.dataDir, "logo.png")));
        return;
      }
      if (pathname === "/api/bundle-1mb.js") {
        this.#sendWithEtagAndGzip(req, res, "text/javascript; charset=utf-8", readFileSync(join(this.dataDir, "bundle-1mb.js")));
        return;
      }
      if (pathname === "/api/payload-100kb") {
        this.#sendWithEtagAndGzip(req, res, "application/json; charset=utf-8", readFileSync(join(this.dataDir, "payload-100kb.json")));
        return;
      }
      if (pathname === "/api/artifact-10mb.bin") {
        const filePath = join(this.dataDir, "artifact-10mb.bin");
        const st = statSync(filePath);
        const sha = readFileSync(join(this.dataDir, "artifact-10mb.sha256"), "utf8").trim();
        res.writeHead(200, {
          "Content-Type": "application/octet-stream",
          "Content-Length": String(st.size),
          "X-Artifact-Sha256": sha,
          "Cache-Control": "no-store",
        });
        if (method === "HEAD") {
          res.end();
          return;
        }
        createReadStream(filePath).pipe(res);
        return;
      }
      if (pathname === "/api/experiments") {
        const raw = JSON.parse(readFileSync(join(this.dataDir, "experiments.json"), "utf8"));
        const body = Buffer.from(
          JSON.stringify({
            hostLabel: this.hostLabel,
            queryEcho: parsedUrl.searchParams.get("tag") ?? null,
            experiments: raw.experiments,
          }),
          "utf8",
        );
        this.#sendWithEtagAndGzip(req, res, "application/json; charset=utf-8", body);
        return;
      }
      const expMatch = /^\/api\/experiments\/([a-z0-9-]+)$/.exec(pathname);
      if (expMatch) {
        const expFile = join(this.dataDir, `${expMatch[1]}.json`);
        if (!existsSync(expFile)) {
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }
        this.#sendWithEtagAndGzip(req, res, "application/json; charset=utf-8", readFileSync(expFile));
        return;
      }
      if (pathname === "/api/annotations") {
        const body = Buffer.from(
          JSON.stringify({ hostLabel: this.hostLabel, count: this.#annotations.length, annotations: this.#annotations }),
          "utf8",
        );
        this.#sendWithEtagAndGzip(req, res, "application/json; charset=utf-8", body);
        return;
      }
      if (pathname === "/api/echo-headers") {
        const body = Buffer.from(
          JSON.stringify({
            host: req.headers.host ?? null,
            origin: req.headers.origin ?? null,
            authorization: req.headers.authorization ?? null,
            cookie: req.headers.cookie ?? null,
            query: parsedUrl.search,
          }),
          "utf8",
        );
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(body);
        return;
      }
      if (pathname === "/api/events") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        res.flushHeaders?.();
        this.#sseClients.add(res);
        const intervalMs = Number(parsedUrl.searchParams.get("intervalMs") ?? this.#sseIntervalMs);
        const maxCount = Number(parsedUrl.searchParams.get("count") ?? this.#sseMaxEvents);
        let seq = 0;
        const emit = () => {
          seq += 1;
          res.write(`data: ${JSON.stringify({ type: "tick", seq, ts: Date.now(), hostLabel: this.hostLabel })}\n\n`);
          if (maxCount > 0 && seq >= maxCount) {
            clearInterval(timer);
            this.#sseTimers.delete(timer);
            this.#sseClients.delete(res);
            res.end();
          }
        };
        emit();
        const timer = setInterval(emit, Math.max(10, intervalMs));
        this.#sseTimers.add(timer);
        req.on("close", () => {
          clearInterval(timer);
          this.#sseTimers.delete(timer);
          this.#sseClients.delete(res);
        });
        return;
      }
    }

    if (method === "POST" && pathname === "/api/annotations") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { text?: string };
          const entry = {
            id: this.#annotations.length + 1,
            text: String(parsed.text ?? ""),
            ts: new Date().toISOString(),
          };
          this.#annotations.push(entry);
          res.writeHead(201, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ ok: true, entry, count: this.#annotations.length }));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid JSON" }));
        }
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.PORT ?? 8000);
  const hostLabel = process.env.HOST_LABEL ?? "remote-linux-demo";
  const server = new ExperimentDashboardServer({ port, hostLabel });
  void server.start(port).then((bound) => {
    console.log(`Experiment dashboard listening at http://127.0.0.1:${bound}/report/ (hostLabel=${hostLabel})`);
  });
}
