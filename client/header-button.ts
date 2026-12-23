import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginSubscriptionHandle,
  PluginText,
} from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import * as Rpc from "../shared/rpc.js";
import type { PortalFullState } from "../shared/types.js";
import { messages } from "./messages.js";

const HEADER_BUTTON_ID = "portal-header-ports";

interface HeaderButtonManager {
  client: PluginClientContext;
  Content: ComponentType<PluginButtonContentProps>;
  buttons: Map<string, PluginButtonRegistration<PluginText>>;
  activeCount: number;
  portalHostId: string | null;
  paseoServerId: string | null;
  ownedWorkspaceIds: Set<string>;
  checkedUnknownWorkspaces: Set<string>;
  identityResolved: boolean;
  workspacesLoaded: boolean;
  workspacesRefreshPromise: Promise<void> | null;
  subscription: PluginSubscriptionHandle | null;
  disposed: boolean;
}

interface PendingHeaderButtonRequest {
  workspaceId: string;
  hostId: string | null;
}

const MAX_PENDING_REQUESTS = 128;
const MAX_CHECKED_UNKNOWN = 256;

const managers = new Set<HeaderButtonManager>();
const pendingRequests = new Map<string, PendingHeaderButtonRequest>();

function countActivePorts(state: PortalFullState | null | undefined): number {
  return (state?.detectedPorts ?? []).filter((svc) => !svc.ignored).length;
}

function buildLabel(count: number): string | undefined {
  return count > 0 ? `Ports (${count})` : undefined;
}

function updateButtonLabel(
  reg: PluginButtonRegistration<PluginText>,
  count: number,
): void {
  try {
    reg.update({ label: buildLabel(count) });
  } catch {
    // Ignore stale registration errors during workspace teardown.
  }
}

function updateAllButtons(manager: HeaderButtonManager): void {
  for (const reg of manager.buttons.values()) {
    updateButtonLabel(reg, manager.activeCount);
  }
}

function matchesHostId(manager: HeaderButtonManager, hostId: string): boolean {
  return (
    (manager.paseoServerId !== null && manager.paseoServerId === hostId) ||
    (manager.portalHostId !== null && manager.portalHostId === hostId)
  );
}

function pendingKey(workspaceId: string, hostId: string | null): string {
  return `${hostId ?? ""}::${workspaceId}`;
}

function queuePendingRequest(workspaceId: string, hostId: string | null): void {
  const key = pendingKey(workspaceId, hostId);
  if (pendingRequests.has(key)) {
    pendingRequests.delete(key);
  } else if (pendingRequests.size >= MAX_PENDING_REQUESTS) {
    const oldest = pendingRequests.keys().next().value;
    if (oldest !== undefined) pendingRequests.delete(oldest);
  }
  pendingRequests.set(key, { workspaceId, hostId });
}

function recordCheckedUnknown(manager: HeaderButtonManager, workspaceId: string): void {
  if (manager.ownedWorkspaceIds.has(workspaceId)) {
    manager.checkedUnknownWorkspaces.delete(workspaceId);
    return;
  }
  if (manager.checkedUnknownWorkspaces.has(workspaceId)) {
    manager.checkedUnknownWorkspaces.delete(workspaceId);
  } else if (manager.checkedUnknownWorkspaces.size >= MAX_CHECKED_UNKNOWN) {
    const oldest = manager.checkedUnknownWorkspaces.values().next().value;
    if (oldest !== undefined) manager.checkedUnknownWorkspaces.delete(oldest);
  }
  manager.checkedUnknownWorkspaces.add(workspaceId);
}

function registerButtonOnManager(
  manager: HeaderButtonManager,
  workspaceId: string,
): boolean {
  if (manager.disposed) return false;
  if (manager.buttons.has(workspaceId)) return true;
  if (typeof manager.client.addHeaderButton !== "function") return false;

  try {
    const label = buildLabel(manager.activeCount);
    const reg = manager.client.addHeaderButton({
      id: HEADER_BUTTON_ID,
      workspaceId,
      button: {
        title: messages.message("nav.panelTitle"),
        icon: "Waypoints",
        ...(label ? { label } : {}),
        behavior: {
          kind: "popover",
          Content: manager.Content,
        },
      },
    });
    manager.buttons.set(workspaceId, reg);
    return true;
  } catch {
    // Ignore hosts that reject header button registration for transient workspaces.
    return false;
  }
}

function findMatchingManager(
  workspaceId: string,
  hostId: string | null,
): HeaderButtonManager | null {
  if (hostId !== null) {
    for (const manager of managers) {
      if (!manager.disposed && matchesHostId(manager, hostId)) {
        return manager;
      }
    }
    return null;
  }

  for (const manager of managers) {
    if (!manager.disposed && manager.ownedWorkspaceIds.has(workspaceId)) {
      return manager;
    }
  }

  let anyLoadingWorkspaces = false;
  for (const manager of managers) {
    if (!manager.disposed && (!manager.workspacesLoaded || manager.workspacesRefreshPromise !== null)) {
      anyLoadingWorkspaces = true;
      break;
    }
  }
  if (!anyLoadingWorkspaces && managers.size === 1) {
    const sole = managers.values().next().value;
    if (sole && !sole.disposed) {
      return sole;
    }
  }

  return null;
}

function flushPendingRequests(): void {
  if (pendingRequests.size === 0 || managers.size === 0) return;
  for (const [key, req] of Array.from(pendingRequests.entries())) {
    const target = findMatchingManager(req.workspaceId, req.hostId);
    if (!target) continue;
    pendingRequests.delete(key);
    registerButtonOnManager(target, req.workspaceId);
  }
}

