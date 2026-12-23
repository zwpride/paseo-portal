import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import { platform } from "node:os";
import { basename } from "node:path";
import { promisify } from "node:util";
import type {
  AgentPreviewCandidate,
  DetectedPortService,
  PortAttributeRule,
} from "../shared/types.js";
import { normalizeOriginPath } from "../shared/types.js";
import { PortProber } from "./port-probe.js";

const execFileAsync = promisify(execFile);

const ALWAYS_IGNORED_PORTS = new Set([
  21, 22, 25, 53, 111, 139, 445, 631, 2049, 3306, 5432, 6379, 6767, 27017,
]);
const MACOS_SYSTEM_PORTS = new Set([5000, 7000]);

const IGNORED_PROCESS_PATTERNS = [
  /^sshd$/i,
  /^systemd-resolve/i,
  /^avahi-daemon/i,
  /^dnsmasq/i,
  /^cupsd/i,
  /^rpcbind/i,
  /^controlcenter/i,
  /^agy$/i,
  /^containerd/i,
  /^dockerd/i,
  /^kubelet/i,
  /^master$/i,
];

const IGNORED_CMDLINE_PATTERNS = [
  /plugin-process\.js/i,
  /terminal-worker\.mjs/i,
  /\bpaseo\s+daemon\b/i,
  /\bpaseo-portal\/server\/(local-controller|remote-node|client-node)/i,
  /antigravity-cli/i,
  /\.vscode-server\//i,
  /\.cursor-server\//i,
];

export type BindScope = "loopback" | "network";

interface RawListener {
  port: number;
  pid: number | null;
  processName: string;
  commandLine: string;
  cwd: string;
  bindScope: BindScope;
}

const LOOPBACK_BIND_HOSTS = new Set([
  "127.0.0.1",
  "127.0.0.53",
  "::1",
  "[::1]",
  "localhost",
]);

function normalizeBindHost(rawHost: string): string {
  return rawHost.trim().toLowerCase().replace(/%[^\]\s]+/g, "");
}

export function classifyBindScope(host: string): BindScope {
  const normalized = normalizeBindHost(host);
  return LOOPBACK_BIND_HOSTS.has(normalized) ? "loopback" : "network";
}

function isLoopbackOrWildcardHost(host: string): boolean {
  const normalized = normalizeBindHost(host);
  if (
    normalized === "0.0.0.0" ||
    normalized === "*" ||
    normalized === "::" ||
    normalized === "[::]" ||
    normalized === "::1" ||
    normalized === "[::1]" ||
    normalized === "localhost"
  ) {
    return true;
  }
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(normalized)) {
    return true;
  }
  if (/^(?:\[::ffff:|::ffff:)(?:0\.0\.0\.0|127\.\d{1,3}\.\d{1,3}\.\d{1,3})\]?$/i.test(normalized)) {
    return true;
  }
  return false;
}

function decodeProcHexIp(hexIp: string, isV6: boolean): string | null {
  const upper = hexIp.toUpperCase();
  if (!isV6) {
    if (!/^[0-9A-F]{8}$/.test(upper)) return null;
    // /proc/net/tcp stores IPv4 in little-endian hex.
    return [
      upper.slice(6, 8),
      upper.slice(4, 6),
      upper.slice(2, 4),
      upper.slice(0, 2),
    ]
      .map((byte) => parseInt(byte, 16))
      .join(".");
  }
  if (!/^[0-9A-F]{32}$/.test(upper)) return null;
  if (upper === "00000000000000000000000000000000") return "::";
  if (upper === "00000000000000000000000001000000") return "::1"; // LE 32-bit words
  // IPv4-mapped ::ffff:a.b.c.d
  if (upper.startsWith("0000000000000000FFFF0000")) {
    return decodeProcHexIp(upper.slice(24), false);
  }
  return upper;
}

export interface ParsedProcPort {
  inodes: Set<string>;
  bindScope: BindScope;
  included: boolean;
}

