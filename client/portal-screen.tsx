import {
  openExternalUrl,
  useHosts,
  useRpc,
  useSubscription,
  useTranslation,
  useWorkspace,
  useWorkspaces,
  type PluginScreenProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import {
  Icon,
  Modal,
  ScrollView,
  TextInput,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import * as Rpc from "../shared/rpc.js";
import {
  PORTAL_WORKSPACE_METADATA_KEY,
  type ForwardEntryState,
  type PortalFullState,
  type WorkspacePreviewMetadata,
} from "../shared/types.js";
import { messages } from "./messages.js";

function WorkspacePreviewChip({
  reference,
  onPick,
  colors,
}: {
  reference: WorkspaceRef;
  onPick: (hostId: string, port: number, path: string, title: string, workspaceId: string) => void;
  colors: PluginScreenProps["theme"]["colors"];
}) {
  const workspace = useWorkspace(reference);
  const raw = workspace?.metadata?.[PORTAL_WORKSPACE_METADATA_KEY];
  if (!workspace || !Array.isArray(raw) || raw.length === 0) return null;
  const items = raw as WorkspacePreviewMetadata[];
  return (
    <View style={{ gap: 6 }}>
      {items.map((item) => (
        <View
          key={`${workspace.id}:${item.id}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
            gap: 8,
          }}
        >
          <View style={{ flex: 1, gap: 2 }}>
            <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
              {item.title}
            </Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
              {workspace.title ?? workspace.name ?? workspace.id} · :{item.port}
              {item.path} · {item.status}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            onPress={() => onPick(reference.hostId, item.port, item.path, item.title, workspace.id)}
            style={{
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text style={{ color: colors.foreground, fontSize: 12 }}>:{item.port}</Text>
          </Pressable>
        </View>
      ))}
    </View>
  );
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
        backgroundColor: primary
          ? colors.accent
          : danger
            ? colors.surface2
            : colors.surface2,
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

export function PortalScreen({ theme, host, layout, navigation }: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const workspaceRefs = useWorkspaces({ orderBy: "name" });
  const colors = theme.colors;

  const getState = useRpc(Rpc.getPortalState);
  const addPairedHost = useRpc(Rpc.addPairedHost);
  const removePairedHost = useRpc(Rpc.removePairedHost);
  const reconnectHost = useRpc(Rpc.reconnectHost);
  const refreshPairedHost = useRpc(Rpc.refreshPairedHost);
  const openForward = useRpc(Rpc.openForward);
  const stopForward = useRpc(Rpc.stopForward);
  const removeForward = useRpc(Rpc.removeForward);
  const setSharingEnabled = useRpc(Rpc.setRemoteSharingEnabled);
  const createPairing = useRpc(Rpc.createPairingOffer);
  const revokePairing = useRpc(Rpc.revokePairing);
  const rotateIdentity = useRpc(Rpc.rotateRemoteIdentity);
  const authorizeService = useRpc(Rpc.authorizeService);
  const revokeService = useRpc(Rpc.revokeAuthorizedService);
  const decidePreview = useRpc(Rpc.decideAgentPreview);
  const startStatic = useRpc(Rpc.startStaticPreview);
  const stopStatic = useRpc(Rpc.stopStaticPreview);

  const [state, setState] = useState<PortalFullState | null>(null);
  const [tab, setTab] = useState<"forwards" | "sharing">("forwards");
  const [selectedHostRefId, setSelectedHostRefId] = useState<string>("");
  const [portText, setPortText] = useState("8000");
  const [pathText, setPathText] = useState("/report/");
  const [nameText, setNameText] = useState("");
  const [busy, setBusy] = useState(false);

  // Sharing & pairing form state
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [pairLabelInput, setPairLabelInput] = useState("Mac Desktop");
  const [pairPortsInput, setPairPortsInput] = useState("8000");
  const [generatedCode, setGeneratedCode] = useState<string | null>(null);
  const [authPortInput, setAuthPortInput] = useState("8000");
  const [authPathInput, setAuthPathInput] = useState("/report/");
  const [authLabelInput, setAuthLabelInput] = useState("");
  const [staticDirInput, setStaticDirInput] = useState("");

  useEffect(() => {
    void getState({})
      .then((s) => setState(s))
      .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
  }, [getState, toast]);

  useSubscription(Rpc.subscribePortalState, {}, (next) => {
    setState(next);
  });

  useEffect(() => {
    if (!state) return;
    if (!selectedHostRefId && state.pairedHosts.length > 0) {
      setSelectedHostRefId(state.pairedHosts[0].id);
    } else if (
      selectedHostRefId &&
      !state.pairedHosts.some((h) => h.id === selectedHostRefId)
    ) {
      setSelectedHostRefId(state.pairedHosts[0]?.id ?? "");
    }
  }, [state, selectedHostRefId]);

  const faultMessage = useCallback(
    (code?: string, fallback?: string) => {
      if (!code) return fallback ?? "";
      const key = `faults.${code}` as keyof typeof messages;
      void key;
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
          return fallback ?? code;
      }
    },
    [t],
  );

  const handleOpen = useCallback(
    async (override?: {
      hostRefId: string;
      port: number;
      path: string;
      name?: string;
    }) => {
      const targetHost = override?.hostRefId ?? selectedHostRefId;
      const port = override?.port ?? Number(portText.trim());
      const path = (override?.path ?? pathText.trim()) || "/";
      const name = override?.name ?? (nameText.trim() || undefined);
      if (!targetHost) {
        toast.error(t("faults.HOST_UNPAIRED"));
        setTab("sharing");
        return;
      }
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        toast.error("Port must be 1–65535");
        return;
      }
      setBusy(true);
      try {
        const result = await openForward({
          hostRefId: targetHost,
          remotePort: port,
          path: path.startsWith("/") ? path : `/${path}`,
          name,
          preferredLocalPort: 0,
        });
        setState(result.state);
        if (result.launchUrl && (override || (state?.settings.defaultAutoOpen ?? true))) {
          await openExternalUrl(result.launchUrl);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [nameText, openForward, pathText, portText, selectedHostRefId, state?.settings.defaultAutoOpen, t, toast],
  );

  const handleCopy = useCallback(
    async (text: string, message: string) => {
      try {
        await copyText(text);
        toast.show(message, { variant: "success" });
      } catch {
        toast.error("Copy failed. Select and copy manually.");
      }
    },
    [toast],
  );

  const handleCreatePairing = useCallback(async () => {
    setBusy(true);
    try {
      const parsedPorts = pairPortsInput
        .split(/[,\s]+/)
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
      const res = await createPairing({
        label: pairLabelInput.trim() || "Mac Desktop",
        authorizePorts: parsedPorts.map((port) => ({
          port,
          label: `Port ${port}`,
          defaultPath: "/",
        })),
      });
      setState(res.state);
      setGeneratedCode(res.pairingCode);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [createPairing, pairLabelInput, pairPortsInput, toast]);

  const handlePairHost = useCallback(async () => {
    if (!pairCodeInput.trim()) return;
    setBusy(true);
    try {
      const res = await addPairedHost({ pairingCode: pairCodeInput.trim() });
      setState(res.state);
      setSelectedHostRefId(res.host.id);
      setPairCodeInput("");
      setTab("forwards");
      toast.show(`Paired: ${res.host.label}`, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [addPairedHost, pairCodeInput, toast]);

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
        minWidth: 96,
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

  return (
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <Icon name="Waypoints" size={20} color={colors.accent} />
            <Text style={styles.title}>{t("nav.title")}</Text>
            <Text style={styles.muted}>· {host.label}</Text>
          </View>
          <View style={styles.row}>
            <ActionButton
              label={t("tabs.forwards")}
              primary={tab === "forwards"}
              onPress={() => setTab("forwards")}
              colors={colors}
            />
            <ActionButton
              label={
                state && state.sharing.pendingAgentPreviews.length > 0
                  ? `${t("tabs.sharing")} (${state.sharing.pendingAgentPreviews.length})`
                  : t("tabs.sharing")
              }
              primary={tab === "sharing"}
              onPress={() => setTab("sharing")}
              colors={colors}
            />
          </View>
        </View>

        {tab === "forwards" ? (
          <>
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("quick.title")}</Text>
              {!state || state.pairedHosts.length === 0 ? (
                <View style={{ gap: 10 }}>
                  <Text style={styles.muted}>{t("quick.noHost")}</Text>
                  <View style={styles.row}>
                    <ActionButton
                      label={t("quick.addHostButton")}
                      primary
                      onPress={() => setTab("sharing")}
                      colors={colors}
                    />
                  </View>
                </View>
              ) : (
                <View style={{ gap: 10 }}>
                  <View style={styles.row}>
                    {state.pairedHosts.map((h) => (
                      <ActionButton
                        key={h.id}
                        label={`${h.label} (${h.status})`}
                        primary={selectedHostRefId === h.id}
                        onPress={() => setSelectedHostRefId(h.id)}
                        colors={colors}
                      />
                    ))}
                  </View>
                  <View style={styles.row}>
                    <TextInput
                      style={[styles.input, { width: 92 }]}
                      value={portText}
                      onChangeText={setPortText}
                      placeholder="8000"
                      placeholderTextColor={colors.foregroundMuted}
                      keyboardType="number-pad"
                    />
                    <TextInput
                      style={[styles.input, { flex: 1, minWidth: 120 }]}
                      value={pathText}
                      onChangeText={setPathText}
                      placeholder="/report/"
                      placeholderTextColor={colors.foregroundMuted}
                    />
                    <TextInput
                      style={[styles.input, { flex: 1, minWidth: 120 }]}
                      value={nameText}
                      onChangeText={setNameText}
                      placeholder={t("quick.nameLabel")}
                      placeholderTextColor={colors.foregroundMuted}
                    />
                    <ActionButton
                      label={busy ? t("quick.opening") : t("quick.openButton")}
                      primary
                      disabled={busy}
                      onPress={() => void handleOpen()}
                      colors={colors}
                    />
                  </View>
                </View>
              )}
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("forwards.title")}</Text>
              {!state || state.forwards.length === 0 ? (
                <Text style={styles.muted}>{t("forwards.empty")}</Text>
              ) : (
                <View style={{ gap: 10 }}>
                  {state.forwards.map((fwd) => (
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
                        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                          {fwd.name} · {fwd.hostLabel} :{fwd.remotePort}
                        </Text>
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
                        <ActionButton
                          label={t("forwards.reconnect")}
                          onPress={() => void reconnectHost({ hostRefId: fwd.hostRefId })}
                          colors={colors}
                        />
                        {fwd.enabled ? (
                          <ActionButton
                            label={t("forwards.stop")}
                            onPress={() =>
                              void stopForward({ id: fwd.id }).then(setState)
                            }
                            colors={colors}
                          />
                        ) : null}
                        <ActionButton
                          label={t("forwards.remove")}
                          danger
                          onPress={() =>
                            void removeForward({ id: fwd.id }).then(setState)
                          }
                          colors={colors}
                        />
                      </View>
                    </View>
                  ))}
                </View>
              )}
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("discovered.title")}</Text>
              {state?.pairedHosts.flatMap((h) =>
                h.remoteServices.map((svc) => (
                  <View
                    key={`${h.id}:${svc.port}`}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: colors.surface0,
                      gap: 8,
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                        {svc.label}
                      </Text>
                      <Text style={styles.muted}>
                        {h.label} · 127.0.0.1:{svc.port}
                        {svc.defaultPath} ({svc.source})
                      </Text>
                    </View>
                    <ActionButton
                      label={t("discovered.forwardOpen")}
                      primary
                      onPress={() =>
                        void handleOpen({
                          hostRefId: h.id,
                          port: svc.port,
                          path: svc.defaultPath,
                          name: svc.label,
                        })
                      }
                      colors={colors}
                    />
                  </View>
                )),
              )}
              {workspaceRefs.map((ref) => (
                <WorkspacePreviewChip
                  key={ref.key}
                  reference={ref}
                  colors={colors}
                  onPick={(_hostId, port, path, title) => {
                    setPortText(String(port));
                    setPathText(path);
                    setNameText(title);
                    toast.show(`${title} (:${port})`, { variant: "info" });
                  }}
                />
              ))}
              {(!state || state.pairedHosts.every((h) => h.remoteServices.length === 0)) &&
              hosts.length >= 0 ? (
                <Text style={styles.muted}>{t("discovered.empty")}</Text>
              ) : null}
            </View>
          </>
        ) : (
          <>
            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("sharing.pasteTitle")}</Text>
              <TextInput
                style={[styles.input, { width: "100%" }]}
                value={pairCodeInput}
                onChangeText={setPairCodeInput}
                placeholder={t("sharing.pastePlaceholder")}
                placeholderTextColor={colors.foregroundMuted}
              />
              <View style={styles.row}>
                <ActionButton
                  label={t("sharing.pairAction")}
                  primary
                  disabled={busy || !pairCodeInput.trim()}
                  onPress={() => void handlePairHost()}
                  colors={colors}
                />
              </View>
              {state && state.pairedHosts.length > 0 ? (
                <View style={{ gap: 8, marginTop: 4 }}>
                  <Text style={styles.sectionTitle}>{t("sharing.pairedHostsTitle")}</Text>
                  {state.pairedHosts.map((h) => (
                    <View
                      key={h.id}
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        borderWidth: 1,
                        borderColor: colors.border,
                        borderRadius: 8,
                        padding: 10,
                        backgroundColor: colors.surface0,
                        gap: 8,
                      }}
                    >
                      <View style={{ flex: 1, gap: 2 }}>
                        <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                          {h.label} · {h.status}
                        </Text>
                        <Text style={styles.muted}>
                          {h.relayEndpoint} · {h.routeIdPreview}
                        </Text>
                        {h.fault ? (
                          <Text style={{ color: colors.statusDanger, fontSize: 12 }}>
                            {faultMessage(h.fault.code, h.fault.message)}
                          </Text>
                        ) : null}
                      </View>
                      <View style={styles.row}>
                        <ActionButton
                          label={t("forwards.reconnect")}
                          onPress={() => void refreshPairedHost({ hostRefId: h.id })}
                          colors={colors}
                        />
                        <ActionButton
                          label={t("forwards.remove")}
                          danger
                          onPress={() => void removePairedHost({ hostRefId: h.id }).then(setState)}
                          colors={colors}
                        />
                      </View>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("sharing.title")}</Text>
              <Text style={styles.muted}>{t("sharing.enableHint")}</Text>
              <View style={styles.row}>
                <ActionButton
                  label={
                    state?.sharing.relayEnabled
                      ? `${t("sharing.status")}: ${state.sharing.relayStatus}`
                      : t("sharing.enable")
                  }
                  primary={!state?.sharing.relayEnabled}
                  onPress={() =>
                    void setSharingEnabled({ enabled: !state?.sharing.relayEnabled }).then(setState)
                  }
                  colors={colors}
                />
                {state?.sharing.routeIdPreview ? (
                  <Text style={styles.muted}>
                    {t("sharing.routeId")}: {state.sharing.routeIdPreview}
                  </Text>
                ) : null}
              </View>
              <View style={styles.row}>
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 140 }]}
                  value={pairLabelInput}
                  onChangeText={setPairLabelInput}
                  placeholder={t("sharing.pairLabelPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                <TextInput
                  style={[styles.input, { width: 150 }]}
                  value={pairPortsInput}
                  onChangeText={setPairPortsInput}
                  placeholder={t("sharing.pairPortsPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                <ActionButton
                  label={t("sharing.createPairing")}
                  primary
                  disabled={busy}
                  onPress={() => void handleCreatePairing()}
                  colors={colors}
                />
              </View>
              {state && state.sharing.activePairings.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={styles.sectionTitle}>{t("sharing.pairedClientsTitle")}</Text>
                  {state.sharing.activePairings.map((p) => (
                    <View
                      key={p.id}
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        padding: 8,
                        borderRadius: 6,
                        borderWidth: 1,
                        borderColor: colors.border,
                        backgroundColor: colors.surface0,
                      }}
                    >
                      <Text style={{ color: colors.foreground, fontSize: 12 }}>
                        {p.label} · sessions={p.activeSessions}
                      </Text>
                      <ActionButton
                        label={t("sharing.revoke")}
                        danger
                        onPress={() => void revokePairing({ pairingId: p.id }).then(setState)}
                        colors={colors}
                      />
                    </View>
                  ))}
                  <View style={styles.row}>
                    <ActionButton
                      label={t("sharing.rotateIdentity")}
                      danger
                      onPress={() => void rotateIdentity({}).then(setState)}
                      colors={colors}
                    />
                  </View>
                </View>
              ) : null}
            </View>

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("sharing.authorizedTitle")}</Text>
              <View style={styles.row}>
                <TextInput
                  style={[styles.input, { width: 88 }]}
                  value={authPortInput}
                  onChangeText={setAuthPortInput}
                  placeholder={t("sharing.portPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                  keyboardType="number-pad"
                />
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 100 }]}
                  value={authPathInput}
                  onChangeText={setAuthPathInput}
                  placeholder={t("sharing.pathPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 120 }]}
                  value={authLabelInput}
                  onChangeText={setAuthLabelInput}
                  placeholder={t("sharing.serviceNamePlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                <ActionButton
                  label={t("sharing.authorizePort")}
                  primary
                  onPress={() => {
                    const p = Number(authPortInput.trim());
                    if (!Number.isInteger(p) || p < 1 || p > 65535) {
                      toast.error("Port must be 1–65535");
                      return;
                    }
                    void authorizeService({
                      port: p,
                      targetHost: "127.0.0.1",
                      defaultPath: authPathInput.startsWith("/") ? authPathInput : `/${authPathInput}`,
                      label: authLabelInput.trim() || undefined,
                    }).then((s) => {
                      setState(s);
                      setAuthLabelInput("");
                    });
                  }}
                  colors={colors}
                />
              </View>
              {state?.sharing.authorizedServices.map((svc) => (
                <View
                  key={svc.id}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 12 }}>
                    {svc.label} · {svc.targetHost}:{svc.port}
                    {svc.defaultPath} ({svc.source})
                  </Text>
                  <ActionButton
                    label={t("sharing.revoke")}
                    danger
                    onPress={() => void revokeService({ id: svc.id }).then(setState)}
                    colors={colors}
                  />
                </View>
              ))}
            </View>

            {state && state.sharing.pendingAgentPreviews.length > 0 ? (
              <View style={styles.card}>
                <Text style={styles.sectionTitle}>{t("sharing.pendingTitle")}</Text>
                {state.sharing.pendingAgentPreviews.map((prev) => (
                  <View
                    key={prev.id}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: 10,
                      borderRadius: 8,
                      borderWidth: 1,
                      borderColor: colors.accent,
                      backgroundColor: colors.surface0,
                      gap: 8,
                    }}
                  >
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 13 }}>
                        {prev.title} (:{prev.port}
                        {prev.path})
                      </Text>
                      <Text style={styles.muted}>{prev.description ?? prev.workspaceCwd}</Text>
                    </View>
                    <View style={styles.row}>
                      <ActionButton
                        label={t("sharing.approve")}
                        primary
                        onPress={() =>
                          void decidePreview({ id: prev.id, decision: "approve" }).then(setState)
                        }
                        colors={colors}
                      />
                      <ActionButton
                        label={t("sharing.reject")}
                        danger
                        onPress={() =>
                          void decidePreview({ id: prev.id, decision: "reject" }).then(setState)
                        }
                        colors={colors}
                      />
                    </View>
                  </View>
                ))}
              </View>
            ) : null}

            <View style={styles.card}>
              <Text style={styles.sectionTitle}>{t("sharing.staticTitle")}</Text>
              <View style={styles.row}>
                <TextInput
                  style={[styles.input, { flex: 1, minWidth: 200 }]}
                  value={staticDirInput}
                  onChangeText={setStaticDirInput}
                  placeholder={t("sharing.staticDirPlaceholder")}
                  placeholderTextColor={colors.foregroundMuted}
                />
                <ActionButton
                  label={t("sharing.startStatic")}
                  primary
                  onPress={() => {
                    if (!staticDirInput.trim()) return;
                    void startStatic({ rootDir: staticDirInput.trim() })
                      .then((res) => {
                        setState(res.state);
                        setStaticDirInput("");
                        toast.show(`Static preview on :${res.port}`, { variant: "success" });
                      })
                      .catch((err) =>
                        toast.error(err instanceof Error ? err.message : String(err)),
                      );
                  }}
                  colors={colors}
                />
              </View>
              {state?.sharing.staticPreviews.map((sp) => (
                <View
                  key={sp.id}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    padding: 8,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: colors.border,
                    backgroundColor: colors.surface0,
                  }}
                >
                  <Text style={{ color: colors.foreground, fontSize: 12 }}>
                    {sp.label} (:{sp.port}) · {sp.rootDir}
                  </Text>
                  <ActionButton
                    label={t("sharing.stopStatic")}
                    danger
                    onPress={() => void stopStatic({ id: sp.id }).then(setState)}
                    colors={colors}
                  />
                </View>
              ))}
            </View>
          </>
        )}
      </ScrollView>

      <Modal
        title={t("sharing.pairingModalTitle")}
        open={generatedCode !== null}
        onOpenChange={(open) => {
          if (!open) setGeneratedCode(null);
        }}
      >
        <Modal.Content>
          <Text style={styles.muted}>{t("sharing.pairingModalHint")}</Text>
          <Text
            selectable
            style={{
              color: colors.foreground,
              backgroundColor: colors.surface0,
              padding: 12,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: colors.border,
              fontSize: 12,
            }}
          >
            {generatedCode ?? ""}
          </Text>
          <View style={styles.row}>
            <ActionButton
              label={t("sharing.copyCode")}
              primary
              onPress={() =>
                generatedCode
                  ? void handleCopy(generatedCode, t("sharing.codeCopied"))
                  : undefined
              }
              colors={colors}
            />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
