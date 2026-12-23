import {
  openExternalUrl,
  useAgent,
  useRpc,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
  type PluginButtonContentProps,
  type PluginChatFooterItemProps,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginWorkspacePanelProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  ScrollView,
  TextInput,
  WorkspaceRowBadge,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import * as Rpc from "../shared/rpc.js";
import type { DetectedPortService, ForwardEntryState, PortalFullState } from "../shared/types.js";
import {
  ExternalBrowserModal,
  discoverLocalControllerQuick,
  type ExternalBrowserTarget,
} from "./external-browser-modal.js";
import { ensureWorkspaceHeaderButton } from "./header-button.js";
import { messages } from "./messages.js";
import {
  formatErrorMessage,
  groupDetectedPortsForWorkspace,
  normalizeLocalPath,
} from "./portal-helpers.js";
import { PortalPortsView } from "./portal-screen.js";
import { matchesWorkspaceDir, useSharedPortalState } from "./shared-state.js";

export { PortalWebWorkspacePanel } from "./web-viewer.js";

export interface PortalWorkspacePanelParams {
  readonly port?: number;
  readonly path?: string;
}

async function openForwardViaLocalController(
  ctrl: { port: number; state: PortalFullState },
  bundle: unknown,
  target: ExternalBrowserTarget,
): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`http://127.0.0.1:${ctrl.port}/portal-local/v1/forwards/open`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Paseo-Portal-Local": "1",
      },
      body: JSON.stringify({
        bundle,
        remotePort: target.port,
        path: normalizeLocalPath(target.path),
        name: target.label,
        preferredLocalPort: 0,
        visibility: "private",
      }),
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
    const payload = (await res.json()) as {
      forward: ForwardEntryState;
      launchUrl: string | null;
      displayUrl: string | null;
      state: PortalFullState;
    };
    return payload.launchUrl ?? payload.displayUrl ?? null;
  } finally {
    clearTimeout(timer);
  }
}

function useSmartExternalOpen(
  hostState: PortalFullState | null,
  onAfterOpen?: (target: ExternalBrowserTarget) => void,
) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const getBundle = useRpc(Rpc.getAutoConnectBundle);
  const [openingPort, setOpeningPort] = useState<number | null>(null);
  const [extTarget, setExtTarget] = useState<ExternalBrowserTarget | null>(null);

  const openViaFoundController = useCallback(
    async (
      found: { port: number; state: PortalFullState },
      target: ExternalBrowserTarget,
    ): Promise<boolean> => {
      const cleanPath = normalizeLocalPath(target.path);
      if (hostState && found.state.hostId === hostState.hostId) {
        await openExternalUrl(`http://127.0.0.1:${target.port}${cleanPath}`);
        onAfterOpen?.(target);
        return true;
      }
      const bundle = await getBundle({});
      const launchUrl = await openForwardViaLocalController(found, bundle, {
        ...target,
        path: cleanPath,
      });
      if (!launchUrl) {
        throw new Error(t("detected.openFailed"));
      }
      await openExternalUrl(launchUrl);
      toast.show(t("forwards.openedInBrowser"), { variant: "success" });
      onAfterOpen?.(target);
      return true;
    },
    [getBundle, hostState, onAfterOpen, t, toast],
  );

  const openSmartExternal = useCallback(
    async (svc: DetectedPortService): Promise<void> => {
      const target: ExternalBrowserTarget = {
        port: svc.port,
        path: normalizeLocalPath(svc.defaultPath),
        label: svc.label,
        bindScope: svc.bindScope,
      };
      setOpeningPort(svc.port);
      try {
        const found = await discoverLocalControllerQuick(400);
        if (found) {
          await openViaFoundController(found, target);
          return;
        }
        setExtTarget(target);
      } catch (err) {
        toast.error(formatErrorMessage(err, t("detected.openFailed")));
      } finally {
        setOpeningPort((cur) => (cur === svc.port ? null : cur));
      }
    },
    [openViaFoundController, t, toast],
  );

  const handleDetectedLocalController = useCallback(
    async (found: { port: number; state: PortalFullState }) => {
      if (!extTarget) return;
      const target = extTarget;
      try {
        await openViaFoundController(found, target);
        setExtTarget(null);
      } catch (err) {
        toast.error(formatErrorMessage(err, t("detected.openFailed")));
      }
    },
    [extTarget, openViaFoundController, t, toast],
  );

  return {
    openingPort,
    extTarget,
    setExtTarget,
    openSmartExternal,
    handleDetectedLocalController,
  };
}

