import { existsSync, readFileSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { join } from "node:path";

export function readPaseoServerId(): string | null {
  const candidates = [
    process.env.PASEO_HOME ? join(process.env.PASEO_HOME, "server-id") : null,
    join(homedir(), ".paseo", "server-id"),
  ].filter((p): p is string => Boolean(p));

  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue;
      const value = readFileSync(filePath, "utf8").trim();
      if (value.length > 0 && value.length <= 128 && /^[A-Za-z0-9._-]+$/.test(value)) {
        return value;
      }
    } catch {
      // Ignore unreadable files.
    }
  }
  return null;
}

export function isTailscaleIpv4(addr: string): boolean {
  const parts = addr.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  // CGNAT 100.64.0.0/10 used by Tailscale.
  return parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

export function isTailscaleInterfaceName(ifName: string, netmask?: string | null): boolean {
  if (/^(?:tailscale\d*|ts\d+|tun-tailscale)$/i.test(ifName)) {
    return true;
  }
  return /^utun\d+$/i.test(ifName) && netmask === "255.255.255.255";
}

export interface NetworkInterfaceEntry {
  address: string;
  netmask?: string | null;
  family: string | number;
  internal?: boolean;
}

export function detectTailscaleIp(
  ifaces: Record<string, ReadonlyArray<NetworkInterfaceEntry> | undefined> = networkInterfaces(),
): string | null {
  for (const [ifName, entries] of Object.entries(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family !== "IPv4" && entry.family !== 4) continue;
      if (!isTailscaleInterfaceName(ifName, entry.netmask)) continue;
      if (isTailscaleIpv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

export function isTailscaleIpv6(addr: string): boolean {
  const lower = addr.toLowerCase();
  return lower.startsWith("fd7a:115c:a1e0:");
}

export function isPrivateIpv4(addr: string): boolean {
  const parts = addr.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  if (parts[0] === 10) return true;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

export function isLinkLocalOrLoopback(addr: string, family: string): boolean {
  const lower = addr.toLowerCase();
  if (family === "IPv4") {
    return lower.startsWith("127.") || lower.startsWith("169.254.") || lower === "0.0.0.0";
  }
  return lower === "::1" || lower === "::" || lower.startsWith("fe80:");
}

function isVirtualBridgeInterface(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower === "docker0" ||
    lower.startsWith("br-") ||
    lower.startsWith("veth") ||
    lower.startsWith("virbr") ||
    lower.startsWith("cni") ||
    lower.startsWith("flannel")
  );
}

/**
 * Discovers candidate direct TCP endpoints for this host, ordered by preference:
 * 1. Tailscale IPv4 / IPv6
 * 2. Private LAN IPv4
 * 3. Public / other routable IPv4
 * 4. Other routable IPv6
 */
export function discoverDirectEndpoints(directPort: number): string[] {
  if (!Number.isInteger(directPort) || directPort < 1 || directPort > 65535) {
    return [];
  }
  const ranked: Array<{ rank: number; endpoint: string }> = [];
  const seen = new Set<string>();
  const ifaces = networkInterfaces();

  for (const [name, entries] of Object.entries(ifaces)) {
    if (!entries || isVirtualBridgeInterface(name)) continue;
    for (const info of entries) {
      if (info.internal) continue;
      const family = info.family === "IPv4" ? "IPv4" : "IPv6";
      const addr = info.address.split("%")[0];
      if (!addr || isLinkLocalOrLoopback(addr, family)) continue;

      let rank = 5;
      if (family === "IPv4" && isTailscaleIpv4(addr)) rank = 1;
      else if (family === "IPv6" && isTailscaleIpv6(addr)) rank = 2;
      else if (family === "IPv4" && isPrivateIpv4(addr)) rank = 3;
      else if (family === "IPv4") rank = 4;
      else rank = 5;

      const endpoint = family === "IPv6" ? `[${addr}]:${directPort}` : `${addr}:${directPort}`;
      if (!seen.has(endpoint)) {
        seen.add(endpoint);
        ranked.push({ rank, endpoint });
      }
    }
  }

  ranked.sort((a, b) => a.rank - b.rank || a.endpoint.localeCompare(b.endpoint));
  return ranked.map((r) => r.endpoint).slice(0, 16);
}
