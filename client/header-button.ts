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
  subscription: PluginSubscriptionHandle | null;
  disposed: boolean;
}

let activeManager: HeaderButtonManager | null = null;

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

function disposeManager(manager: HeaderButtonManager): void {
  if (manager.disposed) return;
  manager.disposed = true;
  if (activeManager === manager) {
    activeManager = null;
  }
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
}

export function initPortalHeaderButtons(
  client: PluginClientContext,
  Content: ComponentType<PluginButtonContentProps>,
): () => void {
  if (typeof client.addHeaderButton !== "function") {
    return () => {};
  }
  if (activeManager) {
    disposeManager(activeManager);
  }

  const manager: HeaderButtonManager = {
    client,
    Content,
    buttons: new Map(),
    activeCount: 0,
    subscription: null,
    disposed: false,
  };
  activeManager = manager;

  if (typeof client.subscribe === "function") {
    try {
      manager.subscription = client.subscribe(
        Rpc.subscribePortalState,
        {},
        (nextState) => {
          if (manager.disposed) return;
          const nextCount = countActivePorts(nextState);
          if (nextCount === manager.activeCount) return;
          manager.activeCount = nextCount;
          updateAllButtons(manager);
        },
      );
    } catch {
      // Keep header buttons working even if live subscription is unavailable.
      manager.subscription = null;
    }
  }

  return () => {
    disposeManager(manager);
  };
}

export function ensureWorkspaceHeaderButton(
  workspaceId: string | null | undefined,
): void {
  const manager = activeManager;
  if (!manager || manager.disposed) return;
  const trimmed = workspaceId?.trim();
  if (!trimmed || manager.buttons.has(trimmed)) return;
  if (typeof manager.client.addHeaderButton !== "function") return;

  try {
    const label = buildLabel(manager.activeCount);
    const reg = manager.client.addHeaderButton({
      id: HEADER_BUTTON_ID,
      workspaceId: trimmed,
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
    manager.buttons.set(trimmed, reg);
  } catch {
    // Ignore hosts that reject header button registration for transient workspaces.
  }
}