export function parseProcNetFile(
  content: string,
  isV6: boolean,
): Map<number, ParsedProcPort> {
  // Returns port -> socket inodes (for loopback/wildcard listeners) + merged bindScope across all listeners.
  const result = new Map<number, ParsedProcPort>();
  const lines = content.split("\n");
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const cols = line.split(/\s+/);
    if (cols.length < 10) continue;
    const localAddr = cols[1];
    const state = cols[3];
    const inode = cols[9];
    if (state !== "0A" || !inode || inode === "0") continue;
    const colonIdx = localAddr.lastIndexOf(":");
    if (colonIdx <= 0) continue;
    const ipHex = localAddr.slice(0, colonIdx);
    const portHex = localAddr.slice(colonIdx + 1);
    const port = parseInt(portHex, 16);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const host = decodeProcHexIp(ipHex, isV6);
    if (!host) continue;
    const scope = classifyBindScope(host);
    const included = isLoopbackOrWildcardHost(host);
    let entry = result.get(port);
    if (!entry) {
      entry = { inodes: new Set(), bindScope: scope, included };
      result.set(port, entry);
    } else {
      if (scope === "network") entry.bindScope = "network";
      if (included) entry.included = true;
    }
    if (included) {
      entry.inodes.add(inode);
    }
  }
  return result;
}

export function mergeProcNetPorts(
  tcp4Content: string,
  tcp6Content: string,
): Map<number, ParsedProcPort> {
  const merged = new Map<number, ParsedProcPort>();
  for (const parsed of [parseProcNetFile(tcp4Content, false), parseProcNetFile(tcp6Content, true)]) {
    for (const [port, entry] of parsed) {
      let current = merged.get(port);
      if (!current) {
        current = { inodes: new Set(), bindScope: entry.bindScope, included: entry.included };
        merged.set(port, current);
      } else {
        if (entry.bindScope === "network") current.bindScope = "network";
        if (entry.included) current.included = true;
      }
      if (entry.included) {
        for (const inode of entry.inodes) current.inodes.add(inode);
      }
    }
  }
  for (const [port, entry] of merged) {
    if (!entry.included) merged.delete(port);
  }
  return merged;
}

export function normalizeProcessName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "service";
  const normalized = trimmed.replace(/^(.+)-(?:MainThread|WorkerThread|IOThread)$/i, "$1");
  return normalized.trim() || trimmed;
}

