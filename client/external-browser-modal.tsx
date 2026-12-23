import { openExternalUrl, useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import type { PortalFullState } from "../shared/types.js";
import { messages } from "./messages.js";
import {
  MAC_INSTALL_CMD,
  formatErrorMessage,
  normalizeLocalPath,
  resolveTailscaleDirectUrl,
} from "./portal-helpers.js";

export const LOCAL_CONTROLLER_PORT_START = 18765;
export const LOCAL_CONTROLLER_PORT_END = 18774;

const POLL_INTERVAL_MS = 1500;

function unwrapLocalState(payload: PortalFullState | { state: PortalFullState }): PortalFullState {
  if ("state" in payload && payload.state && typeof payload.state === "object") {
    return payload.state;
  }
  return payload as PortalFullState;
}

export async function discoverLocalControllerQuick(
  timeoutMs = 400,
): Promise<{ port: number; state: PortalFullState } | null> {
  const ports: number[] = [];
  for (let p = LOCAL_CONTROLLER_PORT_START; p <= LOCAL_CONTROLLER_PORT_END; p++) {
    ports.push(p);
  }
  const results = await Promise.allSettled(
    ports.map(async (port) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/portal-local/v1/state`, {
          headers: {
            "X-Paseo-Portal-Local": "1",
          },
          signal: controller.signal,
        });
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const raw = (await res.json()) as PortalFullState | { state: PortalFullState };
        const state = unwrapLocalState(raw);
        if (!state?.hostId) {
          throw new Error("Invalid local controller state");
        }
        return { port, state };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
  for (const r of results) {
    if (r.status === "fulfilled") {
      return r.value;
    }
  }
  return null;
}

export interface ExternalBrowserTarget {
  readonly port: number;
  readonly path: string;
  readonly label?: string;
  readonly bindScope?: "loopback" | "network";
}

export interface ExternalBrowserModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly target: ExternalBrowserTarget | null;
  readonly hostLabel: string;
  readonly tailscaleIp?: string | null;
  readonly theme: PluginSurfaceProps["theme"];
  readonly onDetectedLocalController?: (found: { port: number; state: PortalFullState }) => void | Promise<void>;
  readonly onOpenPreview: (target: ExternalBrowserTarget) => void;
  readonly onOpenDesktopTab?: (target: ExternalBrowserTarget) => void;
}

export interface ConnectionModeModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly connected: boolean;
  readonly hostLabel: string;
  readonly localLabel?: string | null;
  readonly activeTransportLabel?: string | null;
  readonly tailscaleIp?: string | null;
  readonly theme: PluginSurfaceProps["theme"];
  readonly onDetectedLocalController?: (found: { port: number; state: PortalFullState }) => void | Promise<void>;
}

function ModalButton({
  label,
  onPress,
  colors,
  primary,
  subtle,
}: {
  label: string;
  onPress: () => void;
  colors: PluginSurfaceProps["theme"]["colors"];
  primary?: boolean;
  subtle?: boolean;
}): JSX.Element {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={(pressState) => {
        const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
        return {
          paddingHorizontal: subtle ? 10 : 12,
          paddingVertical: subtle ? 5 : 7,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: primary ? colors.accent : hovered ? colors.accent : colors.border,
          backgroundColor: primary ? colors.accent : subtle ? colors.surface1 : colors.surface2,
          opacity: pressed ? 0.72 : hovered ? 0.92 : 1,
          transform: [{ scale: pressed ? 0.98 : 1 }],
          ...({ cursor: "pointer" } as ViewStyle),
        };
      }}
    >
      <Text
        style={{
          color: primary ? colors.accentForeground : colors.foreground,
          fontSize: subtle ? 11 : 12,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function MacInstallGuideCard({
  colors,
  polling,
  heading,
}: {
  colors: PluginSurfaceProps["theme"]["colors"];
  polling: boolean;
  heading?: string;
}): JSX.Element {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const [pulseBright, setPulseBright] = useState(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => {
      setPulseBright((prev) => !prev);
    }, 800);
    return () => clearInterval(timer);
  }, [polling]);

  const handleCopyCmd = useCallback(async () => {
    try {
      await copyText(MAC_INSTALL_CMD);
      setCopied(true);
      toast.show(t("extModal.copiedCmd"), { variant: "success" });
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
    } catch (err) {
      toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
    }
  }, [t, toast]);

  return (
    <View
      style={{
        backgroundColor: colors.surface1,
        borderWidth: 1,
        borderColor: colors.border,
        borderRadius: 8,
        padding: 12,
        gap: 10,
      }}
    >
      {heading ? (
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
          {heading}
        </Text>
      ) : null}

      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Settings" size={14} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
            {t("extModal.guiStep1")}
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Icon name="Laptop" size={14} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>
            {t("extModal.guiStep2")}
          </Text>
        </View>
      </View>

      <View style={{ gap: 4 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {t("extModal.cliLabel")}
        </Text>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            backgroundColor: colors.surface0,
            borderWidth: 1,
            borderColor: colors.border,
            borderRadius: 6,
            paddingLeft: 10,
            paddingRight: 6,
            paddingVertical: 6,
          }}
        >
          <Text
            selectable
            numberOfLines={1}
            style={{
              color: colors.foreground,
              fontSize: 11,
              fontFamily: "monospace",
              flex: 1,
            }}
          >
            {MAC_INSTALL_CMD}
          </Text>
          <ModalButton
            label={copied ? t("extModal.copiedCmd") : t("extModal.copyCmd")}
            onPress={() => void handleCopyCmd()}
            colors={colors}
            subtle
          />
        </View>
      </View>

      {polling ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              width: 7,
              height: 7,
              borderRadius: 4,
              backgroundColor: colors.accent,
              opacity: pulseBright ? 1 : 0.35,
            }}
          />
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {t("extModal.pollingHint")}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function useLocalControllerAutoPoll({
  active,
  onDetected,
  onClose,
}: {
  active: boolean;
  onDetected?: (found: { port: number; state: PortalFullState }) => void | Promise<void>;
  onClose?: () => void;
}) {
  const onDetectedRef = useRef(onDetected);
  const onCloseRef = useRef(onClose);
  onDetectedRef.current = onDetected;
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    let inFlight = false;
    let handled = false;

    const timer = setInterval(() => {
      if (cancelled || inFlight || handled) return;
      inFlight = true;
      void discoverLocalControllerQuick(400)
        .then(async (found) => {
          if (cancelled || handled || !found) return;
          handled = true;
          try {
            await onDetectedRef.current?.(found);
          } catch {
            // Handler reports its own error feedback if needed.
          }
          if (!cancelled) {
            onCloseRef.current?.();
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inFlight = false;
        });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [active]);
}

export function ExternalBrowserModal({
  open,
  onOpenChange,
  target,
  hostLabel,
  tailscaleIp,
  theme,
  onDetectedLocalController,
  onOpenPreview,
  onOpenDesktopTab,
}: ExternalBrowserModalProps): JSX.Element {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const colors = theme.colors;

  useLocalControllerAutoPoll({
    active: open,
    onDetected: onDetectedLocalController,
    onClose: () => onOpenChange(false),
  });

  const cleanPath = target ? normalizeLocalPath(target.path) : "/";
  const tailscaleUrl = target
    ? resolveTailscaleDirectUrl({
        tailscaleIp,
        bindScope: target.bindScope,
        port: target.port,
        path: cleanPath,
      })
    : null;
  const hasTailscaleIp = Boolean(tailscaleIp?.trim());

  const handleOpenTailscale = useCallback(async () => {
    if (!tailscaleUrl) return;
    try {
      await openExternalUrl(tailscaleUrl);
    } catch (err) {
      toast.error(formatErrorMessage(err, t("detected.openFailed")));
    }
  }, [t, tailscaleUrl, toast]);

  return (
    <Modal
      title={t("extModal.title")}
      icon={<Icon name="ExternalLink" size={16} color={colors.accent} />}
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        {target ? (
          <View style={{ gap: 12 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
              {t("extModal.description")}
            </Text>

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                backgroundColor: colors.surface1,
                borderWidth: 1,
                borderColor: colors.border,
                borderRadius: 6,
                paddingHorizontal: 10,
                paddingVertical: 6,
              }}
            >
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{hostLabel}</Text>
              <Text style={{ color: colors.accent, fontSize: 12, fontWeight: "700" }}>
                :{target.port}
              </Text>
              {target.label ? (
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
                  {target.label}
                </Text>
              ) : null}
              <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}>
                {cleanPath}
              </Text>
            </View>

            {tailscaleUrl ? (
              <View
                style={{
                  backgroundColor: colors.surface1,
                  borderWidth: 1,
                  borderColor: colors.statusSuccess,
                  borderRadius: 8,
                  padding: 12,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <View
                    style={{
                      width: 7,
                      height: 7,
                      borderRadius: 4,
                      backgroundColor: colors.statusSuccess,
                    }}
                  />
                  <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
                    {t("extModal.tailscaleTitle")}
                  </Text>
                </View>
                <Text
                  selectable
                  style={{ color: colors.foregroundMuted, fontSize: 11, fontFamily: "monospace" }}
                >
                  {tailscaleUrl}
                </Text>
                <View style={{ flexDirection: "row" }}>
                  <ModalButton
                    label={t("extModal.tailscaleOpen")}
                    onPress={() => void handleOpenTailscale()}
                    colors={colors}
                    primary
                  />
                </View>
              </View>
            ) : hasTailscaleIp ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <Icon name="Info" size={12} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: 11, flex: 1 }}>
                  {t("extModal.tailscaleLoopbackNote")}
                </Text>
              </View>
            ) : null}

            <MacInstallGuideCard colors={colors} polling={open} />

            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingTop: 4,
              }}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                <ModalButton
                  label={t("extModal.openPreview")}
                  onPress={() => {
                    onOpenPreview(target);
                    onOpenChange(false);
                  }}
                  colors={colors}
                  primary={!tailscaleUrl}
                />
                {onOpenDesktopTab ? (
                  <ModalButton
                    label={t("extModal.openDesktopTab")}
                    onPress={() => {
                      onOpenDesktopTab(target);
                      onOpenChange(false);
                    }}
                    colors={colors}
                  />
                ) : null}
              </View>
              <ModalButton
                label={t("extModal.close")}
                onPress={() => onOpenChange(false)}
                colors={colors}
                subtle
              />
            </View>
          </View>
        ) : null}
      </Modal.Content>
    </Modal>
  );
}

function DetailRow({
  label,
  value,
  colors,
  mono,
}: {
  label: string;
  value: string;
  colors: PluginSurfaceProps["theme"]["colors"];
  mono?: boolean;
}): JSX.Element {
  return (
    <View
      style={{
        flexDirection: "row",
        justifyContent: "space-between",
        alignItems: "center",
        gap: 12,
      }}
    >
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
      <Text
        selectable
        style={{
          color: colors.foreground,
          fontSize: 12,
          fontWeight: "600",
          fontFamily: mono ? "monospace" : undefined,
        }}
      >
        {value}
      </Text>
    </View>
  );
}

export function ConnectionModeModal({
  open,
  onOpenChange,
  connected,
  hostLabel,
  localLabel,
  activeTransportLabel,
  tailscaleIp,
  theme,
  onDetectedLocalController,
}: ConnectionModeModalProps): JSX.Element {
  const { t } = useTranslation(messages);
  const colors = theme.colors;

  useLocalControllerAutoPoll({
    active: open && !connected && Boolean(onDetectedLocalController),
    onDetected: onDetectedLocalController,
  });

  const cleanTailscaleIp = tailscaleIp?.trim() || null;

  return (
    <Modal
      title={connected ? t("modeModal.titleConnected") : t("modeModal.titlePreview")}
      icon={
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: connected ? colors.statusSuccess : colors.accent,
          }}
        />
      }
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {connected ? t("modeModal.descConnected") : t("modeModal.descPreview")}
          </Text>

          <View
            style={{
              backgroundColor: colors.surface1,
              borderWidth: 1,
              borderColor: colors.border,
              borderRadius: 8,
              padding: 12,
              gap: 8,
            }}
          >
            <DetailRow label={t("modeModal.hostLabel")} value={hostLabel} colors={colors} />
            {localLabel ? (
              <DetailRow label={t("modeModal.localLabel")} value={localLabel} colors={colors} />
            ) : null}
            {activeTransportLabel ? (
              <DetailRow
                label={t("modeModal.transportLabel")}
                value={activeTransportLabel}
                colors={colors}
              />
            ) : null}
            {cleanTailscaleIp ? (
              <DetailRow
                label={t("modeModal.tailscaleLabel")}
                value={cleanTailscaleIp}
                colors={colors}
                mono
              />
            ) : null}
          </View>

          {!connected ? (
            <MacInstallGuideCard
              colors={colors}
              polling={open && Boolean(onDetectedLocalController)}
              heading={t("modeModal.optionalMacTitle")}
            />
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 4 }}>
            <ModalButton
              label={t("modeModal.close")}
              onPress={() => onOpenChange(false)}
              colors={colors}
            />
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
