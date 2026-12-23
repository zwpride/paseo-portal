import {
  request as httpRequest,
  Agent as HttpAgent,
} from "node:http";
import {
  request as httpsRequest,
  Agent as HttpsAgent,
  type RequestOptions,
} from "node:https";
import type { Duplex } from "node:stream";
import { connect as tlsConnect } from "node:tls";

import {
  isPrivateIpv4,
  isTailscaleIpv4,
  isTailscaleIpv6,
} from "./net-discovery.js";

function shouldBypassProxy(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "127.0.0.1" ||
    lower === "localhost" ||
    lower === "::1" ||
    isTailscaleIpv4(lower) ||
    isTailscaleIpv6(lower) ||
    isPrivateIpv4(lower) ||
    lower.startsWith("fc") ||
    lower.startsWith("fd")
  ) {
    return true;
  }
  const noProxyRaw = process.env.NO_PROXY || process.env.no_proxy || "";
  if (!noProxyRaw) return false;
  for (const part of noProxyRaw.split(",")) {
    const entry = part.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    const hostEntry = entry.split(":")[0];
    if (lower === hostEntry) return true;
    if (hostEntry.startsWith(".") && lower.endsWith(hostEntry)) return true;
    if (lower.endsWith(`.${hostEntry}`)) return true;
  }
  return false;
}

function getProxyUrlForScheme(isTls: boolean): URL | null {
  const raw = isTls
    ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy;
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed;
  } catch {
    return null;
  }
}

class HttpConnectProxyAgent extends HttpsAgent {
  readonly #proxyUrl: URL;
  readonly #targetHost: string;
  readonly #targetPort: number;
  readonly #targetTls: boolean;

  constructor(proxyUrl: URL, targetHost: string, targetPort: number, targetTls: boolean) {
    super({ keepAlive: false });
    this.#proxyUrl = proxyUrl;
    this.#targetHost = targetHost;
    this.#targetPort = targetPort;
    this.#targetTls = targetTls;
  }

  override createConnection(
    _options: RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined {
    const done = callback ?? (() => {});
    const proxyIsTls = this.#proxyUrl.protocol === "https:";
    const proxyPort = Number(this.#proxyUrl.port) || (proxyIsTls ? 443 : 80);
    const headers: Record<string, string> = {
      Host: `${this.#targetHost}:${this.#targetPort}`,
    };
    if (this.#proxyUrl.username || this.#proxyUrl.password) {
      const creds = `${decodeURIComponent(this.#proxyUrl.username)}:${decodeURIComponent(this.#proxyUrl.password)}`;
      headers["Proxy-Authorization"] = `Basic ${Buffer.from(creds, "utf8").toString("base64")}`;
    }

    const doRequest = proxyIsTls ? httpsRequest : httpRequest;
    const req = doRequest({
      host: this.#proxyUrl.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${this.#targetHost}:${this.#targetPort}`,
      headers,
      timeout: 10_000,
    });

    req.once("connect", (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        done(new Error(`Proxy CONNECT rejected with status ${res.statusCode ?? 0}`), socket);
        return;
      }
      if (!this.#targetTls) {
        done(null, socket);
        return;
      }
      const tlsSocket = tlsConnect({
        socket,
        servername: this.#targetHost,
      });
      tlsSocket.once("secureConnect", () => done(null, tlsSocket));
      tlsSocket.once("error", (err) => done(err, tlsSocket));
    });

    req.once("timeout", () => {
      req.destroy(new Error("Proxy CONNECT timed out"));
    });
    req.once("error", (err) => done(err, undefined as unknown as Duplex));
    req.end();

    return undefined;
  }
}

export function createDirectWsAgent(): undefined {
  return undefined;
}

export function createRelayAgent(wsUrlString: string): HttpAgent | HttpsAgent | undefined {
  let target: URL;
  try {
    target = new URL(wsUrlString);
  } catch {
    return undefined;
  }
  const isTls = target.protocol === "wss:" || target.protocol === "https:";
  if (shouldBypassProxy(target.hostname)) return undefined;
  const proxyUrl = getProxyUrlForScheme(isTls);
  if (!proxyUrl) return undefined;
  const targetPort = Number(target.port) || (isTls ? 443 : 80);
  return new HttpConnectProxyAgent(proxyUrl, target.hostname, targetPort, isTls);
}
