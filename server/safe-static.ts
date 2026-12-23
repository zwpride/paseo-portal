import {
  createReadStream,
  existsSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { homedir } from "node:os";
import { extname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { PortalCodedError } from "../shared/errors.js";

const FORBIDDEN_EXACT_ROOTS = new Set([
  "/",
  "/etc",
  "/usr",
  "/var",
  "/proc",
  "/sys",
  "/dev",
  "/boot",
  "/root",
  "/bin",
  "/sbin",
  "/lib",
  "/lib64",
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".pdf": "application/pdf",
};

export function validateStaticRoot(rawRoot: string): string {
  if (!rawRoot || rawRoot.includes("\0") || !isAbsolute(rawRoot)) {
    throw new PortalCodedError(
      "INVALID_STATIC_ROOT",
      "Static preview root must be an absolute directory path.",
      false,
    );
  }
  const normalized = resolve(rawRoot);
  if (!existsSync(normalized)) {
    throw new PortalCodedError(
      "INVALID_STATIC_ROOT",
      "Static preview directory does not exist.",
      false,
    );
  }
  const realRoot = realpathSync(normalized);
  const st = statSync(realRoot);
  if (!st.isDirectory()) {
    throw new PortalCodedError(
      "INVALID_STATIC_ROOT",
      "Static preview path is not a directory.",
      false,
    );
  }
  const homeReal = existsSync(homedir()) ? realpathSync(homedir()) : homedir();
  const forbiddenPrefixes = [
    join(homeReal, ".ssh"),
    join(homeReal, ".paseo"),
    join(homeReal, ".aws"),
    join(homeReal, ".gnupg"),
    "/etc",
    "/proc",
    "/sys",
    "/dev",
  ];

  if (FORBIDDEN_EXACT_ROOTS.has(realRoot) || realRoot === homeReal) {
    throw new PortalCodedError(
      "INVALID_STATIC_ROOT",
      "Refusing to expose system or home root directory for static preview.",
      false,
    );
  }
  for (const prefix of forbiddenPrefixes) {
    if (realRoot === prefix || realRoot.startsWith(`${prefix}${sep}`)) {
      throw new PortalCodedError(
        "INVALID_STATIC_ROOT",
        "Refusing to expose sensitive system or credential directory.",
        false,
      );
    }
  }

  const entries = readdirSync(realRoot);
  const hasHtml = entries.some((entry) => {
    const ext = extname(entry).toLowerCase();
    return ext === ".html" || ext === ".htm";
  });
  if (!hasHtml) {
    throw new PortalCodedError(
      "INVALID_STATIC_ROOT",
      "Static preview directory must contain at least one .html file at its root.",
      false,
    );
  }
  return realRoot;
}

export class SafeStaticServer {
  readonly rootDir: string;
  #server: Server;
  #port = 0;

  constructor(rawRoot: string) {
    this.rootDir = validateStaticRoot(rawRoot);
    this.#server = createServer((req, res) => {
      this.#handleRequest(req, res);
    });
  }

  get port(): number {
    return this.#port;
  }

  async start(): Promise<number> {
    this.#server.listen(0, "127.0.0.1");
    await once(this.#server, "listening");
    const addr = this.#server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Failed to determine static preview port");
    }
    this.#port = addr.port;
    return this.#port;
  }

  async stop(): Promise<void> {
    if (!this.#server.listening) return;
    await new Promise<void>((resolveStop) => {
      this.#server.close(() => resolveStop());
      this.#server.closeAllConnections?.();
    });
  }

  #handleRequest(req: IncomingMessage, res: ServerResponse): void {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
      res.end("Method Not Allowed");
      return;
    }

    const rawPath = (req.url ?? "/").split("?")[0] ?? "/";
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Bad Request");
      return;
    }
    if (decoded.includes("\0") || decoded.includes("\\")) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const segments = decoded.split("/").filter((s) => s.length > 0);
    if (segments.some((s) => s === ".." || s === "." || s.startsWith("."))) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const rel = normalize(segments.join(sep));
    const candidate = rel === "." || rel === "" ? join(this.rootDir, "index.html") : join(this.rootDir, rel);
    if (!existsSync(candidate)) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    let realCandidate: string;
    try {
      realCandidate = realpathSync(candidate);
    } catch {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const relFromRoot = relative(this.rootDir, realCandidate);
    if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    if (relFromRoot.split(sep).some((seg) => seg.startsWith("."))) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const st = statSync(realCandidate);
    const filePath = st.isDirectory() ? join(realCandidate, "index.html") : realCandidate;
    if (!existsSync(filePath)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Directory listing is disabled");
      return;
    }
    const realFile = realpathSync(filePath);
    const relFile = relative(this.rootDir, realFile);
    if (relFile.startsWith("..") || isAbsolute(relFile)) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }
    const fileStat = statSync(realFile);
    if (!fileStat.isFile()) {
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Forbidden");
      return;
    }

    const etag = `W/"${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`;
    const ifNoneMatch = req.headers["if-none-match"];
    if (ifNoneMatch === etag) {
      res.writeHead(304, { ETag: etag, "Cache-Control": "no-cache" });
      res.end();
      return;
    }

    const contentType = MIME_TYPES[extname(realFile).toLowerCase()] ?? "application/octet-stream";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": String(fileStat.size),
      ETag: etag,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
    if (method === "HEAD") {
      res.end();
      return;
    }
    createReadStream(realFile).pipe(res);
  }
}
