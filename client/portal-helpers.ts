import type { DetectedPortService, ForwardEntryState } from "../shared/types.js";

export const LOCAL_HOST_SELECTOR = "__local__";
export const MAC_INSTALL_CMD = "paseo plugin add git:zwpride/paseo-portal";
export const OFFLINE_BUNDLE_VERSION = "0.4.0";

export function buildLocalOfflineBundleFilename(version = OFFLINE_BUNDLE_VERSION): string {
  return `paseo-portal-${version}.tar.gz`;
}

export function buildLocalOfflineInstallCmd(version = OFFLINE_BUNDLE_VERSION): string {
  const filename = buildLocalOfflineBundleFilename(version);
  return `P=$(command -v paseo || echo /Applications/Paseo.app/Contents/Resources/bin/paseo); mkdir -p ~/.paseo/portal-pkg/paseo-portal && tar -xzf ~/Downloads/${filename} -C ~/.paseo/portal-pkg/paseo-portal && "$P" daemon config set pluginsEnabled true && "$P" reload && (("$P" plugin ls --json 2>/dev/null | grep -qF "paseo-portal" && "$P" plugin remove paseo-portal) || true) && "$P" plugin install ~/.paseo/portal-pkg/paseo-portal`;
}

export interface WorkspaceRefLike {
  readonly id: string;
  readonly hostId: string;
}

export interface WorkspaceIndex {
  readonly firstId: string;
  readonly byCwd: ReadonlyArray<{ readonly cwd: string; readonly id: string }>;
  readonly ids?: readonly string[];
}

export interface BuiltinWebTarget {
  readonly url: string;
  readonly workspaceId: string;
  readonly serverId: string;
}

export interface DetectedItemView {
  readonly service: DetectedPortService;
  readonly hostRefId: string;
  readonly hostKey: string;
  readonly hostLabel: string;
  readonly serverId: string | null;
  readonly inWorkspace: boolean;
  readonly isLocalDirect: boolean;
}

export interface ResolveBuiltinWebTargetInput {
  readonly port: number;
  readonly path: string;
  readonly hasOpenBrowser: boolean;
  readonly isLocalHostView: boolean;
  readonly currentHostId: string;
  readonly activeWorkspaceId?: string;
  readonly hostWorkspaceRefs: readonly WorkspaceRefLike[];
  readonly currentHostWorkspaces?: WorkspaceIndex | null;
  readonly peerWorkspaces: Readonly<Record<string, WorkspaceIndex>>;
  readonly selectedHostRefId: string;
  readonly pairedHosts: readonly { readonly id: string; readonly paseoServerId?: string | null }[];
  readonly opts?: {
    readonly serverId?: string | null;
    readonly cwd?: string;
    readonly workspaceId?: string;
  };
}

export function normalizeLocalPath(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "/";
  if (trimmed.startsWith("//")) return "/";
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

export function formatErrorMessage(err: unknown, fallback = "Unexpected error"): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message;
  }
  const str = String(err ?? "").trim();
  return str.length > 0 ? str : fallback;
}

export function matchWorkspaceCwd(
  cwd: string | null | undefined,
  workspaceDir: string | null | undefined,
): boolean {
  if (!cwd || !workspaceDir) return false;
  const normWs = workspaceDir.replace(/\/+$/, "");
  const normCwd = cwd.replace(/\/+$/, "");
  if (!normWs || !normCwd) return false;
  return normCwd === normWs || normCwd.startsWith(`${normWs}/`);
}

function findBestWorkspaceIdByCwd(
  index: WorkspaceIndex,
  cwd: string | null | undefined,
): string | null {
  if (!cwd) return null;
  let bestId: string | null = null;
  let bestLen = -1;
  for (const entry of index.byCwd) {
    if (matchWorkspaceCwd(cwd, entry.cwd)) {
      const len = entry.cwd.replace(/\/+$/, "").length;
      if (len > bestLen) {
        bestLen = len;
        bestId = entry.id;
      }
    }
  }
  return bestId;
}