async function readProcessInfo(pid: number): Promise<{
  processName: string;
  commandLine: string;
  cwd: string;
}> {
  let processName = `pid-${pid}`;
  let commandLine = "";
  let cwd = "";
  try {
    const rawComm = (await readFile(`/proc/${pid}/comm`, "utf8")).trim();
    processName = rawComm ? normalizeProcessName(rawComm) : processName;
  } catch {
    // Ignore permission errors.
  }
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`, "utf8");
    commandLine = raw.replace(/\0+/g, " ").trim().slice(0, 380);
  } catch {
    // Ignore permission errors.
  }
  try {
    cwd = (await readlink(`/proc/${pid}/cwd`)).slice(0, 500);
  } catch {
    // Ignore permission errors.
  }
  return { processName, commandLine, cwd };
}

async function scanLinuxProc(): Promise<RawListener[]> {
  const [tcp4, tcp6] = await Promise.all([
    readFile("/proc/net/tcp", "utf8").catch(() => ""),
    readFile("/proc/net/tcp6", "utf8").catch(() => ""),
  ]);
  if (!tcp4 && !tcp6) {
    return await scanLinuxSs();
  }

  const portStates = mergeProcNetPorts(tcp4, tcp6);
  if (portStates.size === 0) return [];

  const targetInodes = new Set<string>();
  for (const state of portStates.values()) {
    for (const inode of state.inodes) targetInodes.add(inode);
  }

  const inodeToPid = new Map<string, number>();
  try {
    const procEntries = await readdir("/proc");
    await Promise.all(
      procEntries
        .filter((entry) => /^\d+$/.test(entry))
        .map(async (pidStr) => {
          if (inodeToPid.size >= targetInodes.size) return;
          const pid = Number(pidStr);
          let fds: string[];
          try {
            fds = await readdir(`/proc/${pid}/fd`);
          } catch {
            return;
          }
          for (const fd of fds) {
            try {
              const target = await readlink(`/proc/${pid}/fd/${fd}`);
              if (target.startsWith("socket:[") && target.endsWith("]")) {
                const inode = target.slice(8, -1);
                if (targetInodes.has(inode) && !inodeToPid.has(inode)) {
                  inodeToPid.set(inode, pid);
                }
              }
            } catch {
              // fd closed or unreadable.
            }
          }
        }),
    );
  } catch {
    // Ignore unreadable /proc.
  }

  const pidInfoCache = new Map<number, { processName: string; commandLine: string; cwd: string }>();
  const results: RawListener[] = [];

  for (const [port, state] of portStates) {
    let matchedPid: number | null = null;
    for (const inode of state.inodes) {
      const pid = inodeToPid.get(inode);
      if (pid !== undefined) {
        matchedPid = pid;
        break;
      }
    }
    let info = { processName: "service", commandLine: "", cwd: "" };
    if (matchedPid !== null) {
      const cached = pidInfoCache.get(matchedPid);
      if (cached) {
        info = cached;
      } else {
        info = await readProcessInfo(matchedPid);
        pidInfoCache.set(matchedPid, info);
      }
    }
    results.push({
      port,
      pid: matchedPid,
      processName: info.processName,
      commandLine: info.commandLine,
      cwd: info.cwd,
      bindScope: state.bindScope,
    });
  }
  return results;
}

export function parseSsOutput(stdout: string): RawListener[] {
  const byPort = new Map<number, { bindScope: BindScope; listener: RawListener | null }>();
  for (const line of stdout.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    if (cols.length < 4) continue;
    const local = cols[3];
    const colonIdx = local.lastIndexOf(":");
    if (colonIdx <= 0) continue;
    const host = local.slice(0, colonIdx);
    const port = Number(local.slice(colonIdx + 1));
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const scope = classifyBindScope(host);
    const included = isLoopbackOrWildcardHost(host);
    let record = byPort.get(port);
    if (!record) {
      record = { bindScope: scope, listener: null };
      byPort.set(port, record);
    } else if (scope === "network") {
      record.bindScope = "network";
    }
    if (included && !record.listener) {
      const procMatch = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
      const pid = procMatch ? Number(procMatch[2]) : null;
      const processName = procMatch ? procMatch[1] : "service";
      record.listener = {
        port,
        pid,
        processName,
        commandLine: "",
        cwd: "",
        bindScope: record.bindScope,
      };
    }
  }
  const results: RawListener[] = [];
  for (const record of byPort.values()) {
    if (!record.listener) continue;
    record.listener.bindScope = record.bindScope;
    results.push(record.listener);
  }
  return results;
}

async function scanLinuxSs(): Promise<RawListener[]> {
  try {
    const { stdout } = await execFileAsync("ss", ["-tlnp"], { timeout: 1500 });
    const parsed = parseSsOutput(stdout);
    for (const item of parsed) {
      if (item.pid) {
        const info = await readProcessInfo(item.pid);
        item.commandLine = info.commandLine;
        item.cwd = info.cwd;
      }
    }
    return parsed;
  } catch {
    return [];
  }
}

export function parseLsofOutput(stdout: string): RawListener[] {
  const byPort = new Map<number, { bindScope: BindScope; listener: RawListener | null }>();
  let curPid: number | null = null;
  let curCmd = "service";
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const tag = line[0];
    const val = line.slice(1);
    if (tag === "p") {
      curPid = Number(val) || null;
      curCmd = "service";
    } else if (tag === "c") {
      curCmd = val || "service";
    } else if (tag === "n") {
      const colonIdx = val.lastIndexOf(":");
      if (colonIdx <= 0) continue;
      const host = val.slice(0, colonIdx);
      const port = Number(val.slice(colonIdx + 1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const scope = classifyBindScope(host);
      const included = isLoopbackOrWildcardHost(host);
      let record = byPort.get(port);
      if (!record) {
        record = { bindScope: scope, listener: null };
        byPort.set(port, record);
      } else if (scope === "network") {
        record.bindScope = "network";
      }
      if (included && !record.listener) {
        record.listener = {
          port,
          pid: curPid,
          processName: curCmd,
          commandLine: "",
          cwd: "",
          bindScope: record.bindScope,
        };
      }
    }
  }
  const results: RawListener[] = [];
  for (const record of byPort.values()) {
    if (!record.listener) continue;
    record.listener.bindScope = record.bindScope;
    results.push(record.listener);
  }
  return results;
}

async function scanDarwinLsof(): Promise<RawListener[]> {
  try {
    const { stdout } = await execFileAsync(
      "lsof",
      ["-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"],
      { timeout: 1500 },
    );
    return parseLsofOutput(stdout);
  } catch {
    return [];
  }
}

export function classifyService(
  raw: Omit<RawListener, "bindScope"> & { bindScope?: BindScope },
): {
  label: string;
  defaultPath: string;
  framework?: string;
} {
  const processName = normalizeProcessName(raw.processName || "service");
  const procAndCmd = `${processName} ${raw.commandLine}`.toLowerCase();
  const hay = `${procAndCmd} ${raw.cwd}`.toLowerCase();
  if (hay.includes("experiment-dashboard") || hay.includes("experimentdashboard")) {
    return { label: "实验对比面板", defaultPath: "/report/", framework: "dashboard" };
  }
  if (hay.includes("jupyter-lab") || hay.includes("jupyterlab") || hay.includes("jupyter_server") || hay.includes("jupyter")) {
    return { label: "JupyterLab", defaultPath: "/lab", framework: "jupyter" };
  }
  if (hay.includes("streamlit")) {
    return { label: "Streamlit", defaultPath: "/", framework: "streamlit" };
  }
  if (hay.includes("tensorboard")) {
    return { label: "TensorBoard", defaultPath: "/", framework: "tensorboard" };
  }
  if (hay.includes("vite")) {
    return { label: "Vite", defaultPath: "/", framework: "vite" };
  }
  if (hay.includes("gradio")) {
    return { label: "Gradio", defaultPath: "/", framework: "gradio" };
  }
  if (hay.includes("uvicorn") || hay.includes("fastapi")) {
    return { label: "FastAPI / Uvicorn", defaultPath: "/", framework: "fastapi" };
  }
  if (hay.includes("flask")) {
    return { label: "Flask", defaultPath: "/", framework: "flask" };
  }
  if (hay.includes("next-server") || hay.includes("next dev") || hay.includes("next start")) {
    return { label: "Next.js", defaultPath: "/", framework: "nextjs" };
  }
  if (hay.includes("http.server")) {
    return { label: "Python HTTP", defaultPath: "/", framework: "http.server" };
  }
  if (
    procAndCmd.includes("/vscode/out/node/entry") ||
    procAndCmd.includes("code-server") ||
    procAndCmd.includes("serve-web") ||
    procAndCmd.includes("openvscode-server")
  ) {
    return { label: "VS Code Web", defaultPath: "/", framework: "vscode-web" };
  }
  if (processName.toLowerCase().includes("nginx")) {
    return { label: "Nginx", defaultPath: "/", framework: "nginx" };
  }
  if (processName.toLowerCase().includes("caddy")) {
    return { label: "Caddy", defaultPath: "/", framework: "caddy" };
  }
  const cwdBase = raw.cwd ? basename(raw.cwd) : "";
  const label =
    processName && processName !== "service"
      ? cwdBase && cwdBase !== "/"
        ? `${processName} (${cwdBase})`
        : processName
      : `Port ${raw.port}`;
  return { label: label.slice(0, 120), defaultPath: "/" };
}

function shouldIgnoreListener(raw: RawListener, excludedPorts: Set<number>): boolean {
  if (ALWAYS_IGNORED_PORTS.has(raw.port)) return true;
  if (excludedPorts.has(raw.port)) return true;
  if (
    platform() === "linux" &&
    raw.pid === null &&
    typeof process.getuid === "function" &&
    process.getuid() !== 0
  ) {
    return true;
  }
  if (platform() === "darwin" && MACOS_SYSTEM_PORTS.has(raw.port) && /controlcenter/i.test(raw.processName)) {
    return true;
  }
  if (IGNORED_PROCESS_PATTERNS.some((re) => re.test(raw.processName))) return true;
  if (raw.commandLine && IGNORED_CMDLINE_PATTERNS.some((re) => re.test(raw.commandLine))) {
    return true;
  }
  return false;
}

function isGenericLabel(label: string, processName: string): boolean {
  if (/^Port \d+$/.test(label)) return true;
  if (label === processName) return true;
  return /^(python3?|node|tsx|bun|deno|ruby|go|java|uvicorn|service)(\s+\([^)]+\))?$/i.test(label);
}

export class PortScanner {
  #lastSnapshot: DetectedPortService[] = [];
  #prober = new PortProber();

  get lastSnapshot(): DetectedPortService[] {
    return this.#lastSnapshot;
  }

  async scanNow(
    excludedPorts: Set<number>,
    agentPreviews: AgentPreviewCandidate[] = [],
    attributes: PortAttributeRule[] = [],
    hostKey = "self",
  ): Promise<DetectedPortService[]> {
    const rawList =
      platform() === "darwin"
        ? await scanDarwinLsof()
        : platform() === "linux"
          ? await scanLinuxProc()
          : [];

    const attrByPort = new Map<number, PortAttributeRule>();
    for (const rule of attributes) {
      if (rule.key === hostKey || rule.key === "self" || rule.key.endsWith(`:${rule.port}`)) {
        attrByPort.set(rule.port, rule);
      }
    }

    const byPort = new Map<number, DetectedPortService>();

    // First place Agent-registered previews so their title & path always take priority.
    for (const preview of agentPreviews) {
      if (excludedPorts.has(preview.port) || ALWAYS_IGNORED_PORTS.has(preview.port)) continue;
      if (preview.status === "rejected") continue;
      byPort.set(preview.port, {
        port: preview.port,
        processName: "agent",
        label: preview.title.slice(0, 120),
        defaultPath: normalizeOriginPath(preview.path),
        workspaceId: preview.workspaceId,
        cwd: preview.workspaceCwd.slice(0, 500),
        source: "agent",
        bindScope: "loopback",
        protocol: "http",
      });
    }

    for (const raw of rawList) {
      if (shouldIgnoreListener(raw, excludedPorts)) continue;
      if (byPort.has(raw.port)) {
        const existing = byPort.get(raw.port)!;
        if (raw.bindScope === "network") {
          existing.bindScope = "network";
        }
        const normalizedProc = normalizeProcessName(raw.processName || "service");
        if (existing.processName === "agent" && normalizedProc !== "service") {
          existing.processName = normalizedProc.slice(0, 120);
          if (raw.commandLine) existing.commandLine = raw.commandLine.slice(0, 380);
        }
        continue;
      }
      const normalizedProc = normalizeProcessName(raw.processName || "service");
      const classified = classifyService({ ...raw, processName: normalizedProc });
      byPort.set(raw.port, {
        port: raw.port,
        processName: normalizedProc.slice(0, 120),
        commandLine: raw.commandLine ? raw.commandLine.slice(0, 380) : undefined,
        label: classified.label,
        defaultPath: classified.defaultPath,
        framework: classified.framework,
        cwd: raw.cwd ? raw.cwd.slice(0, 500) : undefined,
        source: "scan",
        bindScope: raw.bindScope,
        protocol: "unknown",
      });
    }

    // Apply user port attributes before probing so custom defaultPath is used for <title> sniffing.
    for (const [port, svc] of byPort) {
      const rule = attrByPort.get(port);
      if (rule) {
        if (rule.defaultPath) svc.defaultPath = normalizeOriginPath(rule.defaultPath);
        if (rule.label) svc.label = rule.label.slice(0, 120);
        if (rule.autoForward !== undefined) svc.autoForward = rule.autoForward;
        if (rule.ignored !== undefined) svc.ignored = rule.ignored;
      }
    }

    // Probe non-ignored services in parallel (cached 30s, 750ms timeout, max 16 KiB HTML read).
    const entriesToProbe = Array.from(byPort.values()).filter((svc) => !svc.ignored).slice(0, 24);
    await Promise.all(
      entriesToProbe.map(async (svc) => {
        const probe = await this.#prober.probe(svc.port, svc.defaultPath);
        svc.protocol = probe.protocol;
        svc.httpStatus = probe.httpStatus;
        if (probe.pageTitle) {
          svc.pageTitle = probe.pageTitle;
          const rule = attrByPort.get(svc.port);
          if (!rule?.label && svc.source !== "agent" && isGenericLabel(svc.label, svc.processName)) {
            svc.label = probe.pageTitle.slice(0, 120);
          }
        }
      }),
    );

    const sorted = Array.from(byPort.values()).sort((a, b) => {
      if (Boolean(a.ignored) !== Boolean(b.ignored)) return a.ignored ? 1 : -1;
      if (a.source !== b.source) return a.source === "agent" ? -1 : 1;
      return a.port - b.port;
    });
    this.#lastSnapshot = sorted;
    return sorted;
  }
}

export function areDetectedPortsEqual(
  a: DetectedPortService[],
  b: DetectedPortService[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (
      x.port !== y.port ||
      x.processName !== y.processName ||
      x.label !== y.label ||
      x.defaultPath !== y.defaultPath ||
      x.source !== y.source ||
      x.bindScope !== y.bindScope ||
      x.framework !== y.framework ||
      x.protocol !== y.protocol ||
      x.httpStatus !== y.httpStatus ||
      x.pageTitle !== y.pageTitle ||
      Boolean(x.autoForward) !== Boolean(y.autoForward) ||
      Boolean(x.ignored) !== Boolean(y.ignored)
    ) {
      return false;
    }
  }
  return true;
}