export function PortalWorkspacePanel(props: PluginWorkspacePanelProps<PortalWorkspacePanelParams>) {
  const workspace = useWorkspace(props.workspaceId);
  const layout = useWorkspaceLayout(props.workspaceId);
  useEffect(() => {
    ensureWorkspaceHeaderButton(props.workspaceId, props.host.id);
  }, [props.workspaceId, props.host.id]);

  return (
    <PortalPortsView
      key={props.host.id}
      theme={props.theme}
      host={props.host}
      layout={props.layout}
      navigation={props.navigation}
      activeWorkspaceId={props.workspaceId}
      filterWorkspaceCwd={workspace?.directory}
      initialPort={props.params?.port}
      initialPath={props.params?.path}
      initialRevision={props.revision}
      onOpenWebBeside={(port, path, title) => {
        layout.open(
          {
            panelId: "portal-web",
            params: { port, path: normalizeLocalPath(path), title },
          },
          { placement: { type: "beside" } },
        );
      }}
      compactHeader
    />
  );
}

export function PortalWorkspaceBadge({ host, workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const state = useSharedPortalState(host.id);
  const workspace = useWorkspace(workspaceId);
  useEffect(() => {
    ensureWorkspaceHeaderButton(workspaceId, host.id);
  }, [workspaceId, host.id]);

  if (!state || !workspace?.directory) return null;
  const ports = state.detectedPorts.filter(
    (svc) => !svc.ignored && matchesWorkspaceDir(svc, workspace.directory),
  );
  if (ports.length === 0) return null;
  const label = ports.length === 1 ? `:${ports[0].port}` : `:${ports[0].port} +${ports.length - 1}`;
  return <WorkspaceRowBadge icon="Waypoints" tone="success" label={label} />;
}

function popoverButtonStyle(
  state: { pressed: boolean; hovered?: boolean },
  base: ViewStyle,
): ViewStyle {
  return {
    ...base,
    opacity: state.pressed ? 0.72 : state.hovered ? 0.92 : 1,
    transform: [{ scale: state.pressed ? 0.97 : 1 }],
    ...({ cursor: "pointer" } as ViewStyle),
  };
}

function statusDotColor(
  svc: DetectedPortService,
  colors: PluginButtonContentProps["theme"]["colors"],
): string {
  if (typeof svc.httpStatus === "number") {
    return svc.httpStatus < 400 ? colors.statusSuccess : colors.statusWarning;
  }
  return colors.accent;
}

function HeaderPortRow({
  svc,
  theme,
  opening,
  onSplit,
  onExternal,
  onCopy,
}: {
  svc: DetectedPortService;
  theme: PluginButtonContentProps["theme"];
  opening: boolean;
  onSplit: () => void;
  onExternal: () => void;
  onCopy?: () => void;
}) {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const cleanPath = normalizeLocalPath(svc.defaultPath);
  const showPath = cleanPath !== "/";
  const [hoveredRow, setHoveredRow] = useState(false);

  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 8,
        paddingVertical: 7,
        borderRadius: 7,
        borderWidth: 1,
        borderColor: hoveredRow ? colors.accent : colors.border,
        backgroundColor: hoveredRow ? colors.surface2 : colors.surface0,
        gap: 8,
      }}
    >
      <Pressable
        accessibilityRole="button"
        onPress={onSplit}
        onHoverIn={() => setHoveredRow(true)}
        onHoverOut={() => setHoveredRow(false)}
        style={(pressState) => ({
          flex: 1,
          minWidth: 0,
          gap: 3,
          opacity: pressState.pressed ? 0.72 : 1,
          ...({ cursor: "pointer" } as ViewStyle),
        })}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 3.5,
              backgroundColor: statusDotColor(svc, colors),
            }}
          />
          <Text
            style={{
              color: colors.accent,
              fontSize: 12,
              fontWeight: "700",
              fontFamily: "monospace",
              fontVariant: ["tabular-nums"],
            }}
          >
            :{svc.port}
          </Text>
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: colors.foreground, fontSize: 12, fontWeight: "600" }}
          >
            {svc.label}
          </Text>
        </View>
        {typeof svc.httpStatus === "number" || svc.bindScope === "network" || showPath ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexWrap: "wrap", paddingLeft: 13 }}>
            {typeof svc.httpStatus === "number" ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor: colors.surface1,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text
                  style={{
                    fontSize: 9,
                    fontWeight: "700",
                    fontVariant: ["tabular-nums"],
                    color: svc.httpStatus < 400 ? colors.statusSuccess : colors.statusWarning,
                  }}
                >
                  HTTP {svc.httpStatus}
                </Text>
              </View>
            ) : null}
            {svc.bindScope === "network" ? (
              <View
                style={{
                  paddingHorizontal: 5,
                  paddingVertical: 1,
                  borderRadius: 4,
                  backgroundColor: colors.surface1,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Text style={{ fontSize: 9, fontWeight: "700", color: colors.foregroundMuted }}>
                  {t("row.networkBadge")}
                </Text>
              </View>
            ) : null}
            {showPath ? (
              <Text
                numberOfLines={1}
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 10,
                  fontFamily: "monospace",
                  flexShrink: 1,
                }}
              >
                {cleanPath}
              </Text>
            ) : null}
          </View>
        ) : null}
      </Pressable>

      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Pressable
          accessibilityRole="button"
          onPress={onSplit}
          style={(pressState) => {
            const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
            return popoverButtonStyle(
              { pressed, hovered },
              {
                paddingHorizontal: 8,
                paddingVertical: 4,
                borderRadius: 5,
                backgroundColor: hovered ? colors.surface2 : colors.surface1,
                borderWidth: 1,
                borderColor: hovered ? colors.accent : colors.border,
              },
            );
          }}
        >
          {(pressState) => {
            const { hovered } = pressState as { pressed: boolean; hovered?: boolean };
            return (
              <Text
                style={{
                  color: hovered ? colors.accent : colors.foreground,
                  fontSize: 11,
                  fontWeight: "600",
                }}
              >
                {t("header.split")}
              </Text>
            );
          }}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("row.externalBrowser")}
          disabled={opening}
          onPress={onExternal}
          style={(pressState) => {
            const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
            return popoverButtonStyle(
              { pressed, hovered },
              {
                paddingHorizontal: 5,
                paddingVertical: 4,
                borderRadius: 5,
                backgroundColor: hovered ? colors.surface2 : colors.surface1,
                borderWidth: 1,
                borderColor: hovered ? colors.accent : colors.border,
                opacity: opening ? 0.5 : 1,
              },
            );
          }}
        >
          <Icon name="ArrowUpRight" size={13} color={colors.foregroundMuted} />
        </Pressable>
        {onCopy ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t("forwards.copy")}
            onPress={onCopy}
            style={(pressState) => {
              const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
              return popoverButtonStyle(
                { pressed, hovered },
                {
                  paddingHorizontal: 5,
                  paddingVertical: 4,
                  borderRadius: 5,
                  backgroundColor: hovered ? colors.surface2 : colors.surface1,
                  borderWidth: 1,
                  borderColor: hovered ? colors.accent : colors.border,
                },
              );
            }}
          >
            <Icon name="Copy" size={12} color={colors.foregroundMuted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

export function HeaderPortsPopover(props: PluginButtonContentProps) {
  const { theme, host, workspaceId, close } = props;
  const { t } = useTranslation(messages);
  const toast = useToast();
  const colors = theme.colors;
  const state = useSharedPortalState(host.id);
  const workspace = useWorkspace(workspaceId);
  const layout = useWorkspaceLayout(workspaceId);

  const [localCtrl, setLocalCtrl] = useState<{ port: number; state: PortalFullState } | null>(null);
  const [quickPort, setQuickPort] = useState("");
  const [quickPath, setQuickPath] = useState("/");

  useEffect(() => {
    let cancelled = false;
    void discoverLocalControllerQuick(300)
      .then((found) => {
        if (!cancelled) setLocalCtrl(found);
      })
      .catch(() => {
        if (!cancelled) setLocalCtrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [host.id]);

  const isLocalSelf = Boolean(localCtrl && state?.hostId && localCtrl.state.hostId === state.hostId);
  const modePositive = isLocalSelf || Boolean(localCtrl);
  const modeLabel = isLocalSelf
    ? t("header.modeLocal")
    : localCtrl
      ? t("header.modeConnected")
      : t("header.modePreview");

  const openWebBeside = useCallback(
    (port: number, path?: string, title?: string) => {
      try {
        layout.open(
          {
            panelId: "portal-web",
            params: {
              port,
              path: normalizeLocalPath(path),
              ...(title ? { title } : {}),
            },
          },
          { placement: { type: "beside" } },
        );
      } catch (err) {
        toast.error(formatErrorMessage(err, t("detected.openFailed")));
      } finally {
        close();
      }
    },
    [close, layout, t, toast],
  );

  const handleOpenConsole = useCallback(() => {
    try {
      layout.open({ panelId: "ports" }, { placement: { type: "beside" } });
    } catch (err) {
      toast.error(formatErrorMessage(err));
    } finally {
      close();
    }
  }, [close, layout, toast]);

  const handleCopyServiceUrl = useCallback(
    (svc: DetectedPortService) => {
      const url = `http://127.0.0.1:${svc.port}${normalizeLocalPath(svc.defaultPath)}`;
      void copyText(url)
        .then(() => {
          toast.show(t("forwards.copied"), { variant: "success" });
          close();
        })
        .catch((err) => {
          toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
          close();
        });
    },
    [close, t, toast],
  );

  const handleQuickSplit = useCallback(() => {
    const port = Number(quickPort.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      toast.error(t("quick.invalidPort"));
      return;
    }
    openWebBeside(port, quickPath);
  }, [openWebBeside, quickPath, quickPort, t, toast]);

  const {
    openingPort,
    extTarget,
    setExtTarget,
    openSmartExternal,
    handleDetectedLocalController,
  } = useSmartExternalOpen(state, () => close());

  const { workspacePorts, otherPorts } = groupDetectedPortsForWorkspace(
    state?.detectedPorts ?? [],
    workspace?.directory,
  );
  const hasAnyPorts = workspacePorts.length > 0 || otherPorts.length > 0;

  return (
    <View
      style={{
        minWidth: 332,
        maxWidth: 392,
        padding: 12,
        gap: 10,
        backgroundColor: colors.surface1,
      }}
    >
      {/* Header Row */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Icon name="Waypoints" size={14} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
            {t("header.buttonLabel")}
          </Text>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 4,
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: modePositive ? colors.statusSuccess : colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: modePositive ? colors.statusSuccess : colors.accent,
              }}
            />
            <Text
              style={{
                fontSize: 10,
                fontWeight: "600",
                color: modePositive ? colors.statusSuccess : colors.foregroundMuted,
              }}
            >
              {modeLabel}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={handleOpenConsole}
          style={(pressState) => {
            const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
            return popoverButtonStyle(
              { pressed, hovered },
              {
                paddingHorizontal: 7,
                paddingVertical: 3,
                borderRadius: 5,
                backgroundColor: hovered ? colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: hovered ? colors.border : "transparent",
              },
            );
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {t("header.openPortalScreen")} ↗
          </Text>
        </Pressable>
      </View>

      {/* Unified Quick Open Omnibox */}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 8,
            backgroundColor: colors.surface0,
            overflow: "hidden",
          }}
        >
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 11,
              fontFamily: "monospace",
              paddingLeft: 8,
            }}
          >
            :
          </Text>
          <TextInput
            value={quickPort}
            onChangeText={setQuickPort}
            keyboardType="number-pad"
            onSubmitEditing={handleQuickSplit}
            placeholder={t("header.quickPortPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            style={{
              width: 58,
              paddingHorizontal: 4,
              paddingVertical: 5,
              color: colors.accent,
              fontSize: 12,
              fontWeight: "700",
              fontFamily: "monospace",
              fontVariant: ["tabular-nums"],
            }}
          />
          <View style={{ width: 1, alignSelf: "stretch", backgroundColor: colors.border }} />
          <TextInput
            value={quickPath}
            onChangeText={setQuickPath}
            onSubmitEditing={handleQuickSplit}
            placeholder={t("header.quickPathPlaceholder")}
            placeholderTextColor={colors.foregroundMuted}
            style={{
              flex: 1,
              minWidth: 64,
              paddingHorizontal: 8,
              paddingVertical: 5,
              color: colors.foreground,
              fontSize: 12,
              fontFamily: "monospace",
            }}
          />
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={handleQuickSplit}
          style={(pressState) =>
            popoverButtonStyle(pressState as { pressed: boolean; hovered?: boolean }, {
              paddingHorizontal: 10,
              paddingVertical: 6,
              borderRadius: 6,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.accent,
            })
          }
        >
          <Text style={{ color: colors.accent, fontSize: 11, fontWeight: "600" }}>
            {t("header.split")}
          </Text>
        </Pressable>
      </View>

      {/* Grouped Services */}
      {!hasAnyPorts ? (
        <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 18, gap: 6 }}>
          <Icon name="Waypoints" size={20} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("header.empty")}</Text>
        </View>
      ) : (
        <ScrollView style={{ maxHeight: 340 }} contentContainerStyle={{ gap: 8 }}>
          {workspacePorts.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 10,
                    fontWeight: "700",
                    textTransform: "uppercase",
                    letterSpacing: 0.4,
                  }}
                >
                  {t("header.workspaceGroup")}
                </Text>
                <View
                  style={{
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 999,
                    backgroundColor: colors.surface2,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: 9,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {workspacePorts.length}
                  </Text>
                </View>
              </View>
              {workspacePorts.map((svc) => (
                <HeaderPortRow
                  key={`ws:${svc.port}`}
                  svc={svc}
                  theme={theme}
                  opening={openingPort === svc.port}
                  onSplit={() => openWebBeside(svc.port, svc.defaultPath, svc.label)}
                  onExternal={() => void openSmartExternal(svc)}
                  onCopy={() => handleCopyServiceUrl(svc)}
                />
              ))}
            </View>
          ) : null}

          {otherPorts.length > 0 ? (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 10,
                    fontWeight: "700",
                    textTransform: "uppercase",
                    letterSpacing: 0.4,
                  }}
                >
                  {t("header.globalGroup")}
                </Text>
                <View
                  style={{
                    paddingHorizontal: 5,
                    paddingVertical: 1,
                    borderRadius: 999,
                    backgroundColor: colors.surface2,
                    borderWidth: 1,
                    borderColor: colors.border,
                  }}
                >
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: 9,
                      fontWeight: "700",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {otherPorts.length}
                  </Text>
                </View>
              </View>
              {otherPorts.map((svc) => (
                <HeaderPortRow
                  key={`gl:${svc.port}`}
                  svc={svc}
                  theme={theme}
                  opening={openingPort === svc.port}
                  onSplit={() => openWebBeside(svc.port, svc.defaultPath, svc.label)}
                  onExternal={() => void openSmartExternal(svc)}
                  onCopy={() => handleCopyServiceUrl(svc)}
                />
              ))}
            </View>
          ) : null}
        </ScrollView>
      )}

      <ExternalBrowserModal
        open={extTarget !== null}
        onOpenChange={(open) => {
          if (!open) setExtTarget(null);
        }}
        target={extTarget}
        hostLabel={state?.hostLabel || host.label}
        currentHostId={host.id}
        tailscaleIp={state?.tailscaleIp ?? null}
        theme={theme}
        onDetectedLocalController={handleDetectedLocalController}
        onOpenPreview={(tgt) => {
          setExtTarget(null);
          openWebBeside(tgt.port, tgt.path, tgt.label);
        }}
      />
    </View>
  );
}