function collectKnownWorkspaceIds(
  index: WorkspaceIndex | null | undefined,
  sameHostRefs: readonly WorkspaceRefLike[],
): Set<string> {
  const ids = new Set<string>();
  if (index) {
    if (index.firstId) ids.add(index.firstId);
    for (const entry of index.byCwd) ids.add(entry.id);
    for (const id of index.ids ?? []) ids.add(id);
  }
  for (const ref of sameHostRefs) ids.add(ref.id);
  return ids;
}

export function resolveLocalHostSelection(_input: {
  readonly currentSelection: string;
  readonly pairedHosts: readonly { readonly id: string }[];
}): string {
  return LOCAL_HOST_SELECTOR;
}

export function filterForwardsForHostView(input: {
  readonly isLocalHostView: boolean;
  readonly currentRemotePairedHostId: string | null;
  readonly forwards: readonly ForwardEntryState[];
}): ForwardEntryState[] {
  if (input.isLocalHostView) {
    return input.forwards.slice();
  }
  if (!input.currentRemotePairedHostId) {
    return [];
  }
  return input.forwards.filter((f) => f.hostRefId === input.currentRemotePairedHostId);
}

function normalizeHostLabelForMatch(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/\.local\.?$/i, "")
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function isPeerRunningLocalController(input: {
  readonly peer: { readonly serverId: string; readonly label: string };
  readonly localCtrlState: { readonly paseoServerId?: string | null; readonly hostLabel: string } | null;
}): boolean {
  const { peer, localCtrlState } = input;
  if (!localCtrlState) return false;
  if (
    localCtrlState.paseoServerId &&
    peer.serverId &&
    localCtrlState.paseoServerId === peer.serverId
  ) {
    return true;
  }
  const peerNorm = normalizeHostLabelForMatch(peer.label);
  const ctrlNorm = normalizeHostLabelForMatch(localCtrlState.hostLabel);
  return Boolean(peerNorm && ctrlNorm && peerNorm === ctrlNorm);
}

export function resolveBuiltinWebTarget(
  input: ResolveBuiltinWebTargetInput,
): BuiltinWebTarget | null {
  if (!input.hasOpenBrowser) return null;
  const cleanPath = normalizeLocalPath(input.path);
  const url = `http://127.0.0.1:${input.port}${cleanPath}`;

  const targetingCurrentHost =
    !input.isLocalHostView ||
    input.opts?.serverId === input.currentHostId ||
    (!input.opts?.serverId && input.selectedHostRefId === LOCAL_HOST_SELECTOR);

  if (targetingCurrentHost) {
    const sameHostRefs = input.hostWorkspaceRefs.filter((w) => w.hostId === input.currentHostId);
    const index = input.currentHostWorkspaces ?? null;
    const knownIds = collectKnownWorkspaceIds(index, sameHostRefs);

    let wsId: string | null = null;
    if (index) {
      wsId = findBestWorkspaceIdByCwd(index, input.opts?.cwd);
    }
    if (!wsId && input.opts?.workspaceId) {
      if (knownIds.size === 0 || knownIds.has(input.opts.workspaceId)) {
        wsId = input.opts.workspaceId;
      }
    }
    if (!wsId && input.activeWorkspaceId) {
      if (knownIds.size === 0 || knownIds.has(input.activeWorkspaceId)) {
        wsId = input.activeWorkspaceId;
      }
    }
    if (!wsId) {
      wsId = index?.firstId || sameHostRefs[0]?.id || null;
    }
    if (!wsId) return null;
    return { url, workspaceId: wsId, serverId: input.currentHostId };
  }

  const remoteServerId =
    input.opts?.serverId ??
    input.pairedHosts.find((h) => h.id === input.selectedHostRefId)?.paseoServerId ??
    null;
  if (!remoteServerId) return null;

  const peerInfo = input.peerWorkspaces[remoteServerId];
  if (!peerInfo) return null;

  const knownPeerIds = collectKnownWorkspaceIds(peerInfo, []);
  let wsId = findBestWorkspaceIdByCwd(peerInfo, input.opts?.cwd);
  if (!wsId && input.opts?.workspaceId && knownPeerIds.has(input.opts.workspaceId)) {
    wsId = input.opts.workspaceId;
  }
  if (!wsId) {
    wsId = peerInfo.firstId || null;
  }
  if (!wsId) return null;
  return { url, workspaceId: wsId, serverId: remoteServerId };
}

