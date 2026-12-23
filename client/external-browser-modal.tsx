import {
  openExternalUrl,
  useHosts,
  useRpc,
  useTranslation,
  type PluginSurfaceProps,
} from "@getpaseo/plugin/client";
import { Icon, Modal, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { Pressable, ScrollView, Text, View, type ViewStyle } from "react-native";
import * as Rpc from "../shared/rpc.js";
import type { PortalFullState, SelfInstallBundle } from "../shared/types.js";
import { messages } from "./messages.js";
import {
  PeerInstallError,
  classifyLocalClientCandidates,
  detectClientPlatform,
  installPortalToPeerHost,
  probePeerHostPaths,
  type PeerHostCandidate,
  type PeerInstallStage,
} from "./peer-installer.js";
import {
  MAC_INSTALL_CMD,
  OFFLINE_BUNDLE_VERSION,
  buildLocalOfflineBundleFilename,
  buildLocalOfflineInstallCmd,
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
  readonly currentHostId?: string;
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
  readonly isLocalSelf?: boolean;
  readonly connectedRemoteCount?: number;
  readonly hostLabel: string;
  readonly currentHostId?: string;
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
  disabled,
}: {
  label: string;
  onPress: () => void;
  colors: PluginSurfaceProps["theme"]["colors"];
  primary?: boolean;
  subtle?: boolean;
  disabled?: boolean;
}): JSX.Element {
  return (
    <Pressable
      accessibilityRole="button"
      disabled={disabled}
      onPress={onPress}
      style={(pressState) => {
        const { pressed, hovered } = pressState as { pressed: boolean; hovered?: boolean };
        return {
          paddingHorizontal: subtle ? 10 : 12,
          paddingVertical: subtle ? 5 : 7,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: primary ? colors.accent : hovered && !disabled ? colors.accent : colors.border,
          backgroundColor: primary ? colors.accent : subtle ? colors.surface1 : colors.surface2,
          opacity: disabled ? 0.55 : pressed ? 0.72 : hovered ? 0.92 : 1,
          transform: [{ scale: pressed && !disabled ? 0.98 : 1 }],
          ...({ cursor: disabled ? "default" : "pointer" } as ViewStyle),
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

function formatPeerStage(
  t: (
    key:
      | "oneClick.stageBundling"
      | "oneClick.stageConnecting"
      | "oneClick.stageTransferring"
      | "oneClick.stageActivating"
      | "oneClick.stageWaiting"
      | "oneClick.installedToast",
  ) => string,
  stage: PeerInstallStage | "waiting",
  hostName: string,
): string {
  switch (stage) {
    case "bundling":
      return t("oneClick.stageBundling");
    case "connecting":
      return t("oneClick.stageConnecting").replace("{host}", hostName);
    case "transferring":
      return t("oneClick.stageTransferring").replace("{host}", hostName);
    case "activating":
      return t("oneClick.stageActivating").replace("{host}", hostName);
    case "waiting":
      return t("oneClick.stageWaiting").replace("{host}", hostName);
    case "done":
      return t("oneClick.installedToast").replace("{host}", hostName);
  }
}

function downloadBundleArchive(bundle: SelfInstallBundle): string {
  const filename = buildLocalOfflineBundleFilename(bundle.version || OFFLINE_BUNDLE_VERSION);
  const g = globalThis as {
    document?: {
      createElement: (tag: string) => {
        href: string;
        download: string;
        style: { display: string };
        click: () => void;
      };
      body: {
        appendChild: (node: unknown) => void;
        removeChild: (node: unknown) => void;
      };
    };
    Blob?: new (parts: unknown[], options?: { type?: string }) => unknown;
    URL?: {
      createObjectURL?: (blob: unknown) => string;
      revokeObjectURL?: (url: string) => void;
    };
  };
  if (typeof atob !== "function" || !g.document || !g.Blob) {
    throw new Error("Browser download API is unavailable in this environment");
  }
  const cleanB64 = bundle.tarGzBase64.replace(/\s+/g, "");
  let href = `data:application/gzip;base64,${cleanB64}`;
  let objectUrlToRevoke: string | null = null;
  if (typeof g.URL?.createObjectURL === "function") {
    const binary = atob(cleanB64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new g.Blob([bytes], { type: "application/gzip" });
    objectUrlToRevoke = g.URL.createObjectURL(blob);
    href = objectUrlToRevoke;
  }
  const anchor = g.document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  anchor.style.display = "none";
  g.document.body.appendChild(anchor);
  anchor.click();
  g.document.body.removeChild(anchor);
  if (objectUrlToRevoke && typeof g.URL?.revokeObjectURL === "function") {
    const revoke = g.URL.revokeObjectURL;
    setTimeout(() => revoke(objectUrlToRevoke!), 10_000);
  }
  return filename;
}

export function InstallLogViewer({
  colors,
  logs,
  error,
  expanded,
  onToggleExpanded,
}: {
  colors: PluginSurfaceProps["theme"]["colors"];
  logs: readonly string[];
  error: string | null;
  expanded: boolean;
  onToggleExpanded: () => void;
}): JSX.Element | null {
  const { t } = useTranslation(messages);
  const toast = useToast();

  if (!error && logs.length === 0) return null;

  const handleCopyLogs = async () => {
    const parts: string[] = [];
    if (error) parts.push(`ERROR: ${error}`);
    if (logs.length > 0) parts.push(...logs);
    try {
      await copyText(parts.join("\n"));
      toast.show(t("oneClick.logsCopied"), { variant: "success" });
    } catch (err) {
      toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
    }
  };

  return (
    <View
      style={{
        gap: 6,
        backgroundColor: colors.surface0,
        borderWidth: 1,
        borderColor: error ? colors.statusDanger : colors.border,
        borderRadius: 6,
        padding: 8,
      }}
    >
      {error ? (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 6 }}>
          <Icon name="AlertTriangle" size={14} color={colors.statusDanger} />
          <Text
            selectable
            style={{ color: colors.statusDanger, fontSize: 11, fontWeight: "600", flex: 1, lineHeight: 16 }}
          >
            {t("oneClick.installFailed")}: {error}
          </Text>
        </View>
      ) : null}

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
        }}
      >
        <Pressable
          accessibilityRole="button"
          onPress={onToggleExpanded}
          style={{ ...({ cursor: "pointer" } as ViewStyle) }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {t("oneClick.logsToggle").replace("{count}", String(logs.length))} {expanded ? "▾" : "▸"}
          </Text>
        </Pressable>
        <ModalButton
          label={t("oneClick.copyLogs")}
          onPress={() => void handleCopyLogs()}
          colors={colors}
          subtle
        />
      </View>

      {expanded ? (
        <ScrollView
          style={{
            maxHeight: 170,
            backgroundColor: colors.surface1,
            borderRadius: 4,
            borderWidth: 1,
            borderColor: colors.border,
            padding: 6,
          }}
        >
          <Text
            selectable
            style={{
              color: colors.foreground,
              fontSize: 10.5,
              fontFamily: "monospace",
              lineHeight: 15,
            }}
          >
            {logs.length > 0 ? logs.join("\n") : t("oneClick.logsEmpty")}
          </Text>
        </ScrollView>
      ) : null}
    </View>
  );
}

function MacInstallGuideCard({
  colors,
  heading,
  currentHostId,
  hostLabel,
  preferOpenBrowser,
  onDetectedLocalController,
  onInstalledComplete,
}: {
  colors: PluginSurfaceProps["theme"]["colors"];
  polling?: boolean;
  heading?: string;
  currentHostId?: string;
  hostLabel?: string;
  preferOpenBrowser?: boolean;
  onDetectedLocalController?: (found: { port: number; state: PortalFullState }) => void | Promise<void>;
  onInstalledComplete?: () => void;
}): JSX.Element {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const hosts = useHosts();
  const fetchSelfBundle = useRpc(Rpc.getSelfInstallBundle);
  const [copiedOffline, setCopiedOffline] = useState(false);
  const [copiedGit, setCopiedGit] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [pulseBright, setPulseBright] = useState(true);
  const [installingServerId, setInstallingServerId] = useState<string | null>(null);
  const [installStage, setInstallStage] = useState<PeerInstallStage | "waiting" | null>(null);
  const [installLogs, setInstallLogs] = useState<string[]>([]);
  const [installError, setInstallError] = useState<string | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [showManual, setShowManual] = useState(false);
  const [showOtherHosts, setShowOtherHosts] = useState(false);
  const [peerPaths, setPeerPaths] = useState<Record<string, string[]>>({});
  const [probedDone, setProbedDone] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyGitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clientPlatform = useMemo(() => detectClientPlatform(), []);
  const offlineFilename = buildLocalOfflineBundleFilename(OFFLINE_BUNDLE_VERSION);
  const offlineInstallCmd = buildLocalOfflineInstallCmd(OFFLINE_BUNDLE_VERSION);

  const peerHosts = useMemo(
    () =>
      hosts.filter((h) => {
        if (h.status !== "online") return false;
        if (currentHostId) return h.serverId !== currentHostId;
        if (hostLabel) return h.label !== hostLabel;
        return true;
      }),
    [currentHostId, hostLabel, hosts],
  );

  const peerKey = useMemo(
    () => peerHosts.map((h) => `${h.serverId}:${h.label}`).join("|"),
    [peerHosts],
  );

  useEffect(() => {
    if (peerHosts.length === 0) {
      setProbedDone(true);
      return;
    }
    let cancelled = false;
    setProbedDone(false);
    void Promise.all(
      peerHosts.map(async (peer) => {
        const paths = await probePeerHostPaths(peer.serverId);
        return [peer.serverId, paths] as const;
      }),
    ).then((entries) => {
      if (cancelled) return;
      const next: Record<string, string[]> = {};
      for (const [id, paths] of entries) {
        next[id] = paths;
      }
      setPeerPaths(next);
      setProbedDone(true);
    });
    return () => {
      cancelled = true;
    };
  }, [peerKey, peerHosts]);

  const classified = useMemo(() => {
    const candidates: PeerHostCandidate[] = peerHosts.map((h) => ({
      serverId: h.serverId,
      label: h.label,
      samplePaths: peerPaths[h.serverId] ?? [],
    }));
    return classifyLocalClientCandidates({ clientPlatform, peers: candidates });
  }, [clientPlatform, peerHosts, peerPaths]);

  const primaryPeer = classified.primary[0] ?? null;
  const secondaryPeers = useMemo(() => {
    if (!primaryPeer) return classified.others;
    return [
      ...classified.primary.slice(1),
      ...classified.others,
    ];
  }, [classified.others, classified.primary, primaryPeer]);

  useEffect(() => {
    if (hosts.length > 0 && peerHosts.length === 0) {
      setShowManual(true);
    } else if (probedDone && !primaryPeer && peerHosts.length > 0) {
      setShowManual(true);
    }
  }, [hosts.length, peerHosts.length, primaryPeer, probedDone]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      if (copyGitTimerRef.current) clearTimeout(copyGitTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!installingServerId && !rechecking) return;
    const timer = setInterval(() => {
      setPulseBright((prev) => !prev);
    }, 800);
    return () => clearInterval(timer);
  }, [installingServerId, rechecking]);

  const handleCopyOfflineCmd = useCallback(async () => {
    try {
      await copyText(offlineInstallCmd);
      setCopiedOffline(true);
      toast.show(t("extModal.copiedCmd"), { variant: "success" });
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedOffline(false), 1800);
    } catch (err) {
      toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
    }
  }, [offlineInstallCmd, t, toast]);

  const handleCopyGitCmd = useCallback(async () => {
    try {
      await copyText(MAC_INSTALL_CMD);
      setCopiedGit(true);
      toast.show(t("extModal.copiedCmd"), { variant: "success" });
      if (copyGitTimerRef.current) clearTimeout(copyGitTimerRef.current);
      copyGitTimerRef.current = setTimeout(() => setCopiedGit(false), 1800);
    } catch (err) {
      toast.error(formatErrorMessage(err, t("forwards.copyFailed")));
    }
  }, [t, toast]);

  const handleDownloadOffline = useCallback(async () => {
    setDownloading(true);
    try {
      const bundle = await fetchSelfBundle({});
      const savedName = downloadBundleArchive(bundle);
      toast.show(t("extModal.downloadedBundle").replace("{file}", savedName), {
        variant: "success",
      });
    } catch (err) {
      toast.error(`${t("extModal.downloadFailed")}: ${formatErrorMessage(err)}`);
    } finally {
      setDownloading(false);
    }
  }, [fetchSelfBundle, t, toast]);

  const handleManualRecheck = useCallback(async () => {
    setRechecking(true);
    try {
      const found = await discoverLocalControllerQuick(600);
      if (found) {
        toast.show(t("extModal.recheckFound"), { variant: "success" });
        await onDetectedLocalController?.(found);
        onInstalledComplete?.();
      } else {
        toast.show(t("extModal.recheckNotFound"), { variant: "warning" });
      }
    } catch (err) {
      toast.error(formatErrorMessage(err));
    } finally {
      setRechecking(false);
    }
  }, [onDetectedLocalController, onInstalledComplete, t, toast]);

  const handleOneClickInstall = useCallback(
    async (serverId: string, label: string, isPrimaryLocal: boolean) => {
      setInstallingServerId(serverId);
      setInstallStage("bundling");
      setInstallError(null);
      setInstallLogs([]);
      setShowLogs(false);
      try {
        await installPortalToPeerHost({
          targetServerId: serverId,
          fetchBundle: () => fetchSelfBundle({}),
          onStage: (stage) => setInstallStage(stage),
          onLog: (lines) => setInstallLogs(lines),
        });

        if (preferOpenBrowser && isPrimaryLocal) {
          setInstallStage("waiting");
          let found: { port: number; state: PortalFullState } | null = null;
          for (let i = 0; i < 12; i++) {
            found = await discoverLocalControllerQuick(500);
            if (found) break;
            await new Promise((r) => setTimeout(r, 500));
          }

          if (found) {
            await onDetectedLocalController?.(found);
            onInstalledComplete?.();
          } else {
            toast.show(t("oneClick.installedToast").replace("{host}", label), {
              variant: "success",
            });
          }
        } else {
          toast.show(t("oneClick.installedToast").replace("{host}", label), {
            variant: "success",
          });
        }
      } catch (err) {
        const msg = formatErrorMessage(err, "unknown error");
        if (err instanceof PeerInstallError && err.logs.length > 0) {
          setInstallLogs(err.logs);
        }
        setInstallError(msg);
        setShowLogs(true);
        toast.error(`${t("oneClick.installFailed")}: ${msg}`);
      } finally {
        setInstallingServerId(null);
        setInstallStage(null);
      }
    },
    [fetchSelfBundle, onDetectedLocalController, onInstalledComplete, preferOpenBrowser, t, toast],
  );

  const activePeer = peerHosts.find((h) => h.serverId === installingServerId) ?? null;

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

      {peerHosts.length > 0 ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "700" }}>
            {t("oneClick.sectionTitle")}
          </Text>

          {!probedDone ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Icon name="Loader" size={12} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                {t("oneClick.detectingHost")}
              </Text>
            </View>
          ) : primaryPeer ? (
            <ModalButton
              label={
                installingServerId === primaryPeer.serverId && installStage
                  ? formatPeerStage(t, installStage, primaryPeer.label)
                  : (preferOpenBrowser
                      ? t("oneClick.installAndOpen")
                      : t("oneClick.installToPeer")
                    ).replace("{host}", primaryPeer.label)
              }
              disabled={Boolean(installingServerId)}
              onPress={() => void handleOneClickInstall(primaryPeer.serverId, primaryPeer.label, true)}
              colors={colors}
              primary
            />
          ) : (
            <Text style={{ color: colors.foregroundMuted, fontSize: 11, lineHeight: 16 }}>
              {t("oneClick.noLocalHostHint")}
            </Text>
          )}

          {secondaryPeers.length > 0 && probedDone ? (
            <View style={{ gap: 6 }}>
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowOtherHosts((v) => !v)}
                style={{ alignSelf: "flex-start", ...({ cursor: "pointer" } as ViewStyle) }}
              >
                <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                  {t("oneClick.switchHostToggle")} {showOtherHosts ? "▾" : "▸"}
                </Text>
              </Pressable>
              {showOtherHosts ? (
                <View style={{ gap: 6 }}>
                  {secondaryPeers.map((peer) => {
                    const isBusy = installingServerId === peer.serverId;
                    return (
                      <ModalButton
                        key={peer.serverId}
                        label={
                          isBusy && installStage
                            ? formatPeerStage(t, installStage, peer.label)
                            : t("oneClick.installToPeer").replace("{host}", peer.label)
                        }
                        disabled={Boolean(installingServerId)}
                        onPress={() => void handleOneClickInstall(peer.serverId, peer.label, false)}
                        colors={colors}
                        subtle
                      />
                    );
                  })}
                </View>
              ) : null}
            </View>
          ) : null}

          {activePeer && installStage ? (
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
                {formatPeerStage(t, installStage, activePeer.label)}
              </Text>
            </View>
          ) : null}

          <InstallLogViewer
            colors={colors}
            logs={installLogs}
            error={installError}
            expanded={showLogs}
            onToggleExpanded={() => setShowLogs((v) => !v)}
          />
        </View>
      ) : null}

      {peerHosts.length > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setShowManual((v) => !v)}
          style={{ alignSelf: "flex-start", ...({ cursor: "pointer" } as ViewStyle) }}
        >
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600" }}>
            {t("oneClick.manualToggle")} {showManual ? "▾" : "▸"}
          </Text>
        </Pressable>
      ) : null}

      {showManual ? (
        <View style={{ gap: 8 }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>
            {t("extModal.offlineTitle")}
          </Text>

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <ModalButton
              label={
                downloading
                  ? t("extModal.downloadingBundle")
                  : t("extModal.downloadBundle").replace("{file}", offlineFilename)
              }
              disabled={downloading}
              onPress={() => void handleDownloadOffline()}
              colors={colors}
              primary={!primaryPeer}
            />
            <ModalButton
              label={rechecking ? t("extModal.rechecking") : t("extModal.recheckBtn")}
              disabled={rechecking}
              onPress={() => void handleManualRecheck()}
              colors={colors}
              subtle
            />
          </View>

          <View style={{ gap: 4 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
              {t("extModal.offlineCmdLabel")}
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
                style={{
                  color: colors.foreground,
                  fontSize: 10.5,
                  fontFamily: "monospace",
                  flex: 1,
                  lineHeight: 15,
                }}
              >
                {offlineInstallCmd}
              </Text>
              <ModalButton
                label={copiedOffline ? t("extModal.copiedCmd") : t("extModal.copyCmd")}
                onPress={() => void handleCopyOfflineCmd()}
                colors={colors}
                subtle
              />
            </View>
          </View>

          <View style={{ gap: 3 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 10.5 }}>
              {t("extModal.gitNoteLabel")}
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
                paddingVertical: 4,
              }}
            >
              <Text
                selectable
                numberOfLines={1}
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 10.5,
                  fontFamily: "monospace",
                  flex: 1,
                }}
              >
                {MAC_INSTALL_CMD}
              </Text>
              <ModalButton
                label={copiedGit ? t("extModal.copiedCmd") : t("extModal.copyCmd")}
                onPress={() => void handleCopyGitCmd()}
                colors={colors}
                subtle
              />
            </View>
          </View>

          {rechecking ? (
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
  currentHostId,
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

            <MacInstallGuideCard
              colors={colors}
              polling={open}
              currentHostId={currentHostId}
              hostLabel={hostLabel}
              preferOpenBrowser
              onDetectedLocalController={onDetectedLocalController}
              onInstalledComplete={() => onOpenChange(false)}
            />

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
  isLocalSelf,
  connectedRemoteCount,
  hostLabel,
  currentHostId,
  localLabel,
  activeTransportLabel,
  tailscaleIp,
  theme,
  onDetectedLocalController,
}: ConnectionModeModalProps): JSX.Element {
  const { t } = useTranslation(messages);
  const colors = theme.colors;
  const showLocalSelf = Boolean(isLocalSelf);
  const isConnectedOrLocal = showLocalSelf || connected;

  useLocalControllerAutoPoll({
    active: open && !isConnectedOrLocal && Boolean(onDetectedLocalController),
    onDetected: onDetectedLocalController,
  });

  const cleanTailscaleIp = tailscaleIp?.trim() || null;
  const modalTitle = showLocalSelf
    ? t("modeModal.titleLocal")
    : connected
      ? t("modeModal.titleConnected")
      : t("modeModal.titlePreview");
  const modalDesc = showLocalSelf
    ? t("modeModal.descLocal")
    : connected
      ? t("modeModal.descConnected")
      : t("modeModal.descPreview");

  return (
    <Modal
      title={modalTitle}
      icon={
        <View
          style={{
            width: 8,
            height: 8,
            borderRadius: 4,
            backgroundColor: isConnectedOrLocal ? colors.statusSuccess : colors.accent,
          }}
        />
      }
      open={open}
      onOpenChange={onOpenChange}
    >
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {modalDesc}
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
            {showLocalSelf ? (
              <>
                <DetailRow label={t("modeModal.currentHostLabel")} value={hostLabel} colors={colors} />
                {localLabel ? (
                  <DetailRow label={t("modeModal.localLabel")} value={localLabel} colors={colors} />
                ) : null}
                <DetailRow
                  label={t("modeModal.connectedRemotesLabel")}
                  value={t("modeModal.connectedRemotesCount").replace(
                    "{count}",
                    String(connectedRemoteCount ?? 0),
                  )}
                  colors={colors}
                />
                {cleanTailscaleIp ? (
                  <DetailRow
                    label={t("modeModal.tailscaleLabel")}
                    value={cleanTailscaleIp}
                    colors={colors}
                    mono
                  />
                ) : null}
              </>
            ) : (
              <>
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
              </>
            )}
          </View>

          {!isConnectedOrLocal ? (
            <MacInstallGuideCard
              colors={colors}
              polling={open && Boolean(onDetectedLocalController)}
              heading={t("modeModal.optionalMacTitle")}
              currentHostId={currentHostId}
              hostLabel={hostLabel}
              onDetectedLocalController={onDetectedLocalController}
              onInstalledComplete={() => onOpenChange(false)}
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
