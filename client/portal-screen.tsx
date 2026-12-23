import {
  getPaseoClient,
  openExternalUrl,
  useHosts,
  useRpc,
  useSubscription,
  useTranslation,
  useWorkspaces,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import {
  Icon,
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
  type TransportKind,
} from "../shared/types.js";
import { messages } from "./messages.js";

const LOCAL_CONTROLLER_PORT_START = 18765;
const LOCAL_CONTROLLER_PORT_END = 18774;
const MAC_INSTALL_CMD = "paseo plugin install git:zwpride/paseo-portal";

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
}: {
  label: string;
  onPress: () => void;
  colors: PluginScreenProps["theme"]["colors"];
  primary?: boolean;
  danger?: boolean;
  disabled?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 12,
        paddingVertical: 7,
        borderRadius: 6,
        borderWidth: 1,
        borderColor: danger ? colors.statusDanger : primary ? colors.accent : colors.border,
        backgroundColor: primary ? colors.accent : colors.surface2,
        opacity: disabled ? 0.5 : 1,
      }}
    >
      <Text
        style={{
          color: primary ? colors.accentForeground : danger ? colors.statusDanger : colors.foreground,
          fontSize: 12,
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

export function PortalScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const workspaceRefs = useWorkspaces({ orderBy: "name" });
  const colors = theme.colors;

  const getState = useRpc(Rpc.getPortalState);
  const getBundle = useRpc(Rpc.getAutoConnectBundle);
  const syncBundles = useRpc(Rpc.syncRemoteBundle);
  const scanPorts = useRpc(Rpc.scanListeningPorts);
  const openForwardRpc = useRpc(Rpc.openForward);
  const stopForwardRpc = useRpc(Rpc.stopForward);
  const removeForwardRpc = useRpc(Rpc.removeForward);
  const reconnectHostRpc = useRpc(Rpc.reconnectHost);

  const [hostState, setHostState] = useState<PortalFullState | null>(null);
  const [remoteBundle, setRemoteBundle] = useState<AutoConnectBundle | null>(null);
  const [localCtrl, setLocalCtrl] = useState<{ port: number; state: PortalFullState } | null>(null);
  const [localChecked, setLocalChecked] = useState(false);

  const [selectedHostRefId, setSelectedHostRefId] = useState("");
  const [portText, setPortText] = useState("");
  const [pathText, setPathText] = useState("/");
  const [busy, setBusy] = useState(false);
  const [bridgeSession, setBridgeSession] = useState<{ hostRefId: string; sessionId: string } | null>(null);

  const isLocalHostView = useMemo(() => {
    if (!hostState) return false;
    if (localCtrl && localCtrl.state.hostId === hostState.hostId) return true;
    return false;
  }, [hostState, localCtrl]);

  // Effective controller state holding forwards & pairedHosts
  const controllerState = isLocalHostView ? hostState : (localCtrl?.state ?? null);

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

  // Periodically refresh local controller state when viewing a remote host (Portal · develop)
  useEffect(() => {
    if (!localCtrl || isLocalHostView) return;
    const timer = setInterval(() => {
      void fetchLocalJson<PortalFullState>(localCtrl.port, "/portal-local/v1/state", {}, 1_000)
        .then((next) => setLocalCtrl((prev) => (prev ? { port: prev.port, state: next } : prev)))
        .catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [isLocalHostView, localCtrl?.port]);

  // Case A: viewing remote host (e.g. `Portal · develop`) -> push its AutoConnectBundle to Mac local daemon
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
          ports: bundle.detectedPorts.map((p) => `${p.port}:${p.label}:${p.defaultPath}`),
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

  // Case B: viewing local host (e.g. `Portal · Mac`) -> auto-discover all online peers via workspace metadata
  useEffect(() => {
    if (!isLocalHostView) return;
    let cancelled = false;
    const discoverPeers = async () => {
      const onlinePeers = hosts.filter(
        (h) => h.status === "online" && h.serverId !== host.id && h.serverId !== hostState?.paseoServerId,
      );
      if (onlinePeers.length === 0) return;
      const bundles: AutoConnectBundle[] = [];
      for (const peer of onlinePeers) {
        try {
          const client = getPaseoClient(peer.serverId);
          const list = await client.workspaces.list();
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
      if (!cancelled && bundles.length > 0) {
        try {
          const res = await syncBundles({ bundles });
          if (!cancelled) setHostState(res.state);
        } catch {
          // Ignore transient sync failures.
        }
      }
    };
    void discoverPeers();
    return () => {
      cancelled = true;
    };
  }, [host.id, hostState?.paseoServerId, hosts, isLocalHostView, syncBundles]);

  // Auto-select remote host
  useEffect(() => {
    if (!controllerState) return;
    if (isLocalHostView) {
      if (!selectedHostRefId || !controllerState.pairedHosts.some((h) => h.id === selectedHostRefId)) {
        setSelectedHostRefId(controllerState.pairedHosts[0]?.id ?? "");
      }
    } else if (hostState) {
      const match = controllerState.pairedHosts.find((h) => h.hostId === hostState.hostId);
      if (match) {
        setSelectedHostRefId(match.id);
      }
    }
  }, [controllerState, hostState, isLocalHostView, selectedHostRefId]);

  // Automatic Paseo RPC binary bridge fallback when Direct/SSH/Relay are all unreachable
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
    } else if (targetHost.status === "connected" && targetHost.activeTransport && targetHost.activeTransport !== "paseo-rpc" && bridgeSession) {
      setBridgeSession(null);
    }
  }, [bridgeSession, hostState, isLocalHostView, localCtrl]);

  const detectedServices: Array<{
    service: DetectedPortService;
    hostRefId: string;
    hostLabel: string;
  }> = useMemo(() => {
    if (isLocalHostView && controllerState) {
      const items: Array<{ service: DetectedPortService; hostRefId: string; hostLabel: string }> = [];
      for (const h of controllerState.pairedHosts) {
        if (selectedHostRefId && controllerState.pairedHosts.length > 1 && h.id !== selectedHostRefId) {
          continue;
        }
        for (const svc of h.detectedPorts ?? []) {
          items.push({ service: svc, hostRefId: h.id, hostLabel: h.label });
        }
      }
      return items;
    }
    if (hostState) {
      const match = controllerState?.pairedHosts.find((h) => h.hostId === hostState.hostId);
      return hostState.detectedPorts.map((svc) => ({
        service: svc,
        hostRefId: match?.id ?? selectedHostRefId,
        hostLabel: hostState.hostLabel,
      }));
    }
    return [];
  }, [controllerState, hostState, isLocalHostView, selectedHostRefId]);

  const faultMessage = useCallback(
    (code?: string, fallback?: string) => {
      switch (code) {
        case "HOST_UNPAIRED":
          return t("faults.HOST_UNPAIRED");
        case "AUTH_INVALID":
          return t("faults.AUTH_INVALID");
        case "AUTH_REVOKED":
          return t("faults.AUTH_REVOKED");
        case "PORT_NOT_AUTHORIZED":
          return t("faults.PORT_NOT_AUTHORIZED");
        case "RELAY_UNREACHABLE":
          return t("faults.RELAY_UNREACHABLE");
        case "REMOTE_OFFLINE":
          return t("faults.REMOTE_OFFLINE");
        case "REMOTE_SERVICE_UNAVAILABLE":
          return t("faults.REMOTE_SERVICE_UNAVAILABLE");
        case "CONNECTION_INTERRUPTED":
          return t("faults.CONNECTION_INTERRUPTED");
        case "PROTOCOL_UNSUPPORTED":
          return t("faults.PROTOCOL_UNSUPPORTED");
        case "LOCAL_ORIGIN_REJECTED":
          return t("faults.LOCAL_ORIGIN_REJECTED");
        case "INVALID_STATIC_ROOT":
          return t("faults.INVALID_STATIC_ROOT");
        default:
          return fallback ?? code ?? "";
      }
    },
    [t],
  );

  const transportLabel = useCallback(
    (kind: TransportKind | null | undefined) => {
      if (!kind) return "";
      switch (kind) {
        case "direct":
          return t("transport.direct");
        case "ssh":
          return t("transport.ssh");
        case "relay":
          return t("transport.relay");
        case "paseo-rpc":
          return t("transport.paseo-rpc");
      }
    },
    [t],
  );

  const statusText = useCallback(
    (fwd: ForwardEntryState) => {
      switch (fwd.status) {
        case "active":
          return t("forwards.statusActive");
        case "starting":
          return t("forwards.statusStarting");
        case "reconnecting":
          return t("forwards.statusReconnecting");
        case "error":
          return t("forwards.statusError");
        default:
          return t("forwards.statusStopped");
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
    [getBundle, isLocalHostView, localCtrl, openForwardRpc, pathText, portText, remoteBundle, selectedHostRefId, t, toast],
  );

  const handleStop = useCallback(
    async (id: string) => {
      try {
        if (isLocalHostView) {
          const next = await stopForwardRpc({ id });
          setHostState(next);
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
          const next = await removeForwardRpc({ id });
          setHostState(next);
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
          const next = await reconnectHostRpc({ hostRefId });
          setHostState(next);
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

  const openBrowser = navigation?.openBrowser;
  const fallbackWorkspaceId = workspaceRefs[0]?.id ?? "";

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: colors.surface0,
      },
      content: {
        padding: layout.compact ? 14 : 24,
        gap: 16,
      },
      card: {
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 10,
        padding: layout.compact ? 12 : 16,
        gap: 12,
      },
      row: {
        flexDirection: "row" as const,
        flexWrap: "wrap" as const,
        alignItems: "center" as const,
        gap: 8,
      },
      input: {
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 6,
        paddingHorizontal: 10,
        paddingVertical: 7,
        color: colors.foreground,
        fontSize: 13,
        minWidth: 100,
      },
      badge: {
        paddingHorizontal: 7,
        paddingVertical: 2,
        borderRadius: 5,
        borderWidth: 1,
        borderColor: colors.border,
        backgroundColor: colors.surface2,
      },
      title: {
        color: colors.foreground,
        fontSize: 18,
        fontWeight: "700" as const,
      },
      sectionTitle: {
        color: colors.foreground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      muted: {
        color: colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [colors, layout.compact],
  );

  const activeForwards = controllerState?.forwards ?? [];

  return (
    <View style={styles.root}>
      {bridgeSession && localCtrl ? (
        <RpcBridgeRelay
          localControllerPort={localCtrl.port}
          hostRefId={bridgeSession.hostRefId}
          sessionId={bridgeSession.sessionId}
        />
      ) : null}

      <ScrollView contentContainerStyle={styles.content}>
        {/* Header */}
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Waypoints" size={20} color={colors.accent} />
            <Text style={styles.title}>{t("nav.title")}</Text>
            <Text style={styles.muted}>· {host.label}</Text>
          </View>
          <ActionButton
            label={t("quick.refresh")}
            onPress={() => void handleRefresh()}
            colors={colors}
          />
        </View>

        {/* Only shown when viewing a remote host and Mac local Portal daemon wasn't detected */}
        {localChecked && !isLocalHostView && !localCtrl ? (
          <View style={[styles.card, { borderColor: colors.accent }]}>
            <Text style={{ color: colors.foreground, fontSize: 13 }}>
              {t("banner.installMacHint")}
            </Text>
            <View style={styles.row}>
              <ActionButton
                label={t("banner.copyInstallCmd")}
                primary
                onPress={() => void handleCopy(MAC_INSTALL_CMD, t("banner.installCmdCopied"))}
                colors={colors}
              />
              <ActionButton
                label={t("banner.recheckLocal")}
                onPress={() => void checkLocal()}
                colors={colors}
              />
            </View>
          </View>
        ) : null}

        {/* Quick forward bar */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>{t("quick.title")}</Text>
          {isLocalHostView && (!controllerState || controllerState.pairedHosts.length === 0) ? (
            <Text style={styles.muted}>{t("quick.noRemoteHost")}</Text>
          ) : (
            <View style={{ gap: 10 }}>
              {isLocalHostView && controllerState && controllerState.pairedHosts.length > 1 ? (
                <View style={styles.row}>
                  {controllerState.pairedHosts.map((h) => (
                    <ActionButton
                      key={h.id}
                      label={
                        h.activeTransport
                          ? `${h.label} (${transportLabel(h.activeTransport)})`
                          : h.label
                      }
                      primary={selectedHostRefId === h.id}
                      onPress={() => setSelectedHostRefId(h.id)}
                      colors={colors}
                    />
                  ))}
                </View>
              ) : null}
              <View style={styles.row}>
                <TextInput
                  style={[styles.input, { width: 130 }]}
                  value={portText}
                  onChangeText={setPortText}
                  placeholder={t("quick.portPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                  keyboardType="number-pad"
                />
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 140 }]}
                  value={pathText}
                  onChangeText={setPathText}
                  placeholder={t("quick.pathPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                <ActionButton
                  label={busy ? t("quick.opening") : t("quick.openButton")}
                  primary
                  disabled={busy || !portText.trim()}
                  onPress={() => void handleOpen()}
                  colors={colors}
                />
              </View>
            </View>
          )}
        </View>

        {/* Auto-detected listening services */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>{t("detected.title")}</Text>
          {detectedServices.length === 0 ? (
            <Text style={styles.muted}>{t("detected.empty")}</Text>
          ) : (
            <View style={{ gap: 8 }}>
              {detectedServices.map(({ service, hostRefId, hostLabel }) => {
                const existingFwd = activeForwards.find(
                  (f) => f.remotePort === service.port && f.enabled && (!hostRefId || f.hostRefId === hostRefId),
                );
                return (
                  <View
                    key={`${hostRefId || hostLabel}:${service.port}`}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      flexWrap: "wrap",
                      padding: 12,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: existingFwd?.status === "active" ? colors.statusSuccess : colors.border,
                      backgroundColor: colors.surface0,
                      gap: 10,
                    }}
                  >
                    <View style={{ flex: 1, minWidth: 180, gap: 4 }}>
                      <View style={styles.row}>
                        <Text style={{ color: colors.accent, fontWeight: "700", fontSize: 13 }}>
                          :{service.port}
                        </Text>
                        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                          {service.label}
                        </Text>
                        {service.source === "agent" ? (
                          <View style={styles.badge}>
                            <Text style={{ color: colors.accent, fontSize: 10, fontWeight: "600" }}>
                              {t("detected.agentBadge")}
                            </Text>
                          </View>
                        ) : null}
                        {existingFwd?.activeTransport ? (
                          <View style={styles.badge}>
                            <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
                              {transportLabel(existingFwd.activeTransport)}
                            </Text>
                          </View>
                        ) : null}
                      </View>
                      <Text style={styles.muted}>
                        {hostLabel} · {service.processName} · {service.defaultPath}
                      </Text>
                      {existingFwd?.copyUrl ? (
                        <Text selectable style={{ color: colors.accent, fontSize: 12 }}>
                          {t("detected.forwardedPrefix")}: {existingFwd.copyUrl}
                        </Text>
                      ) : null}
                    </View>
                    <View style={styles.row}>
                      {existingFwd?.openUrl ? (
                        <ActionButton
                          label={t("detected.open")}
                          primary
                          onPress={() => void openExternalUrl(existingFwd.openUrl!)}
                          colors={colors}
                        />
                      ) : (
                        <ActionButton
                          label={t("detected.open")}
                          primary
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
                          onPress={() => void handleCopy(existingFwd.copyUrl!, t("forwards.copied"))}
                          colors={colors}
                        />
                      ) : null}
                      {existingFwd ? (
                        <ActionButton
                          label={t("forwards.stop")}
                          onPress={() => void handleStop(existingFwd.id)}
                          colors={colors}
                        />
                      ) : null}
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
            <View style={{ gap: 10 }}>
              {activeForwards.map((fwd) => (
                <View
                  key={fwd.id}
                  style={{
                    borderWidth: 1,
                    borderColor: colors.border,
                    borderRadius: 8,
                    padding: 12,
                    backgroundColor: colors.surface0,
                    gap: 8,
                  }}
                >
                  <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                    <View style={styles.row}>
                      <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                        {fwd.name} · {fwd.hostLabel} :{fwd.remotePort}
                      </Text>
                      {fwd.activeTransport ? (
                        <View style={styles.badge}>
                          <Text style={{ color: colors.foregroundMuted, fontSize: 10, fontWeight: "600" }}>
                            {transportLabel(fwd.activeTransport)}
                          </Text>
                        </View>
                      ) : null}
                    </View>
                    <Text
                      style={{
                        fontSize: 12,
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
                  {fwd.fault ? (
                    <Text style={{ color: colors.statusDanger, fontSize: 12 }}>
                      {faultMessage(fwd.fault.code, fwd.fault.message)}
                    </Text>
                  ) : null}
                  <View style={styles.row}>
                    {fwd.openUrl ? (
                      <ActionButton
                        label={t("forwards.open")}
                        primary
                        onPress={() => void openExternalUrl(fwd.openUrl!)}
                        colors={colors}
                      />
                    ) : (
                      <ActionButton
                        label={t("forwards.open")}
                        primary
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
                    {openBrowser && fwd.openUrl && fallbackWorkspaceId ? (
                      <ActionButton
                        label={t("forwards.openInApp")}
                        onPress={() =>
                          openBrowser({
                            url: fwd.openUrl!,
                            workspaceId: fallbackWorkspaceId,
                            serverId: host.id,
                          })
                        }
                        colors={colors}
                      />
                    ) : null}
                    {fwd.copyUrl ? (
                      <ActionButton
                        label={t("forwards.copy")}
                        onPress={() => void handleCopy(fwd.copyUrl!, t("forwards.copied"))}
                        colors={colors}
                      />
                    ) : null}
                    {fwd.status === "reconnecting" || fwd.status === "error" ? (
                      <ActionButton
                        label={t("forwards.reconnect")}
                        onPress={() => void handleReconnect(fwd.hostRefId)}
                        colors={colors}
                      />
                    ) : null}
                    {fwd.enabled ? (
                      <ActionButton
                        label={t("forwards.stop")}
                        onPress={() => void handleStop(fwd.id)}
                        colors={colors}
                      />
                    ) : null}
                    <ActionButton
                      label={t("forwards.remove")}
                      danger
                      onPress={() => void handleRemove(fwd.id)}
                      colors={colors}
                    />
                  </View>
                </View>
              ))}
            </View>
          </View>
        ) : null}
      </ScrollView>
    </View>
  );
}