export function invokeOpenBrowserSafely(
  openBrowser: ((target: BuiltinWebTarget) => void) | undefined,
  target: BuiltinWebTarget | null,
  unavailableMessage: string,
): { readonly ok: true } | { readonly ok: false; readonly message: string } {
  if (!openBrowser || !target) {
    return { ok: false, message: unavailableMessage };
  }
  try {
    openBrowser(target);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: formatErrorMessage(err, unavailableMessage) };
  }
}

export function buildDetectedItems(input: {
  readonly isLocalHostView: boolean;
  readonly selectedHostRefId: string;
  readonly currentHostId: string;
  readonly hostState: {
    readonly hostId: string;
    readonly hostLabel: string;
    readonly detectedPorts: readonly DetectedPortService[];
  } | null;
  readonly pairedHosts: readonly {
    readonly id: string;
    readonly hostId: string;
    readonly label: string;
    readonly paseoServerId?: string | null;
    readonly detectedPorts?: readonly DetectedPortService[];
  }[];
  readonly filterWorkspaceCwd?: string;
}): DetectedItemView[] {
  const items: DetectedItemView[] = [];

  if (input.isLocalHostView) {
    if (input.hostState) {
      for (const svc of input.hostState.detectedPorts) {
        items.push({
          service: svc,
          hostRefId: LOCAL_HOST_SELECTOR,
          hostKey: input.hostState.hostId,
          hostLabel: input.hostState.hostLabel,
          serverId: input.currentHostId,
          inWorkspace: matchWorkspaceCwd(svc.cwd, input.filterWorkspaceCwd),
          isLocalDirect: true,
        });
      }
    }
  } else if (input.hostState) {
    const match = input.pairedHosts.find((h) => h.hostId === input.hostState!.hostId);
    for (const svc of input.hostState.detectedPorts) {
      items.push({
        service: svc,
        hostRefId: match?.id ?? "",
        hostKey: input.hostState.hostId,
        hostLabel: input.hostState.hostLabel,
        serverId: input.currentHostId,
        inWorkspace: matchWorkspaceCwd(svc.cwd, input.filterWorkspaceCwd),
        isLocalDirect: false,
      });
    }
  }

  if (input.filterWorkspaceCwd) {
    items.sort((a, b) => {
      if (a.inWorkspace !== b.inWorkspace) return a.inWorkspace ? -1 : 1;
      return a.service.port - b.service.port;
    });
  }
  return items;
}

export function groupDetectedPortsForWorkspace(
  ports: readonly DetectedPortService[],
  workspaceDir?: string | null,
): { workspacePorts: DetectedPortService[]; otherPorts: DetectedPortService[] } {
  const workspacePorts: DetectedPortService[] = [];
  const otherPorts: DetectedPortService[] = [];
  const sorted = ports
    .filter((svc) => !svc.ignored)
    .slice()
    .sort((a, b) => a.port - b.port);
  for (const svc of sorted) {
    if (matchWorkspaceCwd(svc.cwd, workspaceDir)) {
      workspacePorts.push(svc);
    } else {
      otherPorts.push(svc);
    }
  }
  return { workspacePorts, otherPorts };
}

export function resolveTailscaleDirectUrl(input: {
  readonly tailscaleIp?: string | null;
  readonly bindScope?: "loopback" | "network";
  readonly port: number;
  readonly path: string;
}): string | null {
  const ip = input.tailscaleIp?.trim();
  if (!ip || input.bindScope !== "network") return null;
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) return null;
  const cleanPath = normalizeLocalPath(input.path);
  const formattedHost = ip.includes(":") && !ip.startsWith("[") ? `[${ip}]` : ip;
  return `http://${formattedHost}:${input.port}${cleanPath}`;
}

export function parsePortsSlashArgs(raw?: string): { port?: number; path?: string } {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return {};
  const parts = trimmed.split(/\s+/);
  const candidatePort = Number(parts[0]);
  if (!Number.isInteger(candidatePort) || candidatePort < 1 || candidatePort > 65535) {
    return {};
  }
  const rawPath = parts[1];
  return {
    port: candidatePort,
    path: rawPath ? normalizeLocalPath(rawPath) : "/",
  };
}
