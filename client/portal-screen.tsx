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
  Icon,
  Modal,
  ScrollView,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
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
import { messages } from "./messages.js";
import { matchesWorkspaceDir } from "./shared-state.js";

const LOCAL_CONTROLLER_PORT_START = 18765;
const LOCAL_CONTROLLER_PORT_END = 18774;
const MAC_INSTALL_CMD = "paseo plugin install git:zwpride/paseo-portal";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function RpcBridgeRelay({
  localControllerPort,
  hostRefId,
  sessionId,
}: {
  localControllerPort: number;
  hostRefId: string;
  sessionId: string;
}) {
  const sendBridge = useRpc(Rpc.bridgeSend);
  const closeBridge = useRpc(Rpc.bridgeClose);
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const ws = new WebSocket(
      `ws://127.0.0.1:${localControllerPort}/portal-local/v1/rpc-bridge?hostRefId=${encodeURIComponent(hostRefId)}`,
    );
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onmessage = (event) => {
      if (!(event.data instanceof ArrayBuffer)) return;
      const packet = encodeBridgePacket(sessionId, new Uint8Array(event.data));
      void sendBridge(packet).catch(() => undefined);
    };

    return () => {
      wsRef.current = null;
      try {
        ws.close();
      } catch {
        // Ignore.
      }
      void closeBridge({ sessionId }).catch(() => undefined);
    };
  }, [closeBridge, hostRefId, localControllerPort, sendBridge, sessionId]);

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
  onPress,
  colors,
  primary,
  danger,
  disabled,
  subtle,
}: {
  label: string;
  onPress: () => void;
  colors: PluginSurfaceProps["theme"]["colors"];
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
  subtle?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: subtle ? 8 : 11,
        paddingVertical: subtle ? 5 : 6,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: danger ? colors.statusDanger : primary ? colors.accent : colors.border,
        backgroundColor: primary ? colors.accent : subtle ? colors.surface1 : colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color: primary ? colors.accentForeground : danger ? colors.statusDanger : colors.foreground,
          fontSize: subtle ? 11 : 12,
          fontWeight: "600",
        }}
      >
        {label}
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
      throw new Error(`Local controller HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function discoverLocalController(): Promise<{ port: number; state: PortalFullState } | null> {
  const ports: number[] = [];
  for (let p = LOCAL_CONTROLLER_PORT_START; p <= LOCAL_CONTROLLER_PORT_END; p++) {
    ports.push(p);
  }
  const results = await Promise.allSettled(
    ports.map(async (port) => {
      const state = await fetchLocalJson<PortalFullState>(port, "/portal-local/v1/state", {}, 400);
      return { port, state };
    }),
  );
  for (const r of results) {
    if (r.status === "fulfilled" && r.value.state?.hostId) {
      return r.value;
    }
  }
  return null;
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
}

export interface PortalPortsViewProps {
  theme: PluginSurfaceProps["theme"];
  host: PluginSurfaceProps["host"];
  layout: PluginSurfaceProps["layout"];
  navigation?: PluginSurfaceProps["navigation"];
  activeWorkspaceId?: string;
  filterWorkspaceCwd?: string;
  compactHeader?: boolean;
}

export function PortalPortsView({
  theme,
  host,
  layout,
  navigation,
  activeWorkspaceId,
  filterWorkspaceCwd,
  compactHeader,
}: PortalPortsViewProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const workspaceRefs = useWorkspaces({ orderBy: "name" });
  const colors = theme.colors;

  const getState = useRpc(Rpc.getPortalState);
  const getBundle = useRpc(Rpc.getAutoConnectBundle);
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
  const [localChecked, setLocalChecked] = useState(false);

  const [peerWorkspaces, setPeerWorkspaces] = useState<
    Record<string, { firstId: string; byCwd: Array<{ cwd: string; id: string }> }>
  >({});

  const [selectedHostRefId, setSelectedHostRefId] = useState("");
  const [portText, setPortText] = useState("");
  const [pathText, setPathText] = useState("/");
  const [busy, setBusy] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [editTarget, setEditTarget] = useState<EditTarget | null>(null);
  const [editLabel, setEditLabel] = useState("");
  const [editPath, setEditPath] = useState("/");
  const [editLocalPort, setEditLocalPort] = useState("0");
  const [editAutoForward, setEditAutoForward] = useState(false);
  const [bridgeSession, setBridgeSession] = useState<{ hostRefId: string; sessionId: string } | null>(null);

  const seenPortsRef = useRef<Set<string> | null>(null);

  const isLocalHostView = useMemo(() => {
    if (!hostState) return false;
    return Boolean(localCtrl && localCtrl.state.hostId === hostState.hostId);
  }, [hostState, localCtrl]);

  const controllerState = isLocalHostView ? hostState : (localCtrl?.state ?? null);
  const openBrowser = navigation?.openBrowser;

  const checkLocal = useCallback(async () => {
    const found = await discoverLocalController();
    setLocalCtrl(found);
    setLocalChecked(true);
    return found;
  }, []);

  useEffect(() => {
    void getState({})
      .then((s) => setHostState(s))
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
    void getBundle({})
      .then((b) => setRemoteBundle(b))
      .catch(() => undefined);
    void checkLocal();
  }, [checkLocal, getBundle, getState, toast]);

  useSubscription(Rpc.subscribePortalState, {}, (next) => {
    setHostState(next);
  });

  // Notify when brand-new listening ports appear after initial scan
  useEffect(() => {
    if (!hostState) return;
    const notifyEnabled = hostState.settings.notifyOnNewPort ?? true;
    const currentKeys = new Set(hostState.detectedPorts.filter((p) => !p.ignored).map((p) => `${hostState.hostId}:${p.port}`));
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
          ports: bundle.detectedPorts.map((p) => `${p.port}:${p.label}:${p.defaultPath}:${p.autoForward ?? false}:${p.ignored ?? false}`),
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

  // Case B: viewing local host (e.g. `Portal · Mac`) -> auto-discover online peers + cache workspace IDs for Built-in Web
  useEffect(() => {
    if (!isLocalHostView) return;
    let cancelled = false;
    const discoverPeers = async () => {
      const onlinePeers = hosts.filter(
        (h) => h.status === "online" && h.serverId !== host.id && h.serverId !== hostState?.paseoServerId,
      );
      if (onlinePeers.length === 0) return;
      const bundles: AutoConnectBundle[] = [];
      const wsMap: Record<string, { firstId: string; byCwd: Array<{ cwd: string; id: string }> }> = {};
      for (const peer of onlinePeers) {
        try {
          const client = getPaseoClient(peer.serverId);
          const list = await client.workspaces.list();
          if (list.entries.length > 0) {
            wsMap[peer.serverId] = {
              firstId: list.entries[0].id,
              byCwd: list.entries
                .filter((w) => Boolean(w.workspaceDirectory))
                .map((w) => ({ cwd: w.workspaceDirectory!, id: w.id })),
            };
          }
          for (const ws of list.entries) {
            const raw = ws.metadata?.[PORTAL_AUTO_DISCOVERY_METADATA_KEY];
            const parsed = AutoConnectBundleSchema.safeParse(raw);
            if (parsed.success) {
              bundles.push(parsed.data);
              break;
            }
          }
        } catch {
          // Peer offline or Portal not installed there.
        }
      }
      if (!cancelled) {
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
    };
    void discoverPeers();
    return () => {
      cancelled = true;
    };
  }, [host.id, hostState?.paseoServerId, hosts, isLocalHostView, syncBundles]);

  useEffect(() => {
    if (!controllerState) return;
    if (isLocalHostView) {
      if (!selectedHostRefId || !controllerState.pairedHosts.some((h) => h.id === selectedHostRefId)) {
        setSelectedHostRefId(controllerState.pairedHosts[0]?.id ?? "");
      }
    } else if (hostState) {
      const match = controllerState.pairedHosts.find((h) => h.hostId === hostState.hostId);
      if (match) setSelectedHostRefId(match.id);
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
  }, [bridgeSession, hostState, isLocalHostView, localCtrl]);

  const resolveBuiltinWebTarget = useCallback(
    (
      port: number,
      path: string,
      opts?: { serverId?: string | null; cwd?: string; workspaceId?: string },
    ): { url: string; workspaceId: string; serverId: string } | null => {
      if (!openBrowser) return null;
      const cleanPath = path.startsWith("/") ? path : `/${path}`;
      const url = `http://127.0.0.1:${port}${cleanPath}`;

      if (!isLocalHostView) {
        const wsId = opts?.workspaceId ?? activeWorkspaceId ?? workspaceRefs[0]?.id;
        if (!wsId) return null;
        return { url, workspaceId: wsId, serverId: host.id };
      }

      const remoteServerId =
        opts?.serverId ??
        controllerState?.pairedHosts.find((h) => h.id === selectedHostRefId)?.paseoServerId ??
        null;
      if (!remoteServerId) return null;
      const info = peerWorkspaces[remoteServerId];
      if (!info) return null;
      let wsId = info.firstId;
      if (opts?.cwd) {
        const norm = opts.cwd.replace(/\/+$/, "");
        const matched = info.byCwd.find((w) => {
          const wNorm = w.cwd.replace(/\/+$/, "");
          return norm === wNorm || norm.startsWith(`${wNorm}/`);
        });
        if (matched) wsId = matched.id;
      }
      return { url, workspaceId: wsId, serverId: remoteServerId };
    },
    [activeWorkspaceId, controllerState?.pairedHosts, host.id, isLocalHostView, openBrowser, peerWorkspaces, selectedHostRefId, workspaceRefs],
  );

  const handleOpenInBuiltinWeb = useCallback(
    (port: number, path: string, opts?: { serverId?: string | null; cwd?: string; workspaceId?: string }) => {
      const target = resolveBuiltinWebTarget(port, path, opts);
      if (!target || !openBrowser) {
        toast.error("Built-in Web tab requires Paseo Desktop and an open workspace on the target host.");
        return;
      }
      openBrowser(target);
    },
    [openBrowser, resolveBuiltinWebTarget, toast],
  );

  const allDetectedItems = useMemo(() => {
    const items: Array<{
      service: DetectedPortService;
      hostRefId: string;
      hostKey: string;
      hostLabel: string;
      serverId: string | null;
      inWorkspace: boolean;
    }> = [];

    if (isLocalHostView && controllerState) {
      for (const h of controllerState.pairedHosts) {
        if (selectedHostRefId && controllerState.pairedHosts.length > 1 && h.id !== selectedHostRefId) {
          continue;
        }
        for (const svc of h.detectedPorts ?? []) {
          items.push({
            service: svc,
            hostRefId: h.id,
            hostKey: h.hostId,
            hostLabel: h.label,
            serverId: h.paseoServerId ?? null,
            inWorkspace: matchesWorkspaceDir(svc, filterWorkspaceCwd),
          });
        }
      }
    } else if (hostState) {
      const match = controllerState?.pairedHosts.find((h) => h.hostId === hostState.hostId);
      for (const svc of hostState.detectedPorts) {
        items.push({
          service: svc,
          hostRefId: match?.id ?? selectedHostRefId,
          hostKey: hostState.hostId,
          hostLabel: hostState.hostLabel,
          serverId: host.id,
          inWorkspace: matchesWorkspaceDir(svc, filterWorkspaceCwd),
        });
      }
    }

    if (filterWorkspaceCwd) {
      items.sort((a, b) => {
        if (a.inWorkspace !== b.inWorkspace) return a.inWorkspace ? -1 : 1;
        return a.service.port - b.service.port;
      });
    }
    return items;
  }, [controllerState, filterWorkspaceCwd, host.id, hostState, isLocalHostView, selectedHostRefId]);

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

  const handleOpen = useCallback(
    async (override?: { hostRefId?: string; port: number; path: string; name?: string }) => {
      const port = override?.port ?? Number(portText.trim());
      const rawPath = (override?.path ?? pathText.trim()) || "/";
      const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
      const name = override?.name;

      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        toast.error("1–65535");
        return;
      }

      if (!isLocalHostView && !localCtrl) {
        if (openBrowser) {
          handleOpenInBuiltinWeb(port, path);
          return;
        }
        toast.error(t("banner.installMacHint"));
        return;
      }

      setBusy(true);
      try {
        if (isLocalHostView) {
          const targetHostId = override?.hostRefId ?? selectedHostRefId;
          if (!targetHostId) {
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
            await openExternalUrl(result.launchUrl);
          }
        } else if (localCtrl) {
          const bundle = remoteBundle ?? (await getBundle({}));
          setRemoteBundle(bundle);
          const result = await fetchLocalJson<{
            forward: ForwardEntryState;
            launchUrl: string | null;
            displayUrl: string | null;
            state: PortalFullState;
          }>(
            localCtrl.port,
            "/portal-local/v1/forwards/open",
            {
              method: "POST",
              body: JSON.stringify({
                bundle,
                hostRefId: override?.hostRefId || undefined,
                remotePort: port,
                path,
                name,
                preferredLocalPort: 0,
                visibility: "private",
              }),
            },
            10_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: result.state });
          setSelectedHostRefId(result.forward.hostRefId);
          if (result.launchUrl) {
            await openExternalUrl(result.launchUrl);
          }
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [getBundle, handleOpenInBuiltinWeb, isLocalHostView, localCtrl, openBrowser, openForwardRpc, pathText, portText, remoteBundle, selectedHostRefId, t, toast],
  );

  const handleToggleVisibility = useCallback(
    async (fwd: ForwardEntryState) => {
      const nextVis: PortVisibility = fwd.visibility === "lan" ? "private" : "lan";
      try {
        if (isLocalHostView) {
          const res = await updateForwardRpc({ id: fwd.id, visibility: nextVis });
          setHostState(res.state);
        } else if (localCtrl) {
          const res = await fetchLocalJson<{ state: PortalFullState }>(
            localCtrl.port,
            "/portal-local/v1/forwards/update",
            { method: "POST", body: JSON.stringify({ id: fwd.id, visibility: nextVis }) },
            5_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: res.state });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [isLocalHostView, localCtrl, toast, updateForwardRpc],
  );

  const handleSetPortAttr = useCallback(
    async (input: {
      hostKey: string;
      port: number;
      label?: string | null;
      defaultPath?: string | null;
      autoForward?: boolean;
      ignored?: boolean;
    }) => {
      try {
        // Persist attribute on the host whose ports are being viewed/managed.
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
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [isLocalHostView, localCtrl, setPortAttributeRpc, toast],
  );

  const handleToggleAutoForwardNew = useCallback(async () => {
    const targetState = controllerState ?? hostState;
    if (!targetState) return;
    const nextVal = !Boolean(targetState.settings.autoForwardNewPorts);
    try {
      const updated = await updateSettingsRpc({ autoForwardNewPorts: nextVal });
      setHostState(updated);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [controllerState, hostState, toast, updateSettingsRpc]);

  const openEditModal = useCallback((target: EditTarget) => {
    setEditTarget(target);
    setEditLabel(target.label);
    setEditPath(target.defaultPath);
    setEditLocalPort(String(target.preferredLocalPort || 0));
    setEditAutoForward(target.autoForward);
  }, []);

  const handleSaveEdit = useCallback(async () => {
    if (!editTarget) return;
    const cleanPath = editPath.trim() ? (editPath.trim().startsWith("/") ? editPath.trim() : `/${editPath.trim()}`) : "/";
    const parsedLocalPort = Math.max(0, Math.min(65535, Number(editLocalPort.trim()) || 0));
    setBusy(true);
    try {
      await handleSetPortAttr({
        hostKey: editTarget.hostKey,
        port: editTarget.port,
        label: editLabel.trim() || null,
        defaultPath: cleanPath,
        autoForward: editAutoForward,
      });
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
        }
      }
      setEditTarget(null);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [editAutoForward, editLabel, editLocalPort, editPath, editTarget, handleSetPortAttr, isLocalHostView, localCtrl, toast, updateForwardRpc]);

  const handleStop = useCallback(
    async (id: string) => {
      try {
        if (isLocalHostView) {
          setHostState(await stopForwardRpc({ id }));
        } else if (localCtrl) {
          const next = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/forwards/stop",
            { method: "POST", body: JSON.stringify({ id }) },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: next });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [isLocalHostView, localCtrl, stopForwardRpc, toast],
  );

  const handleRemove = useCallback(
    async (id: string) => {
      try {
        if (isLocalHostView) {
          setHostState(await removeForwardRpc({ id }));
        } else if (localCtrl) {
          const next = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/forwards/remove",
            { method: "POST", body: JSON.stringify({ id }) },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: next });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [isLocalHostView, localCtrl, removeForwardRpc, toast],
  );

  const handleReconnect = useCallback(
    async (hostRefId: string) => {
      try {
        if (isLocalHostView) {
          setHostState(await reconnectHostRpc({ hostRefId }));
        } else if (localCtrl) {
          const next = await fetchLocalJson<PortalFullState>(
            localCtrl.port,
            "/portal-local/v1/hosts/reconnect",
            { method: "POST", body: JSON.stringify({ hostRefId }) },
            3_000,
          );
          setLocalCtrl({ port: localCtrl.port, state: next });
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      }
    },
    [isLocalHostView, localCtrl, reconnectHostRpc, toast],
  );

  const handleRefresh = useCallback(async () => {
    try {
      const next = await scanPorts({});
      setHostState(next);
      if (!isLocalHostView) {
        lastPushedDigest.current = "";
        await checkLocal();
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  }, [checkLocal, isLocalHostView, scanPorts, toast]);

  const handleCopy = useCallback(
    async (text: string, msg: string) => {
      try {
        await copyText(text);
        toast.show(msg, { variant: "success" });
      } catch {
        toast.error("Copy failed");
      }
    },
    [toast],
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
      title: { color: colors.foreground, fontSize: compactHeader ? 15 : 18, fontWeight: "700" as const },
      sectionTitle: { color: colors.foreground, fontSize: 13, fontWeight: "600" as const },
      muted: { color: colors.foregroundMuted, fontSize: 11 },
    }),
    [colors, compactHeader, layout.compact],
  );

  const activeForwards = controllerState?.forwards ?? [];
  const autoForwardOn = Boolean((controllerState ?? hostState)?.settings.autoForwardNewPorts);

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

  return (
    <View style={styles.root}>
      {bridgeSession && localCtrl ? (
        <RpcBridgeRelay
          localControllerPort={localCtrl.port}
          hostRefId={bridgeSession.hostRefId}
          sessionId={bridgeSession.sessionId}
        />
      ) : null}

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
                onPress={() => setEditTarget(null)}
                colors={colors}
              />
              <ActionButton
                label={t("editModal.save")}
                primary
                disabled={busy}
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
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Waypoints" size={compactHeader ? 16 : 20} color={colors.accent} />
            <Text style={styles.title}>{compactHeader ? t("nav.panelTitle") : t("nav.title")}</Text>
            <Text style={styles.muted}>· {host.label}</Text>
          </View>
          <View style={styles.row}>
            <ActionButton
              label={autoForwardOn ? t("quick.autoForwardOn") : t("quick.autoForwardOff")}
              primary={autoForwardOn}
              subtle
              onPress={() => void handleToggleAutoForwardNew()}
              colors={colors}
            />
            <ActionButton
              label={t("quick.refresh")}
              subtle
              onPress={() => void handleRefresh()}
              colors={colors}
            />
          </View>
        </View>

        {/* Shown only when viewing remote host without local Mac Portal controller */}
        {localChecked && !isLocalHostView && !localCtrl ? (
          <View style={[styles.card, { borderColor: colors.accent }]}>
            <Text style={{ color: colors.foreground, fontSize: 12 }}>
              {t("banner.installMacHint")}
            </Text>
            <View style={styles.row}>
              <ActionButton
                label={t("banner.copyInstallCmd")}
                primary
                subtle
                onPress={() => void handleCopy(MAC_INSTALL_CMD, t("banner.installCmdCopied"))}
                colors={colors}
              />
              <ActionButton
                label={t("banner.recheckLocal")}
                subtle
                onPress={() => void checkLocal()}
                colors={colors}
              />
            </View>
          </View>
        ) : null}

        {/* Quick forward / open bar */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>{t("quick.title")}</Text>
          {isLocalHostView && (!controllerState || controllerState.pairedHosts.length === 0) ? (
            <Text style={styles.muted}>{t("quick.noRemoteHost")}</Text>
          ) : (
            <View style={{ gap: 8 }}>
              {isLocalHostView && controllerState && controllerState.pairedHosts.length > 1 ? (
                <View style={styles.row}>
                  {controllerState.pairedHosts.map((h) => (
                    <ActionButton
                      key={h.id}
                      label={h.activeTransport ? `${h.label} (${transportLabel(h.activeTransport)})` : h.label}
                      primary={selectedHostRefId === h.id}
                      subtle
                      onPress={() => setSelectedHostRefId(h.id)}
                      colors={colors}
                    />
                  ))}
                </View>
              ) : null}
              <View style={styles.row}>
                <TextInput
                  style={[styles.input, { width: 118 }]}
                  value={portText}
                  onChangeText={setPortText}
                  placeholder={t("quick.portPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                  keyboardType="number-pad"
                />
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 120 }]}
                  value={pathText}
                  onChangeText={setPathText}
                  placeholder={t("quick.pathPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                {openBrowser ? (
                  <ActionButton
                    label={t("quick.openBuiltinWeb")}
                    primary
                    disabled={!portText.trim()}
                    onPress={() => {
                      const p = Number(portText.trim());
                      if (Number.isInteger(p) && p >= 1 && p <= 65535) {
                        handleOpenInBuiltinWeb(p, pathText.trim() || "/");
                      }
                    }}
                    colors={colors}
                  />
                ) : null}
                <ActionButton
                  label={busy ? t("quick.opening") : t("quick.openButton")}
                  primary={!openBrowser}
                  disabled={busy || !portText.trim()}
                  onPress={() => void handleOpen()}
                  colors={colors}
                />
              </View>
            </View>
          )}
        </View>

        {/* Detected services */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>{t("detected.title")}</Text>
          {visibleDetected.length === 0 ? (
            <Text style={styles.muted}>{t("detected.empty")}</Text>
          ) : (
            <View style={{ gap: 8 }}>
              {visibleDetected.map(({ service, hostRefId, hostKey, hostLabel, serverId, inWorkspace }) => {
                const existingFwd = activeForwards.find(
                  (f) => f.remotePort === service.port && f.enabled && (!hostRefId || f.hostRefId === hostRefId),
                );
                const builtinTarget = resolveBuiltinWebTarget(service.port, service.defaultPath, {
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
                return (
                  <View
                    key={`${hostRefId || hostLabel}:${service.port}`}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: existingFwd?.status === "active" ? colors.statusSuccess : inWorkspace ? colors.accent : colors.border,
                      backgroundColor: colors.surface0,
                      gap: 8,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 180, gap: 3 }}>
                      <View style={styles.row}>
                        <Text style={{ color: colors.accent, fontWeight: "700", fontSize: 13 }}>
                          :{service.port}
                        </Text>
                        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                          {service.label}
                        </Text>
                        {protoText ? (
                          <View style={styles.badge}>
                            <Text style={{ color: service.httpStatus && service.httpStatus < 400 ? colors.statusSuccess : colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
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
                      <Text style={styles.muted}>
                        {hostLabel} · {service.processName} · {service.defaultPath}
                        {service.pageTitle && service.pageTitle !== service.label ? ` · "${service.pageTitle}"` : ""}
                      </Text>
                      {existingFwd?.copyUrl ? (
                        <Text selectable style={{ color: colors.accent, fontSize: 11 }}>
                          {t("detected.forwardedPrefix")}: {existingFwd.copyUrl}
                          {renderTelemetry(existingFwd) ? `  (${renderTelemetry(existingFwd)})` : ""}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.row}>
                      {builtinTarget ? (
                        <ActionButton
                          label={t("detected.openBuiltinWeb")}
                          primary
                          subtle
                          onPress={() => openBrowser?.(builtinTarget)}
                          colors={colors}
                        />
                      ) : null}
                      {existingFwd?.openUrl ? (
                        <ActionButton
                          label={t("detected.open")}
                          primary={!builtinTarget}
                          subtle
                          onPress={() => void openExternalUrl(existingFwd.openUrl!)}
                          colors={colors}
                        />
                      ) : (
                        <ActionButton
                          label={t("detected.open")}
                          primary={!builtinTarget}
                          subtle
                          disabled={busy}
                          onPress={() =>
                            void handleOpen({
                              hostRefId: hostRefId || undefined,
                              port: service.port,
                              path: service.defaultPath,
                              name: service.label,
                            })
                          }
                          colors={colors}
                        />
                      )}
                      {existingFwd?.copyUrl ? (
                        <ActionButton
                          label={t("forwards.copy")}
                          subtle
                          onPress={() => void handleCopy(existingFwd.copyUrl!, t("forwards.copied"))}
                          colors={colors}
                        />
                      ) : null}
                      <ActionButton
                        label={t("detected.edit")}
                        subtle
                        onPress={() =>
                          openEditModal({
                            port: service.port,
                            hostKey,
                            hostRefId: hostRefId || undefined,
                            forwardId: existingFwd?.id,
                            label: existingFwd?.name ?? service.label,
                            defaultPath: existingFwd?.defaultPath ?? service.defaultPath,
                            preferredLocalPort: existingFwd?.preferredLocalPort ?? 0,
                            autoForward: Boolean(service.autoForward),
                          })
                        }
                        colors={colors}
                      />
                      {existingFwd ? (
                        <ActionButton
                          label={t("forwards.stop")}
                          subtle
                          onPress={() => void handleStop(existingFwd.id)}
                          colors={colors}
                        />
                      ) : (
                        <ActionButton
                          label={t("detected.ignore")}
                          subtle
                          onPress={() => void handleSetPortAttr({ hostKey, port: service.port, ignored: true })}
                          colors={colors}
                        />
                      )}
                    </View>
                  </View>
                );
              })}
            </View>
          )}
        </View>

        {/* Active / saved forwards */}
        {activeForwards.length > 0 ? (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>{t("forwards.title")}</Text>
            <View style={{ gap: 8 }}>
              {activeForwards.map((fwd) => {
                const telemetry = renderTelemetry(fwd);
                const pairedHost = controllerState?.pairedHosts.find((h) => h.id === fwd.hostRefId);
                const builtinTarget = resolveBuiltinWebTarget(fwd.remotePort, fwd.defaultPath, {
                  serverId: pairedHost?.paseoServerId ?? null,
                });
                return (
                  <View
                    key={fwd.id}
                    style={{
                      borderWidth: 1,
                      borderColor: colors.border,
                      borderRadius: 8,
                      padding: 10,
                      backgroundColor: colors.surface0,
                      gap: 6,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                      <View style={styles.row}>
                        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                          {fwd.name} · {fwd.hostLabel} :{fwd.remotePort}
                          {fwd.actualLocalPort ? ` → :${fwd.actualLocalPort}` : ""}
                        </Text>
                        <View style={styles.badge}>
                          <Text style={{ color: fwd.visibility === "lan" ? colors.statusWarning : colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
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
                    {fwd.copyUrl ? (
                      <Text selectable style={{ color: colors.accent, fontSize: 12 }}>
                        {fwd.copyUrl}
                      </Text>
                    ) : null}
                    {telemetry ? <Text style={styles.muted}>{telemetry}</Text> : null}
                    {fwd.fault ? (
                      <Text style={{ color: colors.statusDanger, fontSize: 11 }}>
                        {faultMessage(fwd.fault.code, fwd.fault.message)}
                      </Text>
                    ) : null}
                    <View style={styles.row}>
                      {builtinTarget ? (
                        <ActionButton
                          label={t("forwards.openInApp")}
                          primary
                          subtle
                          onPress={() => openBrowser?.(builtinTarget)}
                          colors={colors}
                        />
                      ) : null}
                      {fwd.openUrl ? (
                        <ActionButton
                          label={t("forwards.open")}
                          primary={!builtinTarget}
                          subtle
                          onPress={() => void openExternalUrl(fwd.openUrl!)}
                          colors={colors}
                        />
                      ) : (
                        <ActionButton
                          label={t("forwards.open")}
                          primary={!builtinTarget}
                          subtle
                          onPress={() =>
                            void handleOpen({
                              hostRefId: fwd.hostRefId,
                              port: fwd.remotePort,
                              path: fwd.defaultPath,
                              name: fwd.name,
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
                          subtle
                          onPress={() => void handleReconnect(fwd.hostRefId)}
                          colors={colors}
                        />
                      ) : null}
                      {fwd.enabled ? (
                        <ActionButton
                          label={t("forwards.stop")}
                          subtle
                          onPress={() => void handleStop(fwd.id)}
                          colors={colors}
                        />
                      ) : null}
                      <ActionButton
                        label={t("forwards.remove")}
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
                      subtle
                      onPress={() => void handleSetPortAttr({ hostKey, port: service.port, ignored: false })}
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
      theme={props.theme}
      host={props.host}
      layout={props.layout}
      navigation={props.navigation}
    />
  );
}
