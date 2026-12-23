import {
  useAgent,
  useTranslation,
  useWorkspace,
  useWorkspaceLayout,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginWorkspacePanelProps,
  type PluginWorkspaceRowBadgeItemProps,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  WorkspaceRowBadge,
  copyText,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { messages } from "./messages.js";
import { formatErrorMessage, normalizeLocalPath } from "./portal-helpers.js";
import { PortalPortsView } from "./portal-screen.js";
import { matchesWorkspaceDir, useSharedPortalState } from "./shared-state.js";

export { PortalWebWorkspacePanel } from "./web-viewer.js";

export interface PortalWorkspacePanelParams {
  readonly port?: number;
  readonly path?: string;
}

export function PortalWorkspacePanel(props: PluginWorkspacePanelProps<PortalWorkspacePanelParams>) {
  const workspace = useWorkspace(props.workspaceId);
  const layout = useWorkspaceLayout(props.workspaceId);
  return (
    <PortalPortsView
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
  const ports = (state?.detectedPorts ?? []).filter(
    (svc) => !svc.ignored && matchesWorkspaceDir(svc, workspace?.directory),
  );

  return (
    <View style={{ padding: 12, gap: 8, minWidth: 280, backgroundColor: colors.surface1 }}>
      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
        {t("pill.popoverTitle")}
      </Text>
      {ports.length === 0 ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("pill.empty")}</Text>
      ) : (
        ports.map((svc) => {
          const serviceUrl = `http://127.0.0.1:${svc.port}${normalizeLocalPath(svc.defaultPath)}`;
          return (
            <View
              key={svc.port}
              style={{
                flexDirection: "row",
                justifyContent: "space-between",
                alignItems: "center",
                padding: 8,
                borderRadius: 6,
                borderWidth: 1,
                borderColor: colors.border,
                backgroundColor: colors.surface0,
                gap: 8,
              }}
            >
              <View style={{ flex: 1 }}>
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  :{svc.port} {svc.label}
                </Text>
                <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                  {svc.defaultPath}
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
                    try {
                      layout.open(
                        {
                          panelId: "portal-web",
                          params: {
                            port: svc.port,
                            path: normalizeLocalPath(svc.defaultPath),
                            title: svc.label,
                          },
                        },
                        { placement: { type: "beside" } },
                      );
                    } catch (err) {
                      toast.error(formatErrorMessage(err, t("detected.openFailed")));
                    } finally {
                      close();
                    }
                  }}
                  style={(pressState) =>
                    popoverButtonStyle(pressState as { pressed: boolean; hovered?: boolean }, {
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 5,
                      backgroundColor: colors.accent,
                      borderWidth: 1,
                      borderColor: colors.accent,
                    })
                  }
                >
                  <Text style={{ color: colors.accentForeground, fontSize: 11, fontWeight: "600" }}>
                    {t("pill.open")}
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  onPress={() => {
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
                  style={(pressState) =>
                    popoverButtonStyle(pressState as { pressed: boolean; hovered?: boolean }, {
                      paddingHorizontal: 8,
                      paddingVertical: 4,
                      borderRadius: 5,
                      backgroundColor: colors.surface2,
                      borderWidth: 1,
                      borderColor: colors.border,
                    })
                  }
                >
                  <Text style={{ color: colors.foreground, fontSize: 11, fontWeight: "600" }}>
                    {t("forwards.copy")}
                  </Text>
                </Pressable>
              </View>
            </View>
          );
        })
      )}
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
        style={(pressState) =>
          popoverButtonStyle(pressState as { pressed: boolean; hovered?: boolean }, {
            marginTop: 4,
            paddingVertical: 7,
            borderRadius: 6,
            backgroundColor: colors.accent,
            alignItems: "center",
          })
        }
      >
        <Text style={{ color: colors.accentForeground, fontSize: 12, fontWeight: "600" }}>
          {t("pill.openPanel")}
        </Text>
      </Pressable>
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
