import { request as httpRequest } from "node:http";
import type { DetectedProtocol } from "../shared/types.js";

export interface PortProbeResult {
  protocol: DetectedProtocol;
  httpStatus: number | null;
  pageTitle?: string;
}

interface CacheEntry {
  expiresAt: number;
  result: PortProbeResult;
}

const DEFAULT_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 256;
const PROBE_TIMEOUT_MS = 750;
const MAX_HTML_SNIFF_BYTES = 16 * 1024;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const code = Number(dec);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
    });
}

function extractTitle(html: string): string | undefined {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return undefined;
  const cleaned = decodeHtmlEntities(match[1])
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.slice(0, 120);
}

function probeSingleHost(
  host: "127.0.0.1" | "::1",
  port: number,
  path: string,
  timeoutMs: number,
): Promise<{ ok: true; result: PortProbeResult } | { ok: false; code?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let wallTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (outcome: { ok: true; result: PortProbeResult } | { ok: false; code?: string }) => {
      if (settled) return;
      settled = true;
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = null;
      }
      resolve(outcome);
    };

    const req = httpRequest(
      {
        hostname: host,
        port,
        path: path.startsWith("/") ? path : `/${path}`,
        method: "GET",
        headers: {
          Accept: "text/html,application/json;q=0.9,*/*;q=0.1",
          "User-Agent": "Paseo-Portal-Probe/1.0",
          Connection: "close",
        },
        timeout: timeoutMs,
      },
      (res) => {
        const statusCode = res.statusCode ?? null;
        const contentType = String(res.headers["content-type"] ?? "").toLowerCase();
        const isHtml = contentType.includes("text/html") || contentType.includes("application/xhtml");
        if (!isHtml) {
          res.destroy();
          finish({
            ok: true,
            result: { protocol: "http", httpStatus: statusCode },
          });
          return;
        }

        const chunks: Buffer[] = [];
        let total = 0;
        const finalizeHtml = () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const pageTitle = extractTitle(text);
          finish({
            ok: true,
            result: {
              protocol: "http",
              httpStatus: statusCode,
              ...(pageTitle ? { pageTitle } : {}),
            },
          });
        };

        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          chunks.push(chunk);
          if (total >= MAX_HTML_SNIFF_BYTES) {
            res.destroy();
            finalizeHtml();
          }
        });
        res.once("end", finalizeHtml);
        res.once("close", finalizeHtml);
        res.once("error", finalizeHtml);
      },
    );

    req.once("timeout", () => {
      req.destroy();
      finish({ ok: false, code: "ETIMEDOUT" });
    });

    req.once("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish({ ok: false, code });
    });

    wallTimer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, code: "ETIMEDOUT" });
    }, timeoutMs);
    wallTimer.unref?.();

    req.end();
  });
}

export class PortProber {
  readonly #cache = new Map<string, CacheEntry>();
  readonly #ttlMs: number;
  readonly #timeoutMs: number;

  constructor(options: { ttlMs?: number; timeoutMs?: number } = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.#timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  }

  async probe(port: number, path = "/"): Promise<PortProbeResult> {
    const cleanPath = path.startsWith("/") ? path : `/${path}`;
    const key = `${port}:${cleanPath}`;
    const now = Date.now();
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.result;
    }

    let attempt = await probeSingleHost("127.0.0.1", port, cleanPath, this.#timeoutMs);
    if (!attempt.ok && attempt.code === "ECONNREFUSED") {
      attempt = await probeSingleHost("::1", port, cleanPath, this.#timeoutMs);
    }

    let result: PortProbeResult;
    if (attempt.ok) {
      result = attempt.result;
    } else if (
      attempt.code === "HPE_INVALID_CONSTANT" ||
      attempt.code === "HPE_INVALID_METHOD" ||
      attempt.code === "ECONNRESET"
    ) {
      result = { protocol: "tcp", httpStatus: null };
    } else if (attempt.code === "ETIMEDOUT") {
      result = { protocol: "tcp", httpStatus: null };
    } else {
      result = { protocol: "unknown", httpStatus: null };
    }

    if (this.#cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.#cache.keys().next().value;
      if (oldestKey !== undefined) this.#cache.delete(oldestKey);
    }
    this.#cache.set(key, {
      expiresAt: now + this.#ttlMs,
      result,
    });
    return result;
  }

  clear(): void {
    this.#cache.clear();
  }
}
