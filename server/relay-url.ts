import { URL as NodeURL } from "node:url";

export interface PortalRelayUrlOptions {
  endpoint: string;
  useTls: boolean;
  routeId: string;
  role: "client" | "server";
  connectionId?: string;
}

export function buildPortalRelayWsUrl(options: PortalRelayUrlOptions): string {
  const raw = options.endpoint.trim();
  const base = raw.includes("://")
    ? raw
    : `${options.useTls ? "https" : "http"}://${raw}`;
  const url = new NodeURL(base);
  const wsScheme =
    url.protocol === "https:" || url.protocol === "wss:"
      ? "wss:"
      : url.protocol === "http:" || url.protocol === "ws:"
        ? "ws:"
        : options.useTls
          ? "wss:"
          : "ws:";
  url.protocol = options.useTls ? "wss:" : wsScheme;
  url.pathname = "/ws";
  url.search = "";
  url.hash = "";
  url.searchParams.set("serverId", options.routeId);
  url.searchParams.set("role", options.role);
  url.searchParams.set("v", "2");
  if (options.connectionId) {
    url.searchParams.set("connectionId", options.connectionId);
  }
  return url.toString();
}

export function normalizeRelayEndpoint(endpoint: string, useTls: boolean): string {
  const raw = endpoint.trim();
  const base = raw.includes("://") ? raw : `${useTls ? "https" : "http"}://${raw}`;
  const url = new NodeURL(base);
  if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol) || !url.hostname) {
    throw new Error("Invalid relay endpoint URL");
  }
  if (url.username || url.password) {
    throw new Error("Relay endpoint must not embed credentials");
  }
  return url.port ? `${url.hostname}:${url.port}` : url.hostname;
}
