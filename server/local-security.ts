import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeOriginPath } from "../shared/types.js";
import {
  PORTAL_SESSION_COOKIE_NAME,
  firstHeaderValue,
  parseCookieValue,
} from "./http-headers.js";

export const PORTAL_AUTH_PATH = "/__paseo_portal_auth";

export interface LocalAuthState {
  localAccessToken: string;
  cookieKey: Buffer;
  cookieValue: string;
}

export function createLocalAuthState(): LocalAuthState {
  const localAccessToken = `ptok_${randomBytes(24).toString("base64url")}`;
  const cookieKey = randomBytes(32);
  const sig = createHmac("sha256", cookieKey)
    .update(localAccessToken, "utf8")
    .digest("base64url");
  return {
    localAccessToken,
    cookieKey,
    cookieValue: `psid_${sig}`,
  };
}

export function constantTimeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.byteLength !== bufB.byteLength) return false;
  return timingSafeEqual(bufA, bufB);
}

export function buildLocalLaunchUrl(
  localPort: number,
  targetPath: string,
  auth: LocalAuthState,
  requireLocalAuth: boolean,
): { displayUrl: string; launchUrl: string } {
  const cleanPath = normalizeOriginPath(targetPath);
  const displayUrl = `http://127.0.0.1:${localPort}${cleanPath}`;
  if (!requireLocalAuth) {
    return { displayUrl, launchUrl: displayUrl };
  }
  const params = new URLSearchParams({
    token: auth.localAccessToken,
    next: cleanPath,
  });
  return {
    displayUrl,
    launchUrl: `http://127.0.0.1:${localPort}${PORTAL_AUTH_PATH}?${params.toString()}`,
  };
}

export type LocalIngressDecision =
  | { kind: "allow"; clientHostHeader: string }
  | { kind: "auth-handled" }
  | { kind: "reject"; statusCode: number; message: string };

export function validateLocalIngressRequest(
  req: IncomingMessage,
  res: ServerResponse | null,
  options: {
    localPort: number;
    auth: LocalAuthState;
    requireLocalAuth: boolean;
    isWebSocket?: boolean;
  },
): LocalIngressDecision {
  const hostHeader = firstHeaderValue(req.headers, "host");
  const allowedHosts = new Set([
    `127.0.0.1:${options.localPort}`,
    `localhost:${options.localPort}`,
  ]);
  if (!hostHeader || !allowedHosts.has(hostHeader.toLowerCase())) {
    return {
      kind: "reject",
      statusCode: 403,
      message: "Rejected invalid Host header (DNS rebinding protection).",
    };
  }

  const originHeader = firstHeaderValue(req.headers, "origin");
  if (originHeader !== undefined) {
    const allowedOrigins = new Set([
      `http://127.0.0.1:${options.localPort}`,
      `http://localhost:${options.localPort}`,
    ]);
    if (!allowedOrigins.has(originHeader.toLowerCase())) {
      return {
        kind: "reject",
        statusCode: 403,
        message: "Rejected cross-origin request.",
      };
    }
  }

  const secFetchSite = firstHeaderValue(req.headers, "sec-fetch-site")?.toLowerCase();
  const secFetchMode = firstHeaderValue(req.headers, "sec-fetch-mode")?.toLowerCase();
  if (secFetchSite === "cross-site") {
    return {
      kind: "reject",
      statusCode: 403,
      message: "Rejected cross-site request.",
    };
  }
  if (secFetchSite === "same-site" && secFetchMode !== "navigate") {
    return {
      kind: "reject",
      statusCode: 403,
      message: "Rejected cross-port same-site request.",
    };
  }

  const rawUrl = req.url ?? "/";
  if (!options.isWebSocket && res && rawUrl.startsWith(`${PORTAL_AUTH_PATH}?`)) {
    const parsed = new URL(rawUrl, `http://${hostHeader}`);
    const suppliedToken = parsed.searchParams.get("token") ?? "";
    if (!constantTimeEqualString(suppliedToken, options.auth.localAccessToken)) {
      return {
        kind: "reject",
        statusCode: 403,
        message: "Invalid or expired Portal session bootstrap token.",
      };
    }
    const nextPath = normalizeOriginPath(parsed.searchParams.get("next"));
    res.writeHead(302, {
      Location: nextPath,
      "Set-Cookie": `${PORTAL_SESSION_COOKIE_NAME}=${options.auth.cookieValue}; HttpOnly; SameSite=Lax; Path=/`,
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    });
    res.end();
    return { kind: "auth-handled" };
  }

  if (options.requireLocalAuth) {
    const tokenHeader = firstHeaderValue(req.headers, "x-paseo-portal-token");
    const cookieHeader = firstHeaderValue(req.headers, "cookie");
    const sidCookie = parseCookieValue(cookieHeader, PORTAL_SESSION_COOKIE_NAME);

    const tokenValid =
      tokenHeader !== undefined &&
      constantTimeEqualString(tokenHeader, options.auth.localAccessToken);
    const cookieValid =
      sidCookie !== null &&
      constantTimeEqualString(sidCookie, options.auth.cookieValue);

    if (!tokenValid && !cookieValid) {
      return {
        kind: "reject",
        statusCode: 403,
        message:
          "Portal local session required. Click Open in the Paseo Portal sidebar to authenticate this browser tab.",
      };
    }
  }

  return { kind: "allow", clientHostHeader: hostHeader };
}
