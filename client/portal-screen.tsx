import {
  getPaseoClient,
  openExternalUrl,
  useHosts,
  useRpc,
  useSubscription,
  useTranslation,
  useWorkspaces,
  type PluginScreenProps,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Icon,
  Modal,
  ScrollView,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { encodeBridgePacket } from "../shared/bridge-codec.js";
import * as Rpc from "../shared/rpc.js";
import {
  AutoConnectBundleSchema,
  PORTAL_AUTO_DISCOVERY_METADATA_KEY,
  type AutoConnectBundle,
  type DetectedPortService,
  type ForwardEntryState,
  type PortalFullState,
  type PortVisibility,
  type TransportKind,
} from "../shared/types.js";
import {
  ConnectionModeModal,
  ExternalBrowserModal,
  InstallLogViewer,
  discoverLocalControllerQuick,
  type ExternalBrowserTarget,
} from "./external-browser-modal.js";
import { messages } from "./messages.js";
import {
  PeerInstallError,
  classifyLocalClientCandidates,
  detectClientPlatform,
  installPortalToPeerHost,
  type PeerInstallStage,
} from "./peer-installer.js";
import {
  LOCAL_HOST_SELECTOR,
  buildDetectedItems,
  filterForwardsForHostView,
  formatErrorMessage,
  invokeOpenBrowserSafely,
  isPeerRunningLocalController,
  normalizeLocalPath,
  resolveBuiltinWebTarget,
  resolveLocalHostSelection,
  resolveTailscaleDirectUrl,
  type BuiltinWebTarget,
  type WorkspaceIndex,
} from "./portal-helpers.js";
import { PortalWebViewer, type WebViewerTabItem } from "./web-viewer.js";

function getBindScope(svc: DetectedPortService): "loopback" | "network" | undefined {
  return (svc as DetectedPortService & { bindScope?: "loopback" | "network" }).bindScope;
}

function getTailscaleIp(state: PortalFullState | null): string | null {
  return (state as (PortalFullState & { tailscaleIp?: string | null }) | null)?.tailscaleIp ?? null;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function RpcBridgeRelay({
  localControllerPort,
  hostRefId,
  sessionId,
  onClosed,
}: {
  localControllerPort: number;
  hostRefId: string;
  sessionId: string;
  onClosed?: () => void;
}) {
  const sendBridge = useRpc(Rpc.bridgeSend);
  const closeBridge = useRpc(Rpc.bridgeClose);
  const wsRef = useRef<WebSocket | null>(null);
  const onClosedRef = useRef(onClosed);
  const sendBridgeRef = useRef(sendBridge);
  const closeBridgeRef = useRef(closeBridge);
  onClosedRef.current = onClosed;
  sendBridgeRef.current = sendBridge;
  closeBridgeRef.current = closeBridge;

  useEffect(() => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${localControllerPort}/portal-local/v1/rpc-bridge?hostRefId=${encodeURIComponent(hostRefId)}`,
    );
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const packet = encodeBridgePacket(sessionId, new Uint8Array(event.data));
      void sendBridgeRef.current(packet).catch(() => undefined);
    };

    const notifyClosed = () => {
      if (wsRef.current !== ws) return;
      wsRef.current = null;
      onClosedRef.current?.();
    };
    ws.onerror = notifyClosed;
    ws.onclose = notifyClosed;

    return () => {
      wsRef.current = null;
      try {
        ws.close();
      } catch {
        // Ignore.
      }
      void closeBridgeRef.current({ sessionId }).catch(() => undefined);
    };
  }, [hostRefId, localControllerPort, sessionId]);

  useSubscription(Rpc.bridgeSubscribe, { sessionId }, (chunk) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(chunk);
    } catch {
      // Ignore send errors on closing sockets.
    }
  });

  return null;
}

function ActionButton({
  label,
  loadingLabel,
  loading,
  onPress,
  colors,
  primary,
  soft,
  danger,
  disabled,
  subtle,
  iconName,
}: {
  label: string;
  loadingLabel?: string;
  loading?: boolean;
  onPress: () => void;
  colors: PluginSurfaceProps["theme"]["colors"];
  primary?: boolean;
  soft?: boolean;
  danger?: boolean;
  disabled?: boolean;
  subtle?: boolean;
  iconName?: ComponentProps<typeof Icon>["name"];
}) {
  const isDisabled = Boolean(disabled || loading);
  const displayLabel = loading ? (loadingLabel ?? `${label}…`) : label;
  const textColor = primary
    ? colors.accentForeground
    : danger
      ? colors.statusDanger
      : soft
        ? colors.accent
        : colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: isDisabled, busy: Boolean(loading) }}
      disabled={isDisabled}
      onPress={onPress}
      style={(pressState) => {
        const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
        const baseBg = primary ? colors.accent : soft || subtle ? colors.surface1 : colors.surface2;
        const hoverBg = primary ? colors.accent : colors.surface2;
        return {
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: subtle ? 8 : 11,
          paddingVertical: subtle ? 5 : 6,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: danger
            ? colors.statusDanger
            : primary || soft
              ? colors.accent
              : hovered && !isDisabled
                ? colors.accent
                : colors.border,
          backgroundColor: hovered && !isDisabled ? hoverBg : baseBg,
          opacity: isDisabled ? 0.55 : pressed ? 0.72 : hovered ? 0.94 : 1,
          transform: [{ scale: pressed && !isDisabled ? 0.97 : 1 }],
          ...({ cursor: isDisabled ? "default" : "pointer" } as ViewStyle),
        };
      }}
    >
      {iconName ? <Icon name={iconName} size={12} color={textColor} /> : null}
      <Text
        style={{
          color: textColor,
          fontSize: subtle ? 11 : 12,
          fontWeight: "600",
        }}
      >
        {displayLabel}
      </Text>
    </Pressable>
  );
}

async function fetchLocalJson<T>(
  port: number,
  path: string,
  init: RequestInit = {},
  timeoutMs = 500,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        "X-Paseo-Portal-Local": "1",
        ...(init.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = `Local controller HTTP ${res.status}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body?.error) detail = body.error;
      } catch {
        // Ignore non-JSON error responses.
      }
      throw new Error(detail);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

function unwrapLocalState(payload: PortalFullState | { state: PortalFullState }): PortalFullState {
  if ("state" in payload && payload.state && typeof payload.state === "object") {
    return payload.state;
  }
  return payload as PortalFullState;
}

function buildWorkspaceIndex(
  entries: ReadonlyArray<{ id: string; workspaceDirectory?: string | null }>,
): WorkspaceIndex | null {
  if (entries.length === 0) return null;
  return {
    firstId: entries[0].id,
    ids: entries.map((w) => w.id),
    byCwd: entries
      .filter((w) => Boolean(w.workspaceDirectory))
      .map((w) => ({ cwd: w.workspaceDirectory!, id: w.id })),
  };
}

interface EditTarget {
  port: number;
  hostKey: string;
  hostRefId?: string;
  forwardId?: string;
  label: string;
  defaultPath: string;
  preferredLocalPort: number;
  autoForward: boolean;
  isLocalDirect?: boolean;
}

export interface PortalPortsViewProps {
  theme: PluginSurfaceProps["theme"];
  host: PluginSurfaceProps["host"];
  layout: PluginSurfaceProps["layout"];
  navigation?: PluginSurfaceProps["navigation"];
  activeWorkspaceId?: string;
  filterWorkspaceCwd?: string;
  initialPort?: number;
  initialPath?: string;
  initialRevision?: number;
  onOpenWebBeside?: (port: number, path: string, title?: string) => void;
  compactHeader?: boolean;
}

export function PortalPortsView({
  theme,
  host,
  layout,
  navigation,
  activeWorkspaceId,
  filterWorkspaceCwd,
  initialPort,
  initialPath,
  initialRevision,
  onOpenWebBeside,
  compactHeader,
}: PortalPortsViewProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const rawWorkspaceRefs = useWorkspaces({ hosts: [host.id], orderBy: "name" });
  const hostWorkspaceRefs = useMemo(
    () => rawWorkspaceRefs.filter((w) => w.hostId === host.id),
    [host.id, rawWorkspaceRefs],
  );
  const colors = theme.colors;

  const getState = useRpc(Rpc.getPortalState);
  const getBundle = useRpc(Rpc.getAutoConnectBundle);
  const fetchSelfBundle = useRpc(Rpc.getSelfInstallBundle);
  const syncBundles = useRpc(Rpc.syncRemoteBundle);
  const scanPorts = useRpc(Rpc.scanListeningPorts);
  const updateSettingsRpc = useRpc(Rpc.updatePortalSettings);
  const openForwardRpc = useRpc(Rpc.openForward);
  const updateForwardRpc = useRpc(Rpc.updateForward);
  const setPortAttributeRpc = useRpc(Rpc.setPortAttribute);
  const stopForwardRpc = useRpc(Rpc.stopForward);
  const removeForwardRpc = useRpc(Rpc.removeForward);
  const reconnectHostRpc = useRpc(Rpc.reconnectHost);

  const [hostState, setHostState] = useState<PortalFullState | null>(null);
  const [remoteBundle, setRemoteBundle] = useState<AutoConnectBundle | null>(null);
  const [localCtrl, setLocalCtrl] = useState<{ port: number; state: PortalFullState } | null>(null);

  const [currentHostWorkspaces, setCurrentHostWorkspaces] = useState<WorkspaceIndex | null>(null);
  const [peerWorkspaces, setPeerWorkspaces] = useState<Record<string, WorkspaceIndex>>({});

  const [selectedHostRefId, setSelectedHostRefId] = useState("");
  const [portText, setPortText] = useState(() => (initialPort ? String(initialPort) : ""));
  const [pathText, setPathText] = useState(() => normalizeLocalPath(initialPath));
  const [busy, setBusy] = useState(false);
  const [openingKey, setOpeningKey] = useState<string | null>(null);
  const [actionKey, setActionKey] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [togglingAutoForward, setTogglingAutoForward] = useState(false);
  const [webTabs, setWebTabs] = useState<WebViewerTabItem[]>([]);
  const [activeWebTabId, setActiveWebTabId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"ports" | "web">("ports");
  const [showIgnored, setShowIgnored] = useState(false);
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editPath, setEditPath] = useState("/");
  const [editLocalPort, setEditLocalPort] = useState("0");
  const [editAutoForward, setEditAutoForward] = useState(false);
  const [bridgeSession, setBridgeSession] = useState<{ hostRefId: string; sessionId: string } | null>(null);
  const [expandedMenuKey, setExpandedMenuKey] = useState<string | null>(null);
  const [extModalOpen, setExtModalOpen] = useState(false);
  const [extModalTarget, setExtModalTarget] = useState<ExternalBrowserTarget | null>(null);
  const [extModalContext, setExtModalContext] = useState<{
    hostRefId?: string;
    serverId?: string | null;
    cwd?: string;
    workspaceId?: string;
  } | null>(null);
  const [modeModalOpen, setModeModalOpen] = useState(false);
  const [missingPortalPeers, setMissingPortalPeers] = useState<Array<{ serverId: string; label: string }>>([]);
  const [dismissedPeerIds, setDismissedPeerIds] = useState<string[]>([]);
  const [peerInstallState, setPeerInstallState] = useState<{ serverId: string; stage: PeerInstallStage } | null>(null);
  const [peerInstallLogs, setPeerInstallLogs] = useState<string[]>([]);
  const [peerInstallError, setPeerInstallError] = useState<string | null>(null);
  const [showPeerInstallLogs, setShowPeerInstallLogs] = useState(false);
  const [peerScanNonce, setPeerScanNonce] = useState(0);
  const [localUpgradeStage, setLocalUpgradeStage] = useState<PeerInstallStage | null>(null);
  const [localUpgradeLogs, setLocalUpgradeLogs] = useState<string[]>([]);
  const [localUpgradeError, setLocalUpgradeError] = useState<string | null>(null);
  const [showLocalUpgradeLogs, setShowLocalUpgradeLogs] = useState(false);
  const [bridgeCooldownTick, setBridgeCooldownTick] = useState(0);

  const seenPortsRef = useRef<Set<string> | null>(null);
  const lastAppliedRevisionRef = useRef<number | undefined>(undefined);
  const bridgeCooldownUntilRef = useRef(0);
  const bridgeCooldownTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (bridgeCooldownTimerRef.current) {
        clearTimeout(bridgeCooldownTimerRef.current);
        bridgeCooldownTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (initialPort === undefined) return;
    if (initialRevision !== undefined && lastAppliedRevisionRef.current === initialRevision) {
      return;
    }
    lastAppliedRevisionRef.current = initialRevision;
    setPortText(String(initialPort));
    setPathText(normalizeLocalPath(initialPath));
  }, [initialPath, initialPort, initialRevision]);

  const isLocalHostView = useMemo(() => {
    if (!hostState) return false;
    return Boolean(localCtrl && localCtrl.state.hostId === hostState.hostId);
  }, [hostState, localCtrl]);

  const controllerState = isLocalHostView ? hostState : (localCtrl?.state ?? null);
  const currentRemotePairedHost = useMemo(() => {
    if (isLocalHostView || !controllerState || !hostState) return null;
    return controllerState.pairedHosts.find((h) => h.hostId === hostState.hostId) ?? null;
  }, [controllerState, hostState, isLocalHostView]);
  const pairedServerIdsKey = useMemo(() => {
    const ids = new Set<string>();
    for (const ph of hostState?.pairedHosts ?? []) {
      if (ph.paseoServerId) ids.add(ph.paseoServerId);
    }
    for (const ph of controllerState?.pairedHosts ?? []) {
      if (ph.paseoServerId) ids.add(ph.paseoServerId);
    }
    return Array.from(ids).sort().join(",");
  }, [controllerState?.pairedHosts, hostState?.pairedHosts]);
  const localCtrlServerId = localCtrl?.state.paseoServerId ?? "";
  const localCtrlHostLabel = localCtrl?.state.hostLabel ?? "";
  const openBrowser = navigation?.openBrowser;

  const checkLocal = useCallback(async () => {
    const found = await discoverLocalControllerQuick(400);
    setLocalCtrl(found);
    return found;
  }, []);

  const refreshCurrentHostWorkspaces = useCallback(async () => {
    try {
      const client = getPaseoClient(host.id);
      const list = await client.workspaces.list();
      setCurrentHostWorkspaces(buildWorkspaceIndex(list.entries));
    } catch {
      // Fallback to defensively filtered useWorkspaces refs.
    }
  }, [host.id]);

  useEffect(() => {
    let cancelled = false;
    void getState({})
      .then((s) => {
        if (!cancelled) setHostState(s);
      })
      .catch((err) => {
        if (!cancelled) toast.error(formatErrorMessage(err));
      });
    void getBundle({})
      .then((b) => {
        if (!cancelled) setRemoteBundle(b);
      })
      .catch(() => undefined);
    void checkLocal();
    return () => {
      cancelled = true;
    };
  }, [checkLocal, getBundle, getState, toast]);

  useEffect(() => {
    void refreshCurrentHostWorkspaces();
  }, [hostWorkspaceRefs.length, refreshCurrentHostWorkspaces]);

  useSubscription(Rpc.subscribePortalState, {}, (next) => {
    setHostState(next);
  });

  // Notify when brand-new listening ports appear after initial scan
  useEffect(() => {
    if (!hostState) return;
    const notifyEnabled = hostState.settings.notifyOnNewPort ?? true;
    const currentKeys = new Set(
      hostState.detectedPorts
        .filter((p) => !p.ignored)
        .map((p) => `${hostState.hostId}:${p.port}`),
    );
    if (seenPortsRef.current === null) {
      seenPortsRef.current = currentKeys;
      return;
    }
    if (notifyEnabled) {
      for (const svc of hostState.detectedPorts) {
        if (svc.ignored) continue;
        const k = `${hostState.hostId}:${svc.port}`;
        if (!seenPortsRef.current.has(k)) {
          toast.show(`${t("detected.newPortToast")}: :${svc.port} ${svc.label}`, { variant: "info" });
        }
      }
    }
    seenPortsRef.current = currentKeys;
  }, [hostState, t, toast]);

  useEffect(() => {
    if (!localCtrl || isLocalHostView) return;
    const timer = setInterval(() => {
      void fetchLocalJson<PortalFullState>(localCtrl.port, "/portal-local/v1/state", {}, 1_000)
        .then((next) => setLocalCtrl((prev) => (prev ? { port: prev.port, state: next } : prev)))
        .catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [isLocalHostView, localCtrl?.port]);

  // Case A: viewing remote host (e.g. `Portal · develop`) -> sync bundle to Mac local daemon
  const lastPushedDigest = useRef("");
  useEffect(() => {
    if (!localCtrl || isLocalHostView || !hostState) return;
    let cancelled = false;
    void getBundle({})
      .then(async (bundle) => {
        if (cancelled) return;
        setRemoteBundle(bundle);
        const digest = JSON.stringify({
          hostId: bundle.hostId,
          directEndpoints: bundle.directEndpoints,
          routeId: bundle.routeId,
          ports: bundle.detectedPorts.map(
            (p) => `${p.port}:${p.label}:${p.defaultPath}:${p.autoForward ?? false}:${p.ignored ?? false}`,
          ),
        });
        if (digest === lastPushedDigest.current) return;
        lastPushedDigest.current = digest;
        const synced = await fetchLocalJson<{ state: PortalFullState; hosts: Array<{ id: string }> }>(
          localCtrl.port,
          "/portal-local/v1/hosts/sync",
          {
            method: "POST",
            body: JSON.stringify({ bundle }),
          },
          3_000,
        );
        if (!cancelled) {
          setLocalCtrl({ port: localCtrl.port, state: synced.state });
          if (synced.hosts[0]) {
            setSelectedHostRefId((cur) => cur || synced.hosts[0].id);
          }
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [getBundle, hostState?.detectedPorts, hostState?.directPort, isLocalHostView, localCtrl?.port]);

  // Auto-discover online peer hosts (sync Portal bundles on local host + track peers missing Portal for reverse 1-click install)
  useEffect(() => {
    let cancelled = false;
    const discoverPeers = async () => {
      const onlinePeers = hosts.filter(
        (h) => h.status === "online" && h.serverId !== host.id && h.serverId !== hostState?.paseoServerId,
      );
      if (onlinePeers.length === 0) {
        if (!cancelled) setMissingPortalPeers([]);
        return;
      }
      const pairedServerIdSet = new Set(pairedServerIdsKey ? pairedServerIdsKey.split(",") : []);
      const effectiveLocalCtrlState = localCtrlHostLabel
        ? { paseoServerId: localCtrlServerId || null, hostLabel: localCtrlHostLabel }
        : isLocalHostView && hostState
          ? { paseoServerId: hostState.paseoServerId, hostLabel: hostState.hostLabel }
          : null;
      const bundles: AutoConnectBundle[] = [];
      const wsMap: Record<string, WorkspaceIndex> = {};
      const missing: Array<{ serverId: string; label: string }> = [];
      for (const peer of onlinePeers) {
        try {
          const client = getPaseoClient(peer.serverId);
          const list = await client.workspaces.list();
          const idx = buildWorkspaceIndex(list.entries);
          if (idx) {
            wsMap[peer.serverId] = idx;
          }
          let hasDiscoveryMeta = false;
          for (const ws of list.entries) {
            const raw = ws.metadata?.[PORTAL_AUTO_DISCOVERY_METADATA_KEY];
            if (raw !== undefined && raw !== null) {
              hasDiscoveryMeta = true;
            }
            const parsed = AutoConnectBundleSchema.safeParse(raw);
            if (parsed.success) {
              bundles.push(parsed.data);
              hasDiscoveryMeta = true;
              break;
            }
          }
          if (!hasDiscoveryMeta) {
            const isLocalSelfPeer = isPeerRunningLocalController({
              peer: { serverId: peer.serverId, label: peer.label },
              localCtrlState: effectiveLocalCtrlState,
            });
            const alreadyPaired = pairedServerIdSet.has(peer.serverId);
            if (!isLocalSelfPeer && !alreadyPaired) {
              missing.push({ serverId: peer.serverId, label: peer.label });
            }
          }
        } catch {
          // Peer offline or inaccessible.
        }
      }
      if (!cancelled) {
        setMissingPortalPeers(missing);
        if (isLocalHostView) {
          setPeerWorkspaces(wsMap);
          if (bundles.length > 0) {
            try {
              const res = await syncBundles({ bundles });
              if (!cancelled) setHostState(res.state);
            } catch {
              // Ignore transient sync failures.
            }
          }
        }
      }
    };
    void discoverPeers();
    return () => {
      cancelled = true;
    };
  }, [
    host.id,
    hostState?.hostLabel,
    hostState?.paseoServerId,
    hosts,
    isLocalHostView,
    localCtrlHostLabel,
    localCtrlServerId,
    pairedServerIdsKey,
    peerScanNonce,
    syncBundles,
  ]);

  const handleInstallToUnconfiguredPeer = useCallback(
    async (peer: { serverId: string; label: string }) => {
      setPeerInstallState({ serverId: peer.serverId, stage: "bundling" });
      setPeerInstallError(null);
      setPeerInstallLogs([]);
      setShowPeerInstallLogs(false);
      try {
        await installPortalToPeerHost({
          targetServerId: peer.serverId,
          fetchBundle: () => fetchSelfBundle({}),
          onStage: (stage) => setPeerInstallState({ serverId: peer.serverId, stage }),
          onLog: (lines) => setPeerInstallLogs(lines),
        });
        toast.show(t("oneClick.installedToast").replace("{host}", peer.label), {
          variant: "success",
        });
        setMissingPortalPeers((prev) => prev.filter((p) => p.serverId !== peer.serverId));
        setPeerScanNonce((n) => n + 1);
      } catch (err) {
        const msg = formatErrorMessage(err);
        if (err instanceof PeerInstallError && err.logs.length > 0) {
          setPeerInstallLogs(err.logs);
        }
        setPeerInstallError(msg);
        setShowPeerInstallLogs(true);
        toast.error(`${t("oneClick.installFailed")}: ${msg}`);
      } finally {
        setPeerInstallState(null);
      }
    },
    [fetchSelfBundle, t, toast],
  );

  useEffect(() => {
    if (!controllerState) return;
    if (isLocalHostView) {
      const nextSelection = resolveLocalHostSelection({
        currentSelection: selectedHostRefId,
        pairedHosts: controllerState.pairedHosts,
      });
      if (nextSelection !== selectedHostRefId) {
        setSelectedHostRefId(nextSelection);
      }
    } else if (hostState) {
      const match = controllerState.pairedHosts.find((h) => h.hostId === hostState.hostId);
      if (match && match.id !== selectedHostRefId) {
        setSelectedHostRefId(match.id);
      }
    }
  }, [controllerState, hostState, isLocalHostView, selectedHostRefId]);

  // Automatic Paseo RPC binary bridge fallback
  useEffect(() => {
    if (isLocalHostView || !localCtrl || !hostState) {
      if (bridgeSession) setBridgeSession(null);
      return;
    }
    const targetHost = localCtrl.state.pairedHosts.find((h) => h.hostId === hostState.hostId);
    if (!targetHost) return;
    const hasActiveForward = localCtrl.state.forwards.some(
      (f) => f.hostRefId === targetHost.id && f.enabled,
    );
    if (
      hasActiveForward &&
      (targetHost.status === "reconnecting" || targetHost.status === "disconnected") &&
      targetHost.reconnectAttempt >= 2 &&
      Date.now() >= bridgeCooldownUntilRef.current &&
      !bridgeSession
    ) {
      const sessionId = `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      setBridgeSession({ hostRefId: targetHost.id, sessionId });
    } else if (
      targetHost.status === "connected" &&
      targetHost.activeTransport &&
      targetHost.activeTransport !== "paseo-rpc" &&
      bridgeSession
    ) {
      setBridgeSession(null);
    }
  }, [bridgeCooldownTick, bridgeSession, hostState, isLocalHostView, localCtrl]);

  const computeBuiltinWebTarget = useCallback(
    (
      port: number,
      path: string,
      opts?: { serverId?: string | null; cwd?: string; workspaceId?: string },
    ): BuiltinWebTarget | null =>
      resolveBuiltinWebTarget({
        port,
        path,
        hasOpenBrowser: Boolean(openBrowser),
        isLocalHostView,
        currentHostId: host.id,
        activeWorkspaceId,
        hostWorkspaceRefs,
        currentHostWorkspaces,
        peerWorkspaces,
        selectedHostRefId,
        pairedHosts: controllerState?.pairedHosts ?? [],
        opts,
      }),
    [
      activeWorkspaceId,
      controllerState?.pairedHosts,
      currentHostWorkspaces,
      host.id,
      hostWorkspaceRefs,
      isLocalHostView,
      openBrowser,
      peerWorkspaces,
      selectedHostRefId,
    ],
  );

  const handleOpenBuiltinTarget = useCallback(
    (target: BuiltinWebTarget | null) => {
      const res = invokeOpenBrowserSafely(openBrowser, target, t("forwards.builtinWebUnavailable"));
      if (!res.ok) {
        toast.error(res.message);
      }
    },
    [openBrowser, t, toast],
  );

  const handleOpenInBuiltinWeb = useCallback(
    (port: number, path: string, opts?: { serverId?: string | null; cwd?: string; workspaceId?: string }) => {
      const target = computeBuiltinWebTarget(port, path, opts);
      handleOpenBuiltinTarget(target);
    },
    [computeBuiltinWebTarget, handleOpenBuiltinTarget],
  );

  const handleOpenExternal = useCallback(
    async (url: string, opts?: { showUrlToast?: boolean }) => {
      try {
        await openExternalUrl(url);
        if (opts?.showUrlToast) {
          toast.show(`${t("forwards.openedInBrowser")}: ${url}`, { variant: "info" });
        }
      } catch (err) {
        toast.error(formatErrorMessage(err, t("detected.openFailed")));
      }
    },
    [t, toast],
  );

  const isLocalDirectSelected = isLocalHostView;

  const allDetectedItems = useMemo(
    () =>
      buildDetectedItems({
        isLocalHostView,
        selectedHostRefId,
        currentHostId: host.id,
        hostState,
        pairedHosts: controllerState?.pairedHosts ?? [],
        filterWorkspaceCwd,
      }),
    [controllerState?.pairedHosts, filterWorkspaceCwd, host.id, hostState, isLocalHostView, selectedHostRefId],
  );

  const visibleDetected = useMemo(
    () => allDetectedItems.filter((item) => !item.service.ignored),
    [allDetectedItems],
  );
  const ignoredDetected = useMemo(
    () => allDetectedItems.filter((item) => Boolean(item.service.ignored)),
    [allDetectedItems],
  );

  const faultMessage = useCallback(
    (code?: string, fallback?: string) => {
      switch (code) {
        case "HOST_UNPAIRED": return t("faults.HOST_UNPAIRED");
        case "AUTH_INVALID": return t("faults.AUTH_INVALID");
        case "AUTH_REVOKED": return t("faults.AUTH_REVOKED");
        case "PORT_NOT_AUTHORIZED": return t("faults.PORT_NOT_AUTHORIZED");
        case "RELAY_UNREACHABLE": return t("faults.RELAY_UNREACHABLE");
        case "REMOTE_OFFLINE": return t("faults.REMOTE_OFFLINE");
        case "REMOTE_SERVICE_UNAVAILABLE": return t("faults.REMOTE_SERVICE_UNAVAILABLE");
        case "CONNECTION_INTERRUPTED": return t("faults.CONNECTION_INTERRUPTED");
        case "PROTOCOL_UNSUPPORTED": return t("faults.PROTOCOL_UNSUPPORTED");
        case "LOCAL_ORIGIN_REJECTED": return t("faults.LOCAL_ORIGIN_REJECTED");
        case "INVALID_STATIC_ROOT": return t("faults.INVALID_STATIC_ROOT");
        default: return fallback ?? code ?? "";
      }
    },
    [t],
  );

  const transportLabel = useCallback(
    (kind: TransportKind | null | undefined) => {
      if (!kind) return "";
      switch (kind) {
        case "direct": return t("transport.direct");
        case "ssh": return t("transport.ssh");
        case "relay": return t("transport.relay");
        case "paseo-rpc": return t("transport.paseo-rpc");
      }
    },
    [t],
  );

  const statusText = useCallback(
    (fwd: ForwardEntryState) => {
      switch (fwd.status) {
        case "active": return t("forwards.statusActive");
        case "starting": return t("forwards.statusStarting");
        case "reconnecting": return t("forwards.statusReconnecting");
        case "error": return t("forwards.statusError");
        default: return t("forwards.statusStopped");
      }
    },
    [t],
  );

  const openViaLocalController = useCallback(
    async (
      ctrl: { port: number; state: PortalFullState },
      input: { hostRefId?: string; port: number; path: string; name?: string },
    ) => {
      const bundle = remoteBundle ?? (await getBundle({}));
      setRemoteBundle(bundle);
      const result = await fetchLocalJson<{
        forward: ForwardEntryState;
        launchUrl: string | null;
        displayUrl: string | null;
        state: PortalFullState;
      }>(
        ctrl.port,
        "/portal-local/v1/forwards/open",
        {
          method: "POST",
          body: JSON.stringify({
            bundle,
            hostRefId: input.hostRefId || undefined,
            remotePort: input.port,
            path: input.path,
            name: input.name,
            preferredLocalPort: 0,
            visibility: "private",
          }),
        },
        10_000,
      );
      setLocalCtrl({ port: ctrl.port, state: result.state });
      setSelectedHostRefId(result.forward.hostRefId);
      if (result.launchUrl) {
        await handleOpenExternal(result.launchUrl, { showUrlToast: true });
      }
    },
    [getBundle, handleOpenExternal, remoteBundle],
  );

  const openInEnhancedWeb = useCallback(
    (port: number, rawPath?: string, title?: string) => {
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        toast.error(t("quick.invalidPort"));
        return;
      }
      const cleanPath = normalizeLocalPath(rawPath);
      const tabId = `tab_${port}`;
      setWebTabs((prev) => {
        const existing = prev.find((tab) => tab.id === tabId);
        if (existing) {
          return prev.map((tab) =>
            tab.id === tabId ? { ...tab, path: cleanPath, title: title ?? tab.title } : tab,
          );
        }
        return [...prev, { id: tabId, port, path: cleanPath, title }];
      });
      setActiveWebTabId(tabId);
      setViewMode("web");
    },
    [t, toast],
  );

  const handleCloseWebTab = useCallback((id: string) => {
    setWebTabs((prev) => {
      const next = prev.filter((tab) => tab.id !== id);
      if (next.length === 0) {
        setActiveWebTabId(null);
        setViewMode("ports");
      } else {
        setActiveWebTabId((cur) => (cur === id ? next[next.length - 1].id : cur));
      }
      return next;
    });
  }, []);

  const handleWebPageLoaded = useCallback((info: { port: number; path: string; title: string }) => {
    const tabId = `tab_${info.port}`;
    setWebTabs((prev) =>
      prev.map((tab) => (tab.id === tabId ? { ...tab, title: info.title } : tab)),
    );
  }, []);

  const handleOpen = useCallback(
    async (override?: {
      hostRefId?: string;
      port: number;
      path: string;
      name?: string;
      loadingKey?: string;
      localOnly?: boolean;
    }) => {
      const port = override?.port ?? Number(portText.trim());
      const path = normalizeLocalPath(override?.path ?? pathText);
      const name = override?.name;
      const key = override?.loadingKey ?? "quick";

      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        toast.error(t("quick.invalidPort"));
        return;
      }

      const useLocalDirect =
        override?.localOnly ||
        override?.hostRefId === LOCAL_HOST_SELECTOR ||
        (isLocalHostView && !override?.hostRefId);

      if (useLocalDirect) {
        setOpeningKey(key);
        try {
          const directUrl = `http://127.0.0.1:${port}${path}`;
          await handleOpenExternal(directUrl, { showUrlToast: true });
        } finally {
          setOpeningKey((cur) => (cur === key ? null : cur));
        }
        return;
      }

      setOpeningKey(key);
      try {
        if (isLocalHostView) {
          const targetHostId = override?.hostRefId;
          if (!targetHostId || targetHostId === LOCAL_HOST_SELECTOR) {
            toast.error(t("quick.noRemoteHost"));
            return;
          }
          const result = await openForwardRpc({
            hostRefId: targetHostId,
            remotePort: port,
            path,
            name,
            preferredLocalPort: 0,
            visibility: "private",
          });
          setHostState(result.state);
          if (result.launchUrl && (override || (result.state.settings.defaultAutoOpen ?? true))) {
            await handleOpenExternal(result.launchUrl, { showUrlToast: true });
          } else if (result.displayUrl) {
            toast.show(`${t("forwards.openedInBrowser")}: ${result.displayUrl}`, { variant: "info" });
          }
        } else if (localCtrl) {
          await openViaLocalController(localCtrl, {
            hostRefId: override?.hostRefId ?? currentRemotePairedHost?.id ?? undefined,
            port,
            path,
            name,
          });
        } else {
          openInEnhancedWeb(port, path, name);
        }
      } catch (err) {
        toast.error(formatErrorMessage(err));
      } finally {
        setOpeningKey((cur) => (cur === key ? null : cur));
      }
    },
    [
      currentRemotePairedHost?.id,
      handleOpenExternal,
      isLocalHostView,
      localCtrl,
      openForwardRpc,
      openInEnhancedWeb,
      openViaLocalController,
      pathText,
      portText,
      t,
      toast,
    ],
  );

  const handleSmartExternalBrowser = useCallback(
    async (input: {
      port: number;
      path: string;
      label?: string;
      bindScope?: "loopback" | "network";
      hostRefId?: string;
      serverId?: string | null;
      cwd?: string;
      workspaceId?: string;
      localOnly?: boolean;
      loadingKey?: string;
      existingOpenUrl?: string | null;
    }) => {
      if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
        toast.error(t("quick.invalidPort"));
        return;
      }
      const cleanPath = normalizeLocalPath(input.path);
      const key = input.loadingKey ?? `ext:${input.port}`;
      const useLocalDirect =
        input.localOnly ||
        input.hostRefId === LOCAL_HOST_SELECTOR ||
        (isLocalHostView && !input.hostRefId);

      if (useLocalDirect) {
        setOpeningKey(key);
        try {
          await handleOpenExternal(`http://127.0.0.1:${input.port}${cleanPath}`, {
            showUrlToast: true,
          });
        } finally {
          setOpeningKey((cur) => (cur === key ? null : cur));
        }
        return;
      }

      if (input.existingOpenUrl && (isLocalHostView || localCtrl)) {
        await handleOpenExternal(input.existingOpenUrl, { showUrlToast: true });
        return;
      }

      if (isLocalHostView || localCtrl) {
        await handleOpen({
          hostRefId: input.hostRefId ?? (!isLocalHostView ? currentRemotePairedHost?.id : undefined),
          port: input.port,
          path: cleanPath,
          name: input.label,
          loadingKey: key,
        });
        return;
      }

      setOpeningKey(key);
      try {
        const found = await checkLocal();
        if (found) {
          await openViaLocalController(found, {
            hostRefId: input.hostRefId ?? currentRemotePairedHost?.id ?? undefined,
            port: input.port,
            path: cleanPath,
            name: input.label,
          });
        } else {
          setExtModalTarget({
            port: input.port,
            path: cleanPath,
            label: input.label,
            bindScope: input.bindScope,
          });
          setExtModalContext({
            hostRefId: input.hostRefId ?? currentRemotePairedHost?.id ?? undefined,
            serverId: input.serverId,
            cwd: input.cwd,
            workspaceId: input.workspaceId,
          });
          setExtModalOpen(true);
        }
      } catch (err) {
        toast.error(formatErrorMessage(err));
      } finally {
        setOpeningKey((cur) => (cur === key ? null : cur));
      }
    },
    [
      checkLocal,
      currentRemotePairedHost?.id,
      handleOpen,
      handleOpenExternal,
      isLocalHostView,
      localCtrl,
      openViaLocalController,
      t,
      toast,
    ],
  );

  const handleExtModalDetected = useCallback(
    async (found: { port: number; state: PortalFullState }) => {
      setLocalCtrl(found);
      if (extModalTarget) {
        try {
          await openViaLocalController(found, {
            hostRefId: extModalContext?.hostRefId,
            port: extModalTarget.port,
            path: extModalTarget.path,
            name: extModalTarget.label,
          });
        } catch (err) {
          toast.error(formatErrorMessage(err));
        }
      }
    },
    [extModalContext, extModalTarget, openViaLocalController, toast],
  );

  const handleModeModalDetected = useCallback(
    (found: { port: number; state: PortalFullState }) => {
      setLocalCtrl(found);
    },
    [],
  );

  const handleToggleVisibility = useCallback(
    async (fwd: ForwardEntryState) => {
      const nextVis: PortVisibility = fwd.visibility === "lan" ? "private" : "lan";
      const key = `vis:${fwd.id}`;
      setActionKey(key);
      try {
        if (isLocalHostView) {
          const res = await updateForwardRpc({ id: fwd.id, visibility: nextVis });
          setHostState(res.state);
          toast.show(
            nextVis === "lan" ? t("forwards.visibilityLanToast") : t("forwards.visibilityPrivateToast"),
            { variant: "success" },
          );
        } else if (localCtrl) {
          const res = await fetchLocalJson<{ state: PortalFullState }>(
            localCtrl.port,
            "/portal-local/v1/forwards/update",
            { method: "POST", body: JSON.stringify({ id: fwd.id, visibility: nextVis }) },
            5_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: res.state });
          toast.show(
            nextVis === "lan" ? t("forwards.visibilityLanToast") : t("forwards.visibilityPrivateToast"),
            { variant: "success" },
          );
        } else {
          toast.error(t("banner.installMacHint"));
        }
      } catch (err) {
        toast.error(formatErrorMessage(err));
      } finally {
        setActionKey((cur) => (cur === key ? null : cur));
      }
    },
    [isLocalHostView, localCtrl, t, toast, updateForwardRpc],
  );

  const handleSetPortAttr = useCallback(
    async (input: {
      hostKey: string;
      port: number;
      label?: string | null;
      defaultPath?: string | null;
      autoForward?: boolean;
      ignored?: boolean;
    }): Promise<boolean> => {
      const key = `attr:${input.hostKey}:${input.port}`;
      setActionKey(key);
      try {
        const next = await setPortAttributeRpc(input);
        setHostState(next);
        if (!isLocalHostView && localCtrl) {
          lastPushedDigest.current = "";
          const synced = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/ports/set-attribute",
            { method: "POST", body: JSON.stringify(input) },
            3_000,
          ).catch(() => null);
          if (synced) setLocalCtrl({ port: localCtrl.port, state: synced });
        }
        return true;
      } catch (err) {
        toast.error(formatErrorMessage(err));
        return false;
      } finally {
        setActionKey((cur) => (cur === key ? null : cur));
      }
    },
    [isLocalHostView, localCtrl, setPortAttributeRpc, toast],
  );

  const handleToggleAutoForwardNew = useCallback(async () => {
    const targetState = controllerState ?? hostState;
    if (!targetState) return;
    const nextVal = !Boolean(targetState.settings.autoForwardNewPorts);
    setTogglingAutoForward(true);
    try {
      const updated = await updateSettingsRpc({ autoForwardNewPorts: nextVal });
      setHostState(updated);

      if (!isLocalHostView && localCtrl) {
        try {
          const rawLocal = await fetchLocalJson<PortalFullState | { state: PortalFullState }>(
            localCtrl.port,
            "/portal-local/v1/settings/update",
            {
              method: "POST",
              body: JSON.stringify({ autoForwardNewPorts: nextVal }),
            },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: unwrapLocalState(rawLocal) });
          toast.show(
            nextVal ? t("quick.autoForwardToastOn") : t("quick.autoForwardToastOff"),
            { variant: "success" },
          );
        } catch {
          toast.show(t("quick.autoForwardLocalFallback"), { variant: "warning" });
        }
      } else {
        toast.show(
          nextVal ? t("quick.autoForwardToastOn") : t("quick.autoForwardToastOff"),
          { variant: "success" },
        );
      }
    } catch (err) {
      toast.error(formatErrorMessage(err));
    } finally {
      setTogglingAutoForward(false);
    }
  }, [controllerState, hostState, isLocalHostView, localCtrl, t, toast, updateSettingsRpc]);

  const openEditModal = useCallback((target: EditTarget) => {
    setEditTarget(target);
    setEditLabel(target.label);
    setEditPath(target.defaultPath);
    setEditLocalPort(String(target.preferredLocalPort || 0));
    setEditAutoForward(target.autoForward);
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editTarget) return;
    const cleanPath = normalizeLocalPath(editPath);
    const trimmedLocalPort = editLocalPort.trim();
    const parsedLocalPort = trimmedLocalPort === "" ? 0 : Number(trimmedLocalPort);
    if (!Number.isInteger(parsedLocalPort) || parsedLocalPort < 0 || parsedLocalPort > 65535) {
      toast.error(t("editModal.invalidLocalPort"));
      return;
    }

    setBusy(true);
    try {
      const ok = await handleSetPortAttr({
        hostKey: editTarget.hostKey,
        port: editTarget.port,
        label: editLabel.trim() || null,
        defaultPath: cleanPath,
        autoForward: editAutoForward,
      });
      if (!ok) return;

      if (editTarget.forwardId) {
        if (isLocalHostView) {
          const res = await updateForwardRpc({
            id: editTarget.forwardId,
            name: editLabel.trim() || undefined,
            path: cleanPath,
            preferredLocalPort: parsedLocalPort,
          });
          setHostState(res.state);
        } else if (localCtrl) {
          const res = await fetchLocalJson<{ state: PortalFullState }>(
            localCtrl.port,
            "/portal-local/v1/forwards/update",
            {
              method: "POST",
              body: JSON.stringify({
                id: editTarget.forwardId,
                name: editLabel.trim() || undefined,
                path: cleanPath,
                preferredLocalPort: parsedLocalPort,
              }),
            },
            5_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: res.state });
        } else {
          toast.error(t("banner.installMacHint"));
          return;
        }
      }
      setEditTarget(null);
      toast.show(t("editModal.savedToast"), { variant: "success" });
    } catch (err) {
      toast.error(formatErrorMessage(err));
    } finally {
      setBusy(false);
    }
  }, [editAutoForward, editLabel, editLocalPort, editPath, editTarget, handleSetPortAttr, isLocalHostView, localCtrl, t, toast, updateForwardRpc]);

  const handleStop = useCallback(
    async (id: string) => {
      const key = `stop:${id}`;
      setActionKey(key);
      try {
        if (isLocalHostView) {
          setHostState(await stopForwardRpc({ id }));
          toast.show(t("forwards.stoppedToast"), { variant: "info" });
        } else if (localCtrl) {
          const next = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/forwards/stop",
            { method: "POST", body: JSON.stringify({ id }) },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: next });
          toast.show(t("forwards.stoppedToast"), { variant: "info" });
        } else {
          toast.error(t("banner.installMacHint"));
        }
      } catch (err) {
        toast.error(formatErrorMessage(err));
      } finally {
        setActionKey((cur) => (cur === key ? null : cur));
      }
    },
    [isLocalHostView, localCtrl, stopForwardRpc, t, toast],
  );

  const handleRemove = useCallback(
    async (id: string) => {
      const key = `rm:${id}`;
      setActionKey(key);
      try {
        if (isLocalHostView) {
          setHostState(await removeForwardRpc({ id }));
          toast.show(t("forwards.removedToast"), { variant: "info" });
        } else if (localCtrl) {
          const next = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/forwards/remove",
            { method: "POST", body: JSON.stringify({ id }) },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: next });
          toast.show(t("forwards.removedToast"), { variant: "info" });
        } else {
          toast.error(t("banner.installMacHint"));
        }
      } catch (err) {
        toast.error(formatErrorMessage(err));
      } finally {
        setActionKey((cur) => (cur === key ? null : cur));
      }
    },
    [isLocalHostView, localCtrl, removeForwardRpc, t, toast],
  );

  const handleReconnect = useCallback(
    async (hostRefId: string) => {
      const key = `reconn:${hostRefId}`;
      setActionKey(key);
      try {
        if (isLocalHostView) {
          setHostState(await reconnectHostRpc({ hostRefId }));
          toast.show(t("forwards.reconnectingToast"), { variant: "info" });
        } else if (localCtrl) {
          const next = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/hosts/reconnect",
            { method: "POST", body: JSON.stringify({ hostRefId }) },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: next });
          toast.show(t("forwards.reconnectingToast"), { variant: "info" });
        } else {
          toast.error(t("banner.installMacHint"));
        }
      } catch (err) {
        toast.error(formatErrorMessage(err));
      } finally {
        setActionKey((cur) => (cur === key ? null : cur));
      }
    },
    [isLocalHostView, localCtrl, reconnectHostRpc, t, toast],
  );

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    try {
      const next = await scanPorts({});
      setHostState(next);
      await refreshCurrentHostWorkspaces();
      if (!isLocalHostView) {
        lastPushedDigest.current = "";
        await checkLocal();
      }
      toast.show(t("quick.refreshed"), { variant: "success" });
    } catch (err) {
      toast.error(formatErrorMessage(err));
    } finally {
      setRefreshing(false);
    }
  }, [checkLocal, isLocalHostView, refreshCurrentHostWorkspaces, scanPorts, t, toast]);

  const handleBridgeClosed = useCallback(() => {
    bridgeCooldownUntilRef.current = Date.now() + 12_000;
    setBridgeSession(null);
    if (bridgeCooldownTimerRef.current) {
      clearTimeout(bridgeCooldownTimerRef.current);
    }
    bridgeCooldownTimerRef.current = setTimeout(() => {
      bridgeCooldownTimerRef.current = null;
      setBridgeCooldownTick((n) => n + 1);
    }, 12_100);
  }, []);

  const localNeedsUpgrade = Boolean(
    !isLocalHostView &&
      localCtrl &&
      hostState &&
      localCtrl.state.version !== hostState.version,
  );

  const localUpgradePeer = useMemo(() => {
    if (!localNeedsUpgrade || !localCtrl) return null;
    const online = hosts.filter((h) => h.status === "online" && h.serverId !== host.id);
    const exact = online.find((h) =>
      isPeerRunningLocalController({
        peer: { serverId: h.serverId, label: h.label },
        localCtrlState: localCtrl.state,
      }),
    );
    if (exact) {
      return { serverId: exact.serverId, label: exact.label };
    }
    const primary = classifyLocalClientCandidates({
      clientPlatform: detectClientPlatform(),
      peers: online.map((h) => ({ serverId: h.serverId, label: h.label })),
    }).primary[0];
    if (primary) {
      return { serverId: primary.serverId, label: primary.label };
    }
    return null;
  }, [host.id, hosts, localCtrl, localNeedsUpgrade]);

  const handleUpgradeLocalController = useCallback(async () => {
    if (!localUpgradePeer || !hostState) return;
    setLocalUpgradeStage("bundling");
    setLocalUpgradeError(null);
    setLocalUpgradeLogs([]);
    setShowLocalUpgradeLogs(false);
    try {
      await installPortalToPeerHost({
        targetServerId: localUpgradePeer.serverId,
        fetchBundle: () => fetchSelfBundle({}),
        onStage: (stage) => setLocalUpgradeStage(stage),
        onLog: (lines) => setLocalUpgradeLogs(lines),
      });

      const deadline = Date.now() + 12_000;
      let latestFound: { port: number; state: PortalFullState } | null = null;
      while (Date.now() < deadline) {
        const found = await discoverLocalControllerQuick(400);
        if (found) {
          latestFound = found;
          if (found.state.version === hostState.version) break;
        }
        await new Promise((resolve) => setTimeout(resolve, 400));
      }

      if (latestFound) {
        setLocalCtrl(latestFound);
        lastPushedDigest.current = "";
        if (remoteBundle) {
          try {
            const synced = await fetchLocalJson<{ state: PortalFullState; hosts: Array<{ id: string }> }>(
              latestFound.port,
              "/portal-local/v1/hosts/sync",
              {
                method: "POST",
                body: JSON.stringify({ bundle: remoteBundle }),
              },
              3_000,
            );
            setLocalCtrl({ port: latestFound.port, state: synced.state });
            const targetHostRefId = synced.hosts[0]?.id;
            if (targetHostRefId) {
              const reconnected = await fetchLocalJson<PortalFullState>(
                latestFound.port,
                "/portal-local/v1/hosts/reconnect",
                {
                  method: "POST",
                  body: JSON.stringify({ hostRefId: targetHostRefId }),
                },
                3_000,
              );
              setLocalCtrl({ port: latestFound.port, state: reconnected });
            }
          } catch {
            // Sync/reconnect will retry automatically on the next poll tick.
          }
        }
        if (latestFound.state.version === hostState.version) {
          setLocalUpgradeLogs([]);
          setShowLocalUpgradeLogs(false);
        }
        toast.show(
          t("oneClick.upgradedToast")
            .replace("{host}", localUpgradePeer.label)
            .replace("{version}", latestFound.state.version),
          { variant: "success" },
        );
      } else {
        toast.show(
          t("oneClick.upgradedToast")
            .replace("{host}", localUpgradePeer.label)
            .replace("{version}", hostState.version),
          { variant: "success" },
        );
      }
      setPeerScanNonce((n) => n + 1);
    } catch (err) {
      const msg = formatErrorMessage(err);
      if (err instanceof PeerInstallError && err.logs.length > 0) {
        setLocalUpgradeLogs(err.logs);
      }
      setLocalUpgradeError(msg);
      setShowLocalUpgradeLogs(true);
      toast.error(`${t("oneClick.installFailed")}: ${msg}`);
    } finally {
      setLocalUpgradeStage(null);
    }
  }, [fetchSelfBundle, hostState, localUpgradePeer, remoteBundle, t, toast]);

  const handleCopy = useCallback(
    async (text: string, msg: string) => {
      try {
        await copyText(text);
        toast.show(msg, { variant: "success" });
      } catch (err) {
        toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
      }
    },
    [t, toast],
  );

  const styles = useMemo(
    () => ({
      root: { flex: 1, backgroundColor: colors.surface0 },
      content: { padding: compactHeader || layout.compact ? 12 : 20, gap: 14 },
      card: {
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        padding: compactHeader || layout.compact ? 10 : 14,
        gap: 10,
      },
      row: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      input: {
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        color: colors.foreground,
        fontSize: 13,
        minWidth: 90,
      },
      badge: {
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: 4,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      codeBox: {
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 8,
      },
      title: { color: colors.foreground, fontSize: compactHeader ? 15 : 18, fontWeight: "700" as const },
      sectionTitle: { color: colors.foreground, fontSize: 13, fontWeight: "600" as const },
      muted: { color: colors.foregroundMuted, fontSize: 11 },
    }),
    [colors, compactHeader, layout.compact],
  );

  const handleQuickPreview = useCallback(() => {
    const p = Number(portText.trim());
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      toast.error(t("quick.invalidPort"));
      return;
    }
    openInEnhancedWeb(p, normalizeLocalPath(pathText));
  }, [openInEnhancedWeb, pathText, portText, t, toast]);

  const activeForwards = useMemo(
    () =>
      filterForwardsForHostView({
        isLocalHostView,
        currentRemotePairedHostId: currentRemotePairedHost?.id ?? null,
        forwards: controllerState?.forwards ?? [],
      }),
    [controllerState?.forwards, currentRemotePairedHost?.id, isLocalHostView],
  );
  const visibleMissingPeers = useMemo(() => {
    const dismissedSet = new Set(dismissedPeerIds);
    const pairedSet = new Set(pairedServerIdsKey ? pairedServerIdsKey.split(",") : []);
    const effectiveLocalCtrlState = localCtrlHostLabel
      ? { paseoServerId: localCtrlServerId || null, hostLabel: localCtrlHostLabel }
      : isLocalHostView && hostState
        ? { paseoServerId: hostState.paseoServerId, hostLabel: hostState.hostLabel }
        : null;
    return missingPortalPeers.filter((peer) => {
      if (dismissedSet.has(peer.serverId)) return false;
      if (pairedSet.has(peer.serverId)) return false;
      if (
        isPeerRunningLocalController({
          peer,
          localCtrlState: effectiveLocalCtrlState,
        })
      ) {
        return false;
      }
      return true;
    });
  }, [
    dismissedPeerIds,
    hostState,
    isLocalHostView,
    localCtrlHostLabel,
    localCtrlServerId,
    missingPortalPeers,
    pairedServerIdsKey,
  ]);
  const showUnconfiguredPeersCard =
    visibleMissingPeers.length > 0 || Boolean(peerInstallError) || peerInstallLogs.length > 0;
  const autoForwardOn = Boolean((controllerState ?? hostState)?.settings.autoForwardNewPorts);
  const canForwardExternally = isLocalHostView || Boolean(localCtrl);
  const modePillLabel = isLocalHostView
    ? t("header.modeLocal")
    : canForwardExternally
      ? t("header.modeConnected")
      : t("header.modePreview");
  const modeModalA11yLabel = isLocalHostView
    ? t("modeModal.titleLocal")
    : canForwardExternally
      ? t("modeModal.titleConnected")
      : t("modeModal.titlePreview");
  const activeWebTab = webTabs.find((tab) => tab.id === activeWebTabId) ?? webTabs[0] ?? null;
  const hostTailscaleIp = getTailscaleIp(hostState);
  const extBuiltinTarget = extModalTarget
    ? computeBuiltinWebTarget(extModalTarget.port, extModalTarget.path, {
        serverId: extModalContext?.serverId,
        cwd: extModalContext?.cwd,
        workspaceId: extModalContext?.workspaceId,
      })
    : null;

  const renderTelemetry = (fwd: ForwardEntryState) => {
    const parts: string[] = [];
    if (fwd.activeTransport) parts.push(transportLabel(fwd.activeTransport));
    if (fwd.lastHttpStatus) parts.push(`HTTP ${fwd.lastHttpStatus}`);
    if (fwd.lastLatencyMs !== null && fwd.lastLatencyMs !== undefined) parts.push(`${fwd.lastLatencyMs}ms`);
    if (fwd.activeWebSockets > 0) parts.push(`WS ${fwd.activeWebSockets}`);
    if (fwd.activeStreams > 0) parts.push(`REQ ${fwd.activeStreams}`);
    const totalBytes = fwd.bytesIn + fwd.bytesOut;
    if (totalBytes > 0) parts.push(formatBytes(totalBytes));
    return parts.join(" · ");
  };

  if (viewMode === "web" && activeWebTab) {
    return (
      <View style={styles.root}>
        {bridgeSession && localCtrl ? (
          <RpcBridgeRelay
            localControllerPort={localCtrl.port}
            hostRefId={bridgeSession.hostRefId}
            sessionId={bridgeSession.sessionId}
            onClosed={handleBridgeClosed}
          />
        ) : null}
        <PortalWebViewer
          theme={theme}
          tabs={webTabs}
          activeTabId={activeWebTab.id}
          onSelectTab={(id) => setActiveWebTabId(id)}
          onCloseTab={handleCloseWebTab}
          onBackToPorts={() => setViewMode("ports")}
          onOpenBeside={onOpenWebBeside}
          port={activeWebTab.port}
          initialPath={activeWebTab.path}
          initialTitle={activeWebTab.title}
          onPageLoaded={handleWebPageLoaded}
          compact={compactHeader || layout.compact}
        />
      </View>
    );
  }

  return (
    <View style={styles.root}>
      {bridgeSession && localCtrl ? (
        <RpcBridgeRelay
          localControllerPort={localCtrl.port}
          hostRefId={bridgeSession.hostRefId}
          sessionId={bridgeSession.sessionId}
          onClosed={handleBridgeClosed}
        />
      ) : null}

      {/* Smart External Browser modal */}
      <ExternalBrowserModal
        open={extModalOpen}
        onOpenChange={(open) => {
          setExtModalOpen(open);
          if (!open) {
            setExtModalTarget(null);
            setExtModalContext(null);
          }
        }}
        target={extModalTarget}
        hostLabel={host.label}
        currentHostId={host.id}
        tailscaleIp={hostTailscaleIp}
        theme={theme}
        onDetectedLocalController={handleExtModalDetected}
        onOpenPreview={(tgt) => openInEnhancedWeb(tgt.port, tgt.path, tgt.label)}
        onOpenDesktopTab={
          extBuiltinTarget ? () => handleOpenBuiltinTarget(extBuiltinTarget) : undefined
        }
      />

      {/* Connection Mode status modal */}
      <ConnectionModeModal
        open={modeModalOpen}
        onOpenChange={setModeModalOpen}
        connected={canForwardExternally}
        isLocalSelf={isLocalHostView}
        connectedRemoteCount={controllerState?.pairedHosts.length ?? 0}
        hostLabel={host.label}
        currentHostId={host.id}
        localLabel={
          isLocalHostView
            ? localCtrl
              ? `${hostState?.hostLabel ?? host.label} (:${localCtrl.port})`
              : (hostState?.hostLabel ?? host.label)
            : localCtrl
              ? `${localCtrl.state.hostLabel} (:${localCtrl.port})`
              : null
        }
        activeTransportLabel={
          !isLocalHostView && currentRemotePairedHost?.activeTransport
            ? transportLabel(currentRemotePairedHost.activeTransport)
            : null
        }
        tailscaleIp={hostTailscaleIp}
        theme={theme}
        onDetectedLocalController={handleModeModalDetected}
      />

      {/* Edit port modal */}
      <Modal
        title={t("editModal.title")}
        open={editTarget !== null}
        onOpenChange={(open) => {
          if (!open) setEditTarget(null);
        }}
      >
        <Modal.Content>
          <View style={{ gap: 10 }}>
            <Text style={styles.sectionTitle}>{t("editModal.label")}</Text>
            <TextInput
              style={[styles.input, { width: "100%" }]}
              value={editLabel}
              onChangeText={setEditLabel}
              placeholder={t("editModal.labelPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
            />
            <Text style={styles.sectionTitle}>{t("editModal.path")}</Text>
            <TextInput
              style={[styles.input, { width: "100%" }]}
              value={editPath}
              onChangeText={setEditPath}
              placeholder={t("editModal.pathPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
            />
            <Text style={styles.sectionTitle}>{t("editModal.localPort")}</Text>
            <TextInput
              style={[styles.input, { width: "100%" }]}
              value={editLocalPort}
              onChangeText={setEditLocalPort}
              placeholder={t("editModal.localPortPlaceholder")}
              placeholderTextColor={colors.foregroundMuted}
              keyboardType="number-pad"
            />
            <View style={styles.row}>
              <ActionButton
                label={`${t("editModal.autoForward")}: ${editAutoForward ? "ON" : "OFF"}`}
                primary={editAutoForward}
                onPress={() => setEditAutoForward((v) => !v)}
                colors={colors}
              />
            </View>
            <View style={[styles.row, { justifyContent: "flex-end", marginTop: 8 }]}>
              <ActionButton
                label={t("editModal.cancel")}
                disabled={busy}
                onPress={() => setEditTarget(null)}
                colors={colors}
              />
              <ActionButton
                label={t("editModal.save")}
                loading={busy}
                loadingLabel={t("settings.saving")}
                primary
                onPress={() => void handleSaveEdit()}
                colors={colors}
              />
            </View>
          </View>
        </Modal.Content>
      </Modal>

      <ScrollView contentContainerStyle={styles.content}>
        {/* Header */}
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
            <Icon name="Waypoints" size={compactHeader ? 16 : 20} color={colors.accent} />
            <Text style={styles.title}>{compactHeader ? t("nav.panelTitle") : t("nav.title")}</Text>
            <View
              style={{
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: 999,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface1,
                maxWidth: 220,
              }}
            >
              <Text numberOfLines={1} style={[styles.muted, { fontWeight: "600" }]}>
                {host.label}
              </Text>
            </View>
          </View>
          <View style={styles.row}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={modeModalA11yLabel}
              onPress={() => setModeModalOpen(true)}
              style={(pressState) => {
                const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                return {
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 999,
                  borderWidth: 1,
                  borderColor: canForwardExternally
                    ? colors.statusSuccess
                    : hovered
                      ? colors.accent
                      : colors.border,
                  backgroundColor: colors.surface1,
                  opacity: pressed ? 0.72 : hovered ? 0.94 : 1,
                  ...({ cursor: "pointer" } as ViewStyle),
                };
              }}
            >
              <View
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: canForwardExternally ? colors.statusSuccess : colors.accent,
                }}
              />
              <Text
                style={{
                  color: canForwardExternally ? colors.statusSuccess : colors.foregroundMuted,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {modePillLabel}
              </Text>
            </Pressable>
            {webTabs.length > 0 ? (
              <ActionButton
                label={`${t("quick.backToWeb")} (${webTabs.length})`}
                soft
                subtle
                onPress={() => setViewMode("web")}
                colors={colors}
              />
            ) : null}
            {canForwardExternally ? (
              <ActionButton
                label={autoForwardOn ? t("quick.autoForwardOn") : t("quick.autoForwardOff")}
                loading={togglingAutoForward}
                loadingLabel={t("settings.saving")}
                soft={autoForwardOn}
                subtle
                onPress={() => void handleToggleAutoForwardNew()}
                colors={colors}
              />
            ) : null}
            <ActionButton
              label={t("quick.refresh")}
              iconName="RefreshCw"
              loading={refreshing}
              loadingLabel={t("viewer.loadingShort")}
              subtle
              onPress={() => void handleRefresh()}
              colors={colors}
            />
          </View>
        </View>

        {/* Local controller upgrade banner when remote and local Portal versions differ */}
        {(localNeedsUpgrade && localCtrl && hostState) || localUpgradeError || localUpgradeLogs.length > 0 ? (
          <View
            style={[
              styles.card,
              {
                borderColor: localUpgradeError ? colors.statusDanger : colors.statusWarning,
              },
            ]}
          >
            {localNeedsUpgrade && localCtrl && hostState ? (
              <View style={{ gap: 8 }}>
                <View style={{ gap: 2 }}>
                  <Text style={styles.sectionTitle}>
                    {t("oneClick.upgradeLocalTitle")
                      .replace("{local}", localCtrl.state.version)
                      .replace("{remote}", hostState.version)}
                  </Text>
                  <Text style={styles.muted}>{t("oneClick.upgradeLocalHint")}</Text>
                </View>
                {localUpgradePeer ? (
                  <View style={styles.row}>
                    <ActionButton
                      label={t("oneClick.upgradeLocalBtn")
                        .replace("{host}", localUpgradePeer.label)
                        .replace("{remote}", hostState.version)}
                      loading={Boolean(localUpgradeStage)}
                      loadingLabel={
                        localUpgradeStage === "bundling"
                          ? t("oneClick.stageBundling")
                          : localUpgradeStage === "connecting"
                            ? t("oneClick.stageConnecting").replace("{host}", localUpgradePeer.label)
                            : localUpgradeStage === "transferring"
                              ? t("oneClick.stageTransferring").replace("{host}", localUpgradePeer.label)
                              : t("oneClick.stageActivating").replace("{host}", localUpgradePeer.label)
                      }
                      primary
                      onPress={() => void handleUpgradeLocalController()}
                      colors={colors}
                    />
                  </View>
                ) : null}
              </View>
            ) : null}
            <InstallLogViewer
              colors={colors}
              logs={localUpgradeLogs}
              error={localUpgradeError}
              expanded={showLocalUpgradeLogs}
              onToggleExpanded={() => setShowLocalUpgradeLogs((v) => !v)}
            />
          </View>
        ) : null}

        {/* Quick open unified omnibox */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>{t("quick.title")}</Text>
          <View style={styles.row}>
            <View
              style={{
                flex: 1,
                minWidth: 210,
                flexDirection: "row",
                alignItems: "center",
                borderRadius: 8,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                overflow: "hidden",
              }}
            >
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 12,
                  fontFamily: "monospace",
                  paddingLeft: 10,
                }}
              >
                :
              </Text>
              <TextInput
                style={{
                  width: 82,
                  paddingHorizontal: 4,
                  paddingVertical: 7,
                  color: colors.accent,
                  fontSize: 13,
                  fontWeight: "700",
                  fontFamily: "monospace",
                  fontVariant: ["tabular-nums"],
                }}
                value={portText}
                onChangeText={setPortText}
                onSubmitEditing={handleQuickPreview}
                placeholder={t("header.quickPortPlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
                keyboardType="number-pad"
              />
              <View style={{ width: 1, alignSelf: "stretch", backgroundColor: colors.border }} />
              <TextInput
                style={{
                  flex: 1,
                  minWidth: 96,
                  paddingHorizontal: 10,
                  paddingVertical: 7,
                  color: colors.foreground,
                  fontSize: 12,
                  fontFamily: "monospace",
                }}
                value={pathText}
                onChangeText={setPathText}
                onSubmitEditing={handleQuickPreview}
                placeholder={t("quick.pathPlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
              />
            </View>
            <ActionButton
              label={t("row.preview")}
              primary
              disabled={!portText.trim()}
              onPress={handleQuickPreview}
              colors={colors}
            />
            {onOpenWebBeside ? (
              <ActionButton
                label={t("detected.openBeside")}
                subtle
                disabled={!portText.trim()}
                onPress={() => {
                  const p = Number(portText.trim());
                  if (!Number.isInteger(p) || p < 1 || p > 65535) {
                    toast.error(t("quick.invalidPort"));
                    return;
                  }
                  onOpenWebBeside(p, normalizeLocalPath(pathText));
                }}
                colors={colors}
              />
            ) : null}
            {openBrowser ? (
              <ActionButton
                label={t("quick.openBuiltinWeb")}
                subtle
                disabled={!portText.trim()}
                onPress={() => {
                  const p = Number(portText.trim());
                  if (!Number.isInteger(p) || p < 1 || p > 65535) {
                    toast.error(t("quick.invalidPort"));
                    return;
                  }
                  handleOpenInBuiltinWeb(p, normalizeLocalPath(pathText));
                }}
                colors={colors}
              />
            ) : null}
            <ActionButton
              label={t("row.externalBrowser")}
              subtle
              loading={openingKey === "quick"}
              loadingLabel={t("quick.opening")}
              disabled={!portText.trim()}
              onPress={() => {
                const p = Number(portText.trim());
                if (!Number.isInteger(p) || p < 1 || p > 65535) {
                  toast.error(t("quick.invalidPort"));
                  return;
                }
                const cleanP = normalizeLocalPath(pathText);
                const matchedSvc = visibleDetected.find((item) => item.service.port === p)?.service;
                void handleSmartExternalBrowser({
                  port: p,
                  path: cleanP,
                  label: matchedSvc?.label,
                  bindScope: matchedSvc ? getBindScope(matchedSvc) : undefined,
                  loadingKey: "quick",
                  localOnly: isLocalDirectSelected,
                });
              }}
              colors={colors}
            />
          </View>
        </View>

        {/* Detected services */}
        <View style={styles.card}>
          <View style={styles.row}>
            <Text style={styles.sectionTitle}>{t("detected.title")}</Text>
            <View style={styles.badge}>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 10,
                  fontWeight: "700",
                  fontVariant: ["tabular-nums"],
                }}
              >
                {visibleDetected.length}
              </Text>
            </View>
          </View>
          {visibleDetected.length === 0 ? (
            <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 22, gap: 6 }}>
              <Icon name="Waypoints" size={24} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                {t("detected.empty")}
              </Text>
              <Text style={[styles.muted, { textAlign: "center", maxWidth: 360 }]}>
                {t("detected.emptyHint")}
              </Text>
            </View>
          ) : (
            <View style={{ gap: 8 }}>
              {visibleDetected.map(({ service, hostRefId, hostKey, hostLabel, serverId, inWorkspace, isLocalDirect }) => {
                const existingFwd = isLocalDirect
                  ? undefined
                  : activeForwards.find(
                      (f) => f.remotePort === service.port && f.enabled && Boolean(hostRefId) && f.hostRefId === hostRefId,
                    );
                const cleanDefaultPath = normalizeLocalPath(service.defaultPath);
                const showSubpath = cleanDefaultPath !== "/";
                const localDirectUrl = `http://127.0.0.1:${service.port}${cleanDefaultPath}`;
                const rowKey = `${hostRefId || hostLabel}:${service.port}`;
                const rowOpenKey = `${hostKey}:${service.port}`;
                const bindScope = getBindScope(service);
                const tailscaleDirectUrl = resolveTailscaleDirectUrl({
                  tailscaleIp: hostTailscaleIp,
                  bindScope,
                  port: service.port,
                  path: cleanDefaultPath,
                });
                const builtinTarget = computeBuiltinWebTarget(service.port, cleanDefaultPath, {
                  serverId,
                  cwd: service.cwd,
                  workspaceId: service.workspaceId,
                });
                const protoText =
                  service.protocol === "http" && service.httpStatus
                    ? `HTTP ${service.httpStatus}`
                    : service.protocol !== "unknown"
                      ? service.protocol.toUpperCase()
                      : "";
                const activeLinkHref = existingFwd?.openUrl ?? existingFwd?.copyUrl ?? null;
                const isMenuExpanded = expandedMenuKey === rowKey;
                const copyableUrl = isLocalDirect
                  ? localDirectUrl
                  : existingFwd?.copyUrl ?? tailscaleDirectUrl ?? localDirectUrl;
                const statusDotColor =
                  existingFwd?.status === "active"
                    ? colors.statusSuccess
                    : service.httpStatus && service.httpStatus < 400
                      ? colors.statusSuccess
                      : service.httpStatus && service.httpStatus >= 400
                        ? colors.statusWarning
                        : colors.accent;
                const openRowPreview = () => {
                  if (onOpenWebBeside) {
                    onOpenWebBeside(service.port, cleanDefaultPath, service.label);
                  } else {
                    openInEnhancedWeb(service.port, cleanDefaultPath, service.label);
                  }
                };
                const metaParts: string[] = [service.processName];
                if (showSubpath) metaParts.push(cleanDefaultPath);
                if (service.pageTitle && service.pageTitle !== service.label) {
                  metaParts.push(`"${service.pageTitle}"`);
                }

                return (
                  <View
                    key={rowKey}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor:
                        existingFwd?.status === "active"
                          ? colors.statusSuccess
                          : inWorkspace
                            ? colors.accent
                            : colors.border,
                      backgroundColor: colors.surface0,
                      gap: 8,
                    }}
                  >
                    <View
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: 8,
                      }}
                    >
                      <Pressable
                        accessibilityRole="button"
                        onPress={openRowPreview}
                        style={(pressState) => {
                          const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                          return {
                            flex: 1,
                            minWidth: 180,
                            gap: 4,
                            paddingVertical: 2,
                            paddingHorizontal: 4,
                            marginVertical: -2,
                            marginHorizontal: -4,
                            borderRadius: 6,
                            backgroundColor: hovered ? colors.surface1 : "transparent",
                            opacity: pressed ? 0.78 : 1,
                            ...({ cursor: "pointer" } as ViewStyle),
                          };
                        }}
                      >
                        <View style={styles.row}>
                          <View
                            style={{
                              width: 7,
                              height: 7,
                              borderRadius: 3.5,
                              backgroundColor: statusDotColor,
                            }}
                          />
                          <Text
                            style={{
                              color: colors.accent,
                              fontWeight: "700",
                              fontSize: 13,
                              fontFamily: "monospace",
                              fontVariant: ["tabular-nums"],
                            }}
                          >
                            :{service.port}
                          </Text>
                          <Text
                            numberOfLines={1}
                            style={{ color: colors.foreground, fontWeight: "600", fontSize: 13, flexShrink: 1 }}
                          >
                            {service.label}
                          </Text>
                          {protoText ? (
                            <View style={styles.badge}>
                              <Text
                                style={{
                                  color:
                                    service.httpStatus && service.httpStatus < 400
                                      ? colors.statusSuccess
                                      : service.httpStatus && service.httpStatus >= 400
                                        ? colors.statusWarning
                                        : colors.foregroundMuted,
                                  fontSize: 10,
                                  fontWeight: "600",
                                  fontVariant: ["tabular-nums"],
                                }}
                              >
                                {protoText}
                              </Text>
                            </View>
                          ) : null}
                          {inWorkspace ? (
                            <View style={styles.badge}>
                              <Text style={{ color: colors.accent, fontSize: 10, fontWeight: "600" }}>
                                {t("detected.workspaceBadge")}
                              </Text>
                            </View>
                          ) : null}
                          {bindScope === "network" ? (
                            <View style={styles.badge}>
                              <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
                                {t("row.networkBadge")}
                              </Text>
                            </View>
                          ) : null}
                          {service.source === "agent" ? (
                            <View style={styles.badge}>
                              <Text style={{ color: colors.accent, fontSize: 10, fontWeight: "600" }}>
                                {t("detected.agentBadge")}
                              </Text>
                            </View>
                          ) : null}
                          {service.autoForward ? (
                            <View style={styles.badge}>
                              <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
                                {t("detected.autoBadge")}
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <Text numberOfLines={1} style={styles.muted}>
                          {metaParts.join(" · ")}
                        </Text>
                      </Pressable>

                      <View style={styles.row}>
                        <ActionButton
                          label={onOpenWebBeside ? t("row.previewSplit") : t("row.preview")}
                          soft
                          subtle
                          onPress={openRowPreview}
                          colors={colors}
                        />
                        <ActionButton
                          label={t("row.externalBrowser")}
                          subtle
                          loading={openingKey === rowOpenKey}
                          loadingLabel={t("quick.opening")}
                          onPress={() =>
                            void handleSmartExternalBrowser({
                              port: service.port,
                              path: cleanDefaultPath,
                              label: service.label,
                              bindScope,
                              hostRefId: isLocalDirect ? LOCAL_HOST_SELECTOR : hostRefId || undefined,
                              serverId,
                              cwd: service.cwd,
                              workspaceId: service.workspaceId,
                              localOnly: isLocalDirect,
                              loadingKey: rowOpenKey,
                              existingOpenUrl: existingFwd?.openUrl ?? null,
                            })
                          }
                          colors={colors}
                        />
                        <Pressable
                          accessibilityRole="button"
                          accessibilityLabel={t("row.more")}
                          accessibilityState={{ expanded: isMenuExpanded }}
                          onPress={() => setExpandedMenuKey((cur) => (cur === rowKey ? null : rowKey))}
                          style={(pressState) => {
                            const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                            return {
                              paddingHorizontal: 8,
                              paddingVertical: 5,
                              borderRadius: 6,
                              borderWidth: 1,
                              borderColor: isMenuExpanded || hovered ? colors.accent : colors.border,
                              backgroundColor: isMenuExpanded || hovered ? colors.surface2 : colors.surface1,
                              opacity: pressed ? 0.72 : 1,
                              alignItems: "center",
                              justifyContent: "center",
                              ...({ cursor: "pointer" } as ViewStyle),
                            };
                          }}
                        >
                          <Text style={{ color: colors.foreground, fontSize: 11, fontWeight: "700" }}>⋯</Text>
                        </Pressable>
                      </View>
                    </View>

                    {existingFwd?.copyUrl && activeLinkHref ? (
                      <View
                        style={[
                          styles.row,
                          {
                            alignSelf: "flex-start",
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: colors.surface1,
                          },
                        ]}
                      >
                        <Text style={styles.muted}>{t("detected.forwardedPrefix")}</Text>
                        <ExternalLink
                          href={activeLinkHref}
                          accessibilityLabel={existingFwd.copyUrl}
                          onError={(err) => toast.error(formatErrorMessage(err, t("detected.openFailed")))}
                        >
                          <Text
                            selectable
                            style={{
                              color: colors.accent,
                              fontSize: 11,
                              fontFamily: "monospace",
                              textDecorationLine: "underline",
                            }}
                          >
                            {existingFwd.copyUrl}
                          </Text>
                        </ExternalLink>
                        {renderTelemetry(existingFwd) ? (
                          <Text style={[styles.muted, { fontVariant: ["tabular-nums"] }]}>
                            {renderTelemetry(existingFwd)}
                          </Text>
                        ) : null}
                      </View>
                    ) : isLocalDirect ? (
                      <View
                        style={[
                          styles.row,
                          {
                            alignSelf: "flex-start",
                            paddingHorizontal: 8,
                            paddingVertical: 3,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: colors.surface1,
                          },
                        ]}
                      >
                        <ExternalLink
                          href={localDirectUrl}
                          accessibilityLabel={localDirectUrl}
                          onError={(err) => toast.error(formatErrorMessage(err, t("detected.openFailed")))}
                        >
                          <Text
                            selectable
                            style={{
                              color: colors.accent,
                              fontSize: 11,
                              fontFamily: "monospace",
                              textDecorationLine: "underline",
                            }}
                          >
                            {localDirectUrl}
                          </Text>
                        </ExternalLink>
                      </View>
                    ) : null}

                    {isMenuExpanded ? (
                      <View
                        style={[
                          styles.row,
                          {
                            borderTopWidth: 1,
                            borderTopColor: colors.border,
                            paddingTop: 8,
                          },
                        ]}
                      >
                        {onOpenWebBeside ? (
                          <ActionButton
                            label={t("row.openInTab")}
                            subtle
                            onPress={() => {
                              setExpandedMenuKey(null);
                              openInEnhancedWeb(service.port, service.defaultPath, service.label);
                            }}
                            colors={colors}
                          />
                        ) : null}
                        {builtinTarget ? (
                          <ActionButton
                            label={t("detected.openBuiltinWeb")}
                            subtle
                            onPress={() => {
                              setExpandedMenuKey(null);
                              handleOpenBuiltinTarget(builtinTarget);
                            }}
                            colors={colors}
                          />
                        ) : null}
                        <ActionButton
                          label={t("forwards.copy")}
                          subtle
                          onPress={() => {
                            setExpandedMenuKey(null);
                            void handleCopy(copyableUrl, t("forwards.copied"));
                          }}
                          colors={colors}
                        />
                        {existingFwd?.enabled ? (
                          <ActionButton
                            label={
                              existingFwd.visibility === "lan"
                                ? t("forwards.visibilityPrivate")
                                : t("forwards.visibilityLan")
                            }
                            loading={actionKey === `vis:${existingFwd.id}`}
                            subtle
                            onPress={() => void handleToggleVisibility(existingFwd)}
                            colors={colors}
                          />
                        ) : null}
                        {existingFwd?.lanShareUrl ? (
                          <ActionButton
                            label={t("forwards.copyLan")}
                            subtle
                            onPress={() => {
                              setExpandedMenuKey(null);
                              void handleCopy(existingFwd.lanShareUrl!, t("forwards.copiedLan"));
                            }}
                            colors={colors}
                          />
                        ) : null}
                        <ActionButton
                          label={t("detected.edit")}
                          subtle
                          onPress={() => {
                            setExpandedMenuKey(null);
                            openEditModal({
                              port: service.port,
                              hostKey,
                              hostRefId: isLocalDirect ? undefined : hostRefId || undefined,
                              forwardId: existingFwd?.id,
                              label: existingFwd?.name ?? service.label,
                              defaultPath: existingFwd?.defaultPath ?? service.defaultPath,
                              preferredLocalPort: existingFwd?.preferredLocalPort ?? 0,
                              autoForward: Boolean(service.autoForward),
                              isLocalDirect,
                            });
                          }}
                          colors={colors}
                        />
                        {existingFwd ? (
                          <ActionButton
                            label={t("forwards.stop")}
                            loading={actionKey === `stop:${existingFwd.id}`}
                            subtle
                            onPress={() => {
                              setExpandedMenuKey(null);
                              void handleStop(existingFwd.id);
                            }}
                            colors={colors}
                          />
                        ) : (
                          <ActionButton
                            label={t("detected.ignore")}
                            loading={actionKey === `attr:${hostKey}:${service.port}`}
                            subtle
                            onPress={() => {
                              setExpandedMenuKey(null);
                              void handleSetPortAttr({ hostKey, port: service.port, ignored: true }).then((ok) => {
                                if (ok) toast.show(t("detected.ignoredToast"), { variant: "info" });
                              });
                            }}
                            colors={colors}
                          />
                        )}
                      </View>
                    ) : null}
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {/* Active / saved forwards (only when a local forwarding daemon is present) */}
        {canForwardExternally && activeForwards.length > 0 ? (
          <View style={styles.card}>
            <View style={styles.row}>
              <Text style={styles.sectionTitle}>
                {isLocalHostView ? t("forwards.localHubTitle") : t("forwards.title")}
              </Text>
              <View style={styles.badge}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 10,
                    fontWeight: "700",
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {activeForwards.length}
                </Text>
              </View>
            </View>
            <View style={{ gap: 8 }}>
              {activeForwards.map((fwd) => {
                const telemetry = renderTelemetry(fwd);
                const pairedHost = controllerState?.pairedHosts.find((h) => h.id === fwd.hostRefId);
                const builtinTarget = computeBuiltinWebTarget(fwd.remotePort, fwd.defaultPath, {
                  serverId: pairedHost?.paseoServerId ?? null,
                });
                const fwdLinkHref = fwd.openUrl ?? fwd.copyUrl ?? null;
                const fwdOpenKey = `fwd:${fwd.id}`;

                return (
                  <View
                    key={fwd.id}
                    style={{
                      borderWidth: 1,
                      borderColor: colors.border,
                      borderRadius: 8,
                      padding: 10,
                      backgroundColor: colors.surface0,
                      gap: 7,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                      <View style={styles.row}>
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 3.5,
                            backgroundColor:
                              fwd.status === "active"
                                ? colors.statusSuccess
                                : fwd.status === "error"
                                  ? colors.statusDanger
                                  : colors.foregroundMuted,
                          }}
                        />
                        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                          {fwd.name}
                        </Text>
                        <Text style={[styles.muted, { fontWeight: "600" }]}>
                          {fwd.hostLabel}
                        </Text>
                        <Text
                          style={{
                            color: colors.accent,
                            fontSize: 12,
                            fontWeight: "700",
                            fontFamily: "monospace",
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          :{fwd.remotePort}
                          {fwd.actualLocalPort ? ` → :${fwd.actualLocalPort}` : ""}
                        </Text>
                        <View style={styles.badge}>
                          <Text
                            style={{
                              color: fwd.visibility === "lan" ? colors.statusWarning : colors.foregroundMuted,
                              fontSize: 10,
                              fontWeight: "600",
                            }}
                          >
                            {fwd.visibility === "lan" ? t("forwards.visibilityLan") : t("forwards.visibilityPrivate")}
                          </Text>
                        </View>
                      </View>
                      <Text
                        style={{
                          fontSize: 11,
                          fontWeight: "600",
                          color:
                            fwd.status === "active"
                              ? colors.statusSuccess
                              : fwd.status === "error"
                                ? colors.statusDanger
                                : colors.foregroundMuted,
                        }}
                      >
                        {statusText(fwd)}
                      </Text>
                    </View>
                    {fwd.copyUrl && fwdLinkHref ? (
                      <View
                        style={[
                          styles.row,
                          {
                            alignSelf: "flex-start",
                            paddingHorizontal: 8,
                            paddingVertical: 4,
                            borderRadius: 6,
                            borderWidth: 1,
                            borderColor: colors.border,
                            backgroundColor: colors.surface1,
                          },
                        ]}
                      >
                        <ExternalLink
                          href={fwdLinkHref}
                          accessibilityLabel={fwd.copyUrl}
                          onError={(err) => toast.error(formatErrorMessage(err, t("detected.openFailed")))}
                        >
                          <Text
                            selectable
                            style={{
                              color: colors.accent,
                              fontSize: 11,
                              fontFamily: "monospace",
                              textDecorationLine: "underline",
                            }}
                          >
                            {fwd.copyUrl}
                          </Text>
                        </ExternalLink>
                        {telemetry ? (
                          <Text style={[styles.muted, { fontVariant: ["tabular-nums"] }]}>{telemetry}</Text>
                        ) : null}
                      </View>
                    ) : telemetry ? (
                      <Text style={[styles.muted, { fontVariant: ["tabular-nums"] }]}>{telemetry}</Text>
                    ) : null}
                    {fwd.fault ? (
                      <Text style={{ color: colors.statusDanger, fontSize: 11 }}>
                        {faultMessage(fwd.fault.code, fwd.fault.message)}
                      </Text>
                    ) : null}
                    <View style={styles.row}>
                      {builtinTarget ? (
                        <ActionButton
                          label={t("forwards.openInApp")}
                          soft
                          subtle
                          onPress={() => handleOpenBuiltinTarget(builtinTarget)}
                          colors={colors}
                        />
                      ) : null}
                      {fwd.openUrl ? (
                        <ActionButton
                          label={t("forwards.open")}
                          soft={!builtinTarget}
                          subtle
                          onPress={() => void handleOpenExternal(fwd.openUrl!, { showUrlToast: true })}
                          colors={colors}
                        />
                      ) : (
                        <ActionButton
                          label={t("forwards.open")}
                          soft={!builtinTarget}
                          subtle
                          loading={openingKey === fwdOpenKey}
                          loadingLabel={t("quick.opening")}
                          onPress={() =>
                            void handleOpen({
                              hostRefId: fwd.hostRefId,
                              port: fwd.remotePort,
                              path: fwd.defaultPath,
                              name: fwd.name,
                              loadingKey: fwdOpenKey,
                            })
                          }
                          colors={colors}
                        />
                      )}
                      {fwd.copyUrl ? (
                        <ActionButton
                          label={t("forwards.copy")}
                          subtle
                          onPress={() => void handleCopy(fwd.copyUrl!, t("forwards.copied"))}
                          colors={colors}
                        />
                      ) : null}
                      {fwd.enabled ? (
                        <ActionButton
                          label={fwd.visibility === "lan" ? t("forwards.visibilityPrivate") : t("forwards.visibilityLan")}
                          loading={actionKey === `vis:${fwd.id}`}
                          subtle
                          onPress={() => void handleToggleVisibility(fwd)}
                          colors={colors}
                        />
                      ) : null}
                      {fwd.lanShareUrl ? (
                        <ActionButton
                          label={t("forwards.copyLan")}
                          subtle
                          onPress={() => void handleCopy(fwd.lanShareUrl!, t("forwards.copiedLan"))}
                          colors={colors}
                        />
                      ) : null}
                      <ActionButton
                        label={t("forwards.edit")}
                        subtle
                        onPress={() =>
                          openEditModal({
                            port: fwd.remotePort,
                            hostKey: pairedHost?.hostId ?? hostState?.hostId ?? "self",
                            hostRefId: fwd.hostRefId,
                            forwardId: fwd.id,
                            label: fwd.name,
                            defaultPath: fwd.defaultPath,
                            preferredLocalPort: fwd.preferredLocalPort,
                            autoForward: false,
                          })
                        }
                        colors={colors}
                      />
                      {fwd.status === "reconnecting" || fwd.status === "error" ? (
                        <ActionButton
                          label={t("forwards.reconnect")}
                          loading={actionKey === `reconn:${fwd.hostRefId}`}
                          subtle
                          onPress={() => void handleReconnect(fwd.hostRefId)}
                          colors={colors}
                        />
                      ) : null}
                      {fwd.enabled ? (
                        <ActionButton
                          label={t("forwards.stop")}
                          loading={actionKey === `stop:${fwd.id}`}
                          subtle
                          onPress={() => void handleStop(fwd.id)}
                          colors={colors}
                        />
                      ) : null}
                      <ActionButton
                        label={t("forwards.remove")}
                        loading={actionKey === `rm:${fwd.id}`}
                        danger
                        subtle
                        onPress={() => void handleRemove(fwd.id)}
                        colors={colors}
                      />
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* Reverse 1-click install bar for connected online hosts without Portal (below services & forwards) */}
        {showUnconfiguredPeersCard ? (
          <View style={[styles.card, { borderColor: peerInstallError ? colors.statusDanger : colors.border }]}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "flex-start", gap: 8 }}>
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={styles.sectionTitle}>{t("oneClick.unconfiguredTitle")}</Text>
                <Text style={styles.muted}>{t("oneClick.unconfiguredHint")}</Text>
              </View>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("oneClick.dismiss")}
                onPress={() => {
                  if (visibleMissingPeers.length > 0) {
                    setDismissedPeerIds((prev) =>
                      Array.from(new Set([...prev, ...visibleMissingPeers.map((p) => p.serverId)])),
                    );
                  } else {
                    setPeerInstallError(null);
                    setPeerInstallLogs([]);
                    setShowPeerInstallLogs(false);
                  }
                }}
                style={(pressState) => {
                  const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                  return {
                    padding: 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: hovered ? colors.border : "transparent",
                    backgroundColor: hovered ? colors.surface2 : "transparent",
                    opacity: pressed ? 0.7 : 1,
                    ...({ cursor: "pointer" } as ViewStyle),
                  };
                }}
              >
                <Icon name="X" size={14} color={colors.foregroundMuted} />
              </Pressable>
            </View>
            {visibleMissingPeers.length > 0 ? (
              <View style={styles.row}>
                {visibleMissingPeers.map((peer) => {
                  const isInstalling = peerInstallState?.serverId === peer.serverId;
                  const stageLabel = isInstalling
                    ? peerInstallState.stage === "bundling"
                      ? t("oneClick.stageBundling")
                      : peerInstallState.stage === "connecting"
                        ? t("oneClick.stageConnecting").replace("{host}", peer.label)
                        : peerInstallState.stage === "transferring"
                          ? t("oneClick.stageTransferring").replace("{host}", peer.label)
                          : t("oneClick.stageActivating").replace("{host}", peer.label)
                    : undefined;
                  return (
                    <ActionButton
                      key={peer.serverId}
                      label={t("oneClick.installToPeer").replace("{host}", peer.label)}
                      loading={isInstalling}
                      loadingLabel={stageLabel}
                      disabled={Boolean(peerInstallState)}
                      soft
                      subtle
                      onPress={() => void handleInstallToUnconfiguredPeer(peer)}
                      colors={colors}
                    />
                  );
                })}
              </View>
            ) : null}
            <InstallLogViewer
              colors={colors}
              logs={peerInstallLogs}
              error={peerInstallError}
              expanded={showPeerInstallLogs}
              onToggleExpanded={() => setShowPeerInstallLogs((v) => !v)}
            />
          </View>
        ) : null}

        {/* Collapsible ignored ports */}
        {ignoredDetected.length > 0 ? (
          <View style={styles.card}>
            <Pressable
              accessibilityRole="button"
              onPress={() => setShowIgnored((v) => !v)}
              style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}
            >
              <Text style={styles.muted}>
                {t("detected.ignoredTitle")} ({ignoredDetected.length}) {showIgnored ? "▾" : "▸"}
              </Text>
            </Pressable>
            {showIgnored ? (
              <View style={{ gap: 6 }}>
                {ignoredDetected.map(({ service, hostKey }) => (
                  <View
                    key={`ign:${hostKey}:${service.port}`}
                    style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}
                  >
                    <Text style={styles.muted}>
                      :{service.port} · {service.label} ({service.processName})
                    </Text>
                    <ActionButton
                      label={t("detected.restore")}
                      loading={actionKey === `attr:${hostKey}:${service.port}`}
                      subtle
                      onPress={() =>
                        void handleSetPortAttr({ hostKey, port: service.port, ignored: false }).then((ok) => {
                          if (ok) toast.show(t("detected.restoredToast"), { variant: "success" });
                        })
                      }
                      colors={colors}
                    />
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}

export function PortalScreen(props: PluginScreenProps) {
  return (
    <PortalPortsView
      key={props.host.id}
      theme={props.theme}
      host={props.host}
      layout={props.layout}
      navigation={props.navigation}
    />
  );
}
