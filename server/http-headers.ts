import type { HeaderTuple } from "./protocol.js";

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const INTERNAL_REQUEST_HEADERS = new Set([
  "x-paseo-portal-token",
]);

const WS_HANDSHAKE_HEADERS = new Set([
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-accept",
  "sec-websocket-protocol",
]);

export const PORTAL_SESSION_COOKIE_NAME = "__paseo_portal_sid";

export function rawHeadersToTuples(rawHeaders: readonly string[]): HeaderTuple[] {
  const out: HeaderTuple[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    out.push([rawHeaders[i], rawHeaders[i + 1]]);
  }
  return out;
}

export function tuplesToHeaderObject(
  headers: readonly HeaderTuple[],
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    const existing = result[key];
    if (existing === undefined) {
      result[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      result[key] = [existing, value];
    }
  }
  return result;
}

function collectConnectionTokens(headers: readonly HeaderTuple[]): Set<string> {
  const tokens = new Set<string>();
  for (const [name, value] of headers) {
    if (name.toLowerCase() === "connection") {
      for (const token of value.split(",")) {
        const clean = token.trim().toLowerCase();
        if (clean) tokens.add(clean);
      }
    }
  }
  return tokens;
}

export function stripCookieByName(cookieHeader: string, targetName: string): string | null {
  const kept: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const name = eqIdx >= 0 ? trimmed.slice(0, eqIdx).trim() : trimmed;
    if (name !== targetName) {
      kept.push(trimmed);
    }
  }
  return kept.length > 0 ? kept.join("; ") : null;
}

export function parseCookieValue(
  cookieHeader: string | undefined,
  targetName: string,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx < 0) continue;
    const name = trimmed.slice(0, eqIdx).trim();
    if (name === targetName) {
      return trimmed.slice(eqIdx + 1).trim();
    }
  }
  return null;
}

export function sanitizeRequestHeadersForTunnel(
  rawHeaders: readonly string[],
  options: { isWebSocket?: boolean } = {},
): HeaderTuple[] {
  const tuples = rawHeadersToTuples(rawHeaders);
  const dynamicHop = collectConnectionTokens(tuples);
  const out: HeaderTuple[] = [];
  for (const [name, value] of tuples) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHop.has(lower)) continue;
    if (INTERNAL_REQUEST_HEADERS.has(lower)) continue;
    if (options.isWebSocket && WS_HANDSHAKE_HEADERS.has(lower)) continue;
    if (lower === "cookie") {
      const cleaned = stripCookieByName(value, PORTAL_SESSION_COOKIE_NAME);
      if (cleaned) out.push(["cookie", cleaned]);
      continue;
    }
    out.push([name, value]);
  }
  return out;
}

export function rewriteRequestHeadersForUpstream(
  headers: readonly HeaderTuple[],
  targetHost: "127.0.0.1" | "::1",
  remotePort: number,
  options: { isWebSocket?: boolean } = {},
): HeaderTuple[] {
  const hostLiteral = targetHost === "::1" ? `[::1]:${remotePort}` : `127.0.0.1:${remotePort}`;
  const out: HeaderTuple[] = [];
  let hasHost = false;
  for (const [name, value] of headers) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) continue;
    if (options.isWebSocket && WS_HANDSHAKE_HEADERS.has(lower)) continue;
    if (lower === "host") {
      out.push(["Host", hostLiteral]);
      hasHost = true;
      continue;
    }
    if (lower === "origin") {
      // Only rewrite validated loopback origins so upstream CSRF checks (Jupyter, Streamlit, Vite) pass.
      const rewritten = rewriteLoopbackOrigin(value, hostLiteral);
      out.push(["Origin", rewritten]);
      continue;
    }
    if (lower === "referer") {
      out.push(["Referer", rewriteLoopbackUrlPrefix(value, hostLiteral)]);
      continue;
    }
    out.push([name, value]);
  }
  if (!hasHost) {
    out.push(["Host", hostLiteral]);
  }
  return out;
}

export function rewriteLoopbackOrigin(origin: string, targetHostPort: string): string {
  try {
    const u = new URL(origin);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]") {
      return `http://${targetHostPort}`;
    }
  } catch {
    // Keep original if unparseable.
  }
  return origin;
}

export function rewriteLoopbackUrlPrefix(rawUrl: string, targetHostPort: string): string {
  try {
    const u = new URL(rawUrl);
    if (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]") {
      return `http://${targetHostPort}${u.pathname}${u.search}${u.hash}`;
    }
  } catch {
    // Leave relative URLs or malformed values unchanged.
  }
  return rawUrl;
}

export function sanitizeResponseHeadersForTunnel(rawHeaders: readonly string[]): HeaderTuple[] {
  const tuples = rawHeadersToTuples(rawHeaders);
  const dynamicHop = collectConnectionTokens(tuples);
  const out: HeaderTuple[] = [];
  for (const [name, value] of tuples) {
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHop.has(lower)) continue;
    out.push([name, value]);
  }
  return out;
}

export function rewriteResponseHeadersForClient(
  headers: readonly HeaderTuple[],
  clientHostHeader: string,
  remotePort: number,
  targetHost: "127.0.0.1" | "::1" = "127.0.0.1",
): HeaderTuple[] {
  const remoteHosts = new Set([
    `127.0.0.1:${remotePort}`,
    `localhost:${remotePort}`,
    `[::1]:${remotePort}`,
    ...(targetHost === "::1" ? [`[::1]:${remotePort}`] : []),
  ]);
  return headers.map(([name, value]) => {
    if (name.toLowerCase() === "location") {
      try {
        const u = new URL(value);
        if ((u.protocol === "http:" || u.protocol === "https:") && remoteHosts.has(u.host)) {
          return [name, `http://${clientHostHeader}${u.pathname}${u.search}${u.hash}`];
        }
      } catch {
        // Relative Location headers stay unchanged!
      }
    }
    return [name, value];
  });
}

export function tuplesToRawHeaders(headers: readonly HeaderTuple[]): string[] {
  const raw: string[] = [];
  for (const [name, value] of headers) {
    raw.push(name, value);
  }
  return raw;
}

export function firstHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) return value[0];
  return value;
}

export function parseWsProtocols(headerValue: string | undefined): string[] {
  if (!headerValue) return [];
  return headerValue
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.length > 0 && !/[\s\r\n]/.test(p));
}