function ComposerPortsPopover({
  theme,
  host,
  workspaceId,
  close,
}: PluginComposerPillPopoverProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const state = useSharedPortalState(host.id);
  const workspace = useWorkspace(workspaceId);
  const layout = useWorkspaceLayout(workspaceId);
  const colors = theme.colors;
  const ports = groupDetectedPortsForWorkspace(
    state?.detectedPorts ?? [],
    workspace?.directory,
  ).workspacePorts;

  const openWebBeside = useCallback(
    (port: number, path?: string, title?: string) => {
      try {
        layout.open(
          {
            panelId: "portal-web",
            params: {
              port,
              path: normalizeLocalPath(path),
              ...(title ? { title } : {}),
            },
          },
          { placement: { type: "beside" } },
        );
      } catch (err) {
        toast.error(formatErrorMessage(err, t("detected.openFailed")));
      } finally {
        close();
      }
    },
    [close, layout, t, toast],
  );

  const {
    openingPort,
    extTarget,
    setExtTarget,
    openSmartExternal,
    handleDetectedLocalController,
  } = useSmartExternalOpen(state, () => close());

  return (
    <View style={{ padding: 12, gap: 8, minWidth: 312, maxWidth: 372, backgroundColor: colors.surface1 }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
          <Icon name="Waypoints" size={14} color={colors.accent} />
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
            {t("pill.popoverTitle")}
          </Text>
          <View
            style={{
              paddingHorizontal: 5,
              paddingVertical: 1,
              borderRadius: 999,
              backgroundColor: colors.surface2,
              borderWidth: 1,
              borderColor: colors.border,
            }}
          >
            <Text
              style={{
                color: colors.foregroundMuted,
                fontSize: 9,
                fontWeight: "700",
                fontVariant: ["tabular-nums"],
              }}
            >
              {ports.length}
            </Text>
          </View>
        </View>
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            try {
              layout.open({ panelId: "ports" }, { placement: { type: "beside" } });
            } catch (err) {
              toast.error(formatErrorMessage(err));
            } finally {
              close();
            }
          }}
          style={(pressState) => {
            const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
            return popoverButtonStyle(
              { pressed, hovered },
              {
                paddingHorizontal: 6,
                paddingVertical: 3,
                borderRadius: 5,
                backgroundColor: hovered ? colors.surface2 : "transparent",
                borderWidth: 1,
                borderColor: hovered ? colors.border : "transparent",
              },
            );
          }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {t("header.allPorts")}
          </Text>
        </Pressable>
      </View>

      {ports.length === 0 ? (
        <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 16, gap: 6 }}>
          <Icon name="Waypoints" size={18} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("pill.empty")}</Text>
        </View>
      ) : (
        <View style={{ gap: 6 }}>
          {ports.map((svc) => {
            const serviceUrl = `http://127.0.0.1:${svc.port}${normalizeLocalPath(svc.defaultPath)}`;
            return (
              <HeaderPortRow
                key={svc.port}
                svc={svc}
                theme={theme}
                opening={openingPort === svc.port}
                onSplit={() => openWebBeside(svc.port, svc.defaultPath, svc.label)}
                onExternal={() => void openSmartExternal(svc)}
                onCopy={() => {
                  void copyText(serviceUrl)
                    .then(() => {
                      toast.show(t("forwards.copied"), { variant: "success" });
                      close();
                    })
                    .catch((err) => {
                      toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
                      close();
                    });
                }}
              />
            );
          })}
        </View>
      )}

      <ExternalBrowserModal
        open={extTarget !== null}
        onOpenChange={(open) => {
          if (!open) setExtTarget(null);
        }}
        target={extTarget}
        hostLabel={state?.hostLabel || host.label}
        currentHostId={host.id}
        tailscaleIp={state?.tailscaleIp ?? null}
        theme={theme}
        onDetectedLocalController={handleDetectedLocalController}
        onOpenPreview={(tgt) => {
          setExtTarget(null);
          openWebBeside(tgt.port, tgt.path, tgt.label);
        }}
      />
    </View>
  );
}