function applyPortalState(
  manager: HeaderButtonManager,
  state: PortalFullState | null | undefined,
): void {
  if (manager.disposed) return;
  if (state) {
    if (typeof state.hostId === "string" && state.hostId.trim()) {
      manager.portalHostId = state.hostId.trim();
    }
    if (typeof state.paseoServerId === "string" && state.paseoServerId.trim()) {
      manager.paseoServerId = state.paseoServerId.trim();
    }
    manager.identityResolved = true;
  }
  const nextCount = countActivePorts(state);
  if (nextCount !== manager.activeCount) {
    manager.activeCount = nextCount;
    updateAllButtons(manager);
  }
  flushPendingRequests();
}

function refreshManagerWorkspaces(
  manager: HeaderButtonManager,
  requestedWorkspaceId?: string,
): Promise<void> {
  if (manager.disposed) return Promise.resolve();
  const listFn = manager.client.paseo?.workspaces?.list;
  if (typeof listFn !== "function") {
    manager.workspacesLoaded = true;
    flushPendingRequests();
    return Promise.resolve();
  }
  if (manager.workspacesRefreshPromise) {
    return manager.workspacesRefreshPromise;
  }

  const promise = Promise.resolve()
    .then(() => listFn.call(manager.client.paseo.workspaces))
    .then((result) => {
      if (manager.disposed) return;
      const nextOwned = new Set<string>();
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      for (const entry of entries) {
        const id = typeof entry?.id === "string" ? entry.id.trim() : "";
        if (id) nextOwned.add(id);
      }
      manager.ownedWorkspaceIds = nextOwned;
      for (const id of nextOwned) {
        manager.checkedUnknownWorkspaces.delete(id);
      }
    })
    .catch(() => {
      // Keep last known owned workspace set on transient listing errors.
    })
    .finally(() => {
      if (manager.workspacesRefreshPromise === promise) {
        manager.workspacesRefreshPromise = null;
      }
      if (manager.disposed) return;
      manager.workspacesLoaded = true;
      if (requestedWorkspaceId) {
        recordCheckedUnknown(manager, requestedWorkspaceId);
      }
      flushPendingRequests();
    });

  manager.workspacesRefreshPromise = promise;
  return promise;
}

function disposeManager(manager: HeaderButtonManager): void {
  if (manager.disposed) return;
  manager.disposed = true;
  managers.delete(manager);
  if (manager.subscription) {
    try {
      manager.subscription();
    } catch {
      // Ignore cleanup errors on host disconnect.
    }
    manager.subscription = null;
  }
  for (const reg of manager.buttons.values()) {
    try {
      reg.remove();
    } catch {
      // Ignore already-removed header buttons.
    }
  }
  manager.buttons.clear();
  manager.ownedWorkspaceIds.clear();
  manager.checkedUnknownWorkspaces.clear();
}

export function initPortalHeaderButtons(
  client: PluginClientContext,
  Content: ComponentType<PluginButtonContentProps>,
): () => void {
  if (typeof client.addHeaderButton !== "function") {
    return () => {};
  }

  for (const existing of Array.from(managers)) {
    if (existing.client === client) {
      disposeManager(existing);
    }
  }

  const manager: HeaderButtonManager = {
    client,
    Content,
    buttons: new Map(),
    activeCount: 0,
    portalHostId: null,
    paseoServerId: null,
    ownedWorkspaceIds: new Set(),
    checkedUnknownWorkspaces: new Set(),
    identityResolved: false,
    workspacesLoaded: false,
    workspacesRefreshPromise: null,
    subscription: null,
    disposed: false,
  };
  managers.add(manager);

  const hasRpc = typeof client.rpc === "function";
  const hasSubscribe = typeof client.subscribe === "function";
  if (!hasRpc && !hasSubscribe) {
    manager.identityResolved = true;
  }

  if (hasRpc) {
    try {
      void Promise.resolve(client.rpc(Rpc.getPortalState, {}))
        .then((state) => {
          applyPortalState(manager, state);
        })
        .catch(() => {
          if (manager.disposed) return;
          manager.identityResolved = true;
          flushPendingRequests();
        });
    } catch {
      manager.identityResolved = true;
    }
  }

  if (hasSubscribe) {
    try {
      manager.subscription = client.subscribe(
        Rpc.subscribePortalState,
        {},
        (nextState) => {
          applyPortalState(manager, nextState);
        },
      );
    } catch {
      // Keep header buttons working even if live subscription is unavailable.
      manager.subscription = null;
      if (!hasRpc) {
        manager.identityResolved = true;
      }
    }
  }

  void refreshManagerWorkspaces(manager);
  flushPendingRequests();

  return () => {
    disposeManager(manager);
  };
}

export function ensureWorkspaceHeaderButton(
  workspaceId: string | null | undefined,
  hostId?: string | null,
): void {
  const trimmedWs = workspaceId?.trim();
  if (!trimmedWs) return;
  const trimmedHost = hostId?.trim() || null;

  const target = findMatchingManager(trimmedWs, trimmedHost);
  if (target) {
    registerButtonOnManager(target, trimmedWs);
    return;
  }

  queuePendingRequest(trimmedWs, trimmedHost);

  if (trimmedHost === null) {
    for (const manager of managers) {
      if (
        !manager.disposed &&
        !manager.ownedWorkspaceIds.has(trimmedWs) &&
        !manager.checkedUnknownWorkspaces.has(trimmedWs)
      ) {
        void refreshManagerWorkspaces(manager, trimmedWs);
      }
    }
  }
}

export function resetPortalHeaderButtonsForTesting(): void {
  for (const manager of Array.from(managers)) {
    disposeManager(manager);
  }
  pendingRequests.clear();
}