export function PortalComposerPill({
  host,
  workspaceId,
  agentId,
  openPopover,
}: PluginComposerPillItemProps) {
  const state = useSharedPortalState(host.id);
  const workspace = useWorkspace(workspaceId);
  const agent = useAgent(agentId);
  useEffect(() => {
    ensureWorkspaceHeaderButton(workspaceId, host.id);
  }, [workspaceId, host.id]);

  if (!state) return null;
  const matchDir = agent?.cwd || workspace?.directory;
  const ports = state.detectedPorts.filter(
    (svc) => !svc.ignored && matchesWorkspaceDir(svc, matchDir),
  );
  if (ports.length === 0) return null;
  const label =
    ports.length === 1
      ? `:${ports[0].port} ${ports[0].label}`
      : `:${ports[0].port} +${ports.length - 1}`;
  return (
    <ComposerPill
      icon="Waypoints"
      label={label}
      onPress={() => openPopover(ComposerPortsPopover)}
    />
  );
}

function ChatFooterInner({
  theme,
  host,
  workspaceId,
}: {
  theme: PluginChatFooterItemProps["theme"];
  host: PluginChatFooterItemProps["host"];
  workspaceId: string;
}) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const colors = theme.colors;
  const state = useSharedPortalState(host.id);
  const workspace = useWorkspace(workspaceId);
  const layout = useWorkspaceLayout(workspaceId);
  const wsDir = workspace?.directory?.trim() || "";

  const scopedPorts = useMemo(() => {
    if (!state) return [];
    return state.detectedPorts.filter((svc) => {
      if (svc.ignored) return false;
      if (wsDir) return matchesWorkspaceDir(svc, wsDir);
      return true;
    });
  }, [state, wsDir]);

  const seenPortsRef = useRef<Set<string> | null>(null);
  const dismissedRef = useRef<Set<string>>(new Set());
  const [pendingPorts, setPendingPorts] = useState<string[]>([]);

  useEffect(() => {
    ensureWorkspaceHeaderButton(workspaceId, host.id);
  }, [workspaceId, host.id]);

  useEffect(() => {
    if (!state) return;
    if (seenPortsRef.current === null) {
      seenPortsRef.current = new Set(scopedPorts.map((svc) => String(svc.port)));
      return;
    }
    const newlyFound: string[] = [];
    for (const svc of scopedPorts) {
      const key = String(svc.port);
      if (!seenPortsRef.current.has(key)) {
        seenPortsRef.current.add(key);
        if (!dismissedRef.current.has(key)) {
          newlyFound.push(key);
        }
      }
    }
    if (newlyFound.length > 0) {
      setPendingPorts((prev) => {
        const merged = [...prev];
        for (const key of newlyFound) {
          if (!merged.includes(key)) merged.push(key);
        }
        return merged;
      });
    }
  }, [scopedPorts, state]);

  const dismissPort = useCallback((port: number) => {
    const key = String(port);
    dismissedRef.current.add(key);
    setPendingPorts((prev) => prev.filter((item) => item !== key));
  }, []);

  const openWebBeside = useCallback(
    (port: number, path?: string, title?: string) => {
      try {
        layout.open(
          {
            panelId: "portal-web",
            params: {
              port,
              path: normalizeLocalPath(path),
              ...(title ? { title } : {}),
            },
          },
          { placement: { type: "beside" } },
        );
      } catch (err) {
        toast.error(formatErrorMessage(err, t("detected.openFailed")));
      }
    },
    [layout, t, toast],
  );

  const {
    openingPort,
    extTarget,
    setExtTarget,
    openSmartExternal,
    handleDetectedLocalController,
  } = useSmartExternalOpen(state, (target) => dismissPort(target.port));

  const activeService = (() => {
    if (!state || pendingPorts.length === 0) return null;
    for (const key of pendingPorts) {
      if (dismissedRef.current.has(key)) continue;
      const found = scopedPorts.find((svc) => String(svc.port) === key);
      if (found) return found;
    }
    return null;
  })();

  if (!activeService && extTarget === null) return null;

  return (
    <View>
      {activeService ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            paddingHorizontal: 10,
            paddingVertical: 6,
            marginVertical: 4,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 160 }}>
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: statusDotColor(activeService, colors),
              }}
            />
            <Text
              numberOfLines={1}
              style={{ flex: 1, color: colors.foreground, fontSize: 12, fontWeight: "600" }}
            >
              <Text style={{ color: colors.foregroundMuted, fontWeight: "500" }}>
                {t("chatFooter.newService")}
              </Text>{" "}
              <Text
                style={{
                  color: colors.accent,
                  fontWeight: "700",
                  fontFamily: "monospace",
                  fontVariant: ["tabular-nums"],
                }}
              >
                :{activeService.port}
              </Text>{" "}
              {activeService.label}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                openWebBeside(activeService.port, activeService.defaultPath, activeService.label);
                dismissPort(activeService.port);
              }}
              style={(pressState) => {
                const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                return popoverButtonStyle(
                  { pressed, hovered },
                  {
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 5,
                    backgroundColor: hovered ? colors.surface2 : colors.surface0,
                    borderWidth: 1,
                    borderColor: hovered ? colors.accent : colors.border,
                  },
                );
              }}
            >
              {(pressState) => {
                const { hovered } = pressState as { pressed: boolean; hovered?: boolean };
                return (
                  <Text
                    style={{
                      color: hovered ? colors.accent : colors.foreground,
                      fontSize: 11,
                      fontWeight: "600",
                    }}
                  >
                    {t("chatFooter.openSplit")}
                  </Text>
                );
              }}
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={openingPort === activeService.port}
              onPress={() => void openSmartExternal(activeService)}
              style={(pressState) => {
                const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                return popoverButtonStyle(
                  { pressed, hovered },
                  {
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 5,
                    backgroundColor: hovered ? colors.surface2 : colors.surface0,
                    borderWidth: 1,
                    borderColor: hovered ? colors.accent : colors.border,
                    opacity: openingPort === activeService.port ? 0.5 : 1,
                  },
                );
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
                {t("chatFooter.openExternal")}
              </Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("chatFooter.dismiss")}
              onPress={() => dismissPort(activeService.port)}
              style={(pressState) => {
                const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
                return popoverButtonStyle(
                  { pressed, hovered },
                  {
                    paddingHorizontal: 4,
                    paddingVertical: 3,
                    borderRadius: 5,
                    backgroundColor: hovered ? colors.surface2 : "transparent",
                    borderWidth: 1,
                    borderColor: hovered ? colors.border : "transparent",
                  },
                );
              }}
            >
              <Icon name="X" size={12} color={colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      ) : null}

      <ExternalBrowserModal
        open={extTarget !== null}
        onOpenChange={(open) => {
          if (!open) setExtTarget(null);
        }}
        target={extTarget}
        hostLabel={state?.hostLabel || host.label}
        currentHostId={host.id}
        tailscaleIp={state?.tailscaleIp ?? null}
        theme={theme}
        onDetectedLocalController={handleDetectedLocalController}
        onOpenPreview={(tgt) => {
          setExtTarget(null);
          openWebBeside(tgt.port, tgt.path, tgt.label);
          dismissPort(tgt.port);
        }}
      />
    </View>
  );
}

export function PortalChatFooter({
  theme,
  host,
  agentId,
}: PluginChatFooterItemProps) {
  const agent = useAgent(agentId);
  const workspaceId = agent?.workspaceId?.trim() || "";
  if (!workspaceId) return null;
  return (
    <ChatFooterInner
      key={`${host.id}:${workspaceId}`}
      theme={theme}
      host={host}
      workspaceId={workspaceId}
    />
  );
}
