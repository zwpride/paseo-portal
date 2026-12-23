import {
  openExternalUrl,
  useRpc,
  useSubscription,
  useTranslation,
  type PluginSurfaceProps,
  type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import {
  HtmlFrame,
  Icon,
  ScrollView,
  TextInput,
  copyText,
  useToast,
  type HtmlFrameErrorEvent,
  type HtmlFrameHandle,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import * as Rpc from "../shared/rpc.js";
import type { WebPageSnapshot, WebSseEvent, WebWsServerEvent } from "../shared/types.js";
import { messages } from "./messages.js";
import { formatErrorMessage, normalizeLocalPath } from "./portal-helpers.js";

export interface WebViewerTabItem {
  readonly id: string;
  readonly port: number;
  readonly path: string;
  readonly title?: string;
}

type ViewportPreset = "auto" | "desktop" | "mobile";
type DevtoolsTab = "console" | "network";

interface ConsoleEntry {
  readonly id: string;
  readonly level: "log" | "info" | "warn" | "error";
  readonly message: string;
  readonly ts: number;
}

interface NetworkEntry {
  readonly id: string;
  readonly kind: "PAGE" | "FETCH" | "SSE" | "WS";
  readonly method: string;
  readonly path: string;
  readonly status: string;
  readonly latencyMs?: number;
  readonly ts: number;
}

interface SseStreamEntry {
  readonly id: string;
  readonly port: number;
  readonly path: string;
}

interface WsStreamEntry {
  readonly id: string;
  readonly sessionId: string;
  readonly port: number;
  readonly path: string;
  readonly protocols: string[];
}

function formatTimeShort(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function makeLocalId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function WebSseSubscriptionItem({
  entry,
  onEvent,
}: {
  entry: SseStreamEntry;
  onEvent: (id: string, event: WebSseEvent) => void;
}) {
  useSubscription(
    Rpc.webSubscribeSse,
    { port: entry.port, path: entry.path },
    (event) => {
      onEvent(entry.id, event);
    },
  );
  return null;
}

function WebWsSubscriptionItem({
  entry,
  onEvent,
}: {
  entry: WsStreamEntry;
  onEvent: (id: string, event: WebWsServerEvent) => void;
}) {
  useSubscription(
    Rpc.webWsSubscribe,
    {
      sessionId: entry.sessionId,
      port: entry.port,
      path: entry.path,
      protocols: entry.protocols,
    },
    (event) => {
      onEvent(entry.id, event);
    },
  );
  return null;
}

function ToolbarButton({
  label,
  iconName,
  onPress,
  colors,
  active,
  disabled,
  accessibilityLabel,
  variant = "ghost",
}: {
  label?: string;
  iconName?: string;
  onPress: () => void;
  colors: PluginSurfaceProps["theme"]["colors"];
  active?: boolean;
  disabled?: boolean;
  accessibilityLabel?: string;
  variant?: "ghost" | "outline" | "soft" | "segmented";
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: Boolean(disabled), selected: Boolean(active) }}
      disabled={disabled}
      onPress={onPress}
      style={(state: { pressed: boolean; hovered?: boolean }) => {
        const hovered = Boolean(state.hovered) && !disabled;
        const pressed = state.pressed && !disabled;
        let backgroundColor = "transparent";
        let borderColor = "transparent";
        let borderWidth = 1;

        if (variant === "segmented") {
          backgroundColor = active
            ? colors.surface2
            : pressed || hovered
              ? colors.surface1
              : "transparent";
          borderColor = active ? colors.border : "transparent";
          borderWidth = 1;
        } else if (variant === "outline") {
          backgroundColor = active
            ? colors.surface2
            : pressed || hovered
              ? colors.surface2
              : colors.surface0;
          borderColor = active ? colors.accent : colors.border;
        } else if (variant === "soft") {
          backgroundColor = pressed
            ? colors.surface2
            : hovered
              ? colors.surface2
              : colors.surface1;
          borderColor = active ? colors.accent : colors.border;
        } else {
          // ghost
          backgroundColor = active
            ? colors.surface2
            : pressed || hovered
              ? colors.surface2
              : "transparent";
          borderColor = active ? colors.border : hovered ? colors.border : "transparent";
        }

        return {
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingHorizontal: variant === "segmented" ? 7 : label ? 8 : 5,
          paddingVertical: variant === "segmented" ? 3 : 5,
          borderRadius: variant === "segmented" ? 5 : 6,
          borderWidth,
          borderColor,
          backgroundColor,
          opacity: disabled ? 0.4 : pressed ? 0.8 : 1,
          cursor: disabled ? "default" : "pointer",
        } as ViewStyle;
      }}
    >
      {iconName ? (
        <Icon
          name={iconName}
          size={13}
          color={active ? colors.accent : colors.foregroundMuted}
        />
      ) : null}
      {label ? (
        <Text
          style={{
            color: active
              ? variant === "segmented"
                ? colors.foreground
                : colors.accent
              : variant === "segmented"
                ? colors.foregroundMuted
                : colors.foreground,
            fontSize: 11,
            fontWeight: active ? "600" : "500",
            fontVariant: ["tabular-nums"],
          }}
        >
          {label}
        </Text>
      ) : null}
    </Pressable>
  );
}

export interface PortalWebViewerProps {
  theme: PluginSurfaceProps["theme"];
  tabs?: readonly WebViewerTabItem[];
  activeTabId?: string;
  onSelectTab?: (id: string) => void;
  onCloseTab?: (id: string) => void;
  onBackToPorts?: () => void;
  onOpenBeside?: (port: number, path: string, title?: string) => void;
  port: number;
  initialPath?: string;
  initialTitle?: string;
  onPageLoaded?: (info: { port: number; path: string; title: string }) => void;
  compact?: boolean;
}

export function PortalWebViewer({
  theme,
  tabs,
  activeTabId,
  onSelectTab,
  onCloseTab,
  onBackToPorts,
  onOpenBeside,
  port,
  initialPath,
  initialTitle,
  onPageLoaded,
  compact,
}: PortalWebViewerProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const colors = theme.colors;

  const openPageRpc = useRpc(Rpc.webOpenPage);
  const proxyFetchRpc = useRpc(Rpc.webProxyFetch);
  const wsSendRpc = useRpc(Rpc.webWsSend);
  const wsCloseRpc = useRpc(Rpc.webWsClose);

  const frameRef = useRef<HtmlFrameHandle | null>(null);
  const loadSeqRef = useRef(0);
  const wsStreamsRef = useRef<WsStreamEntry[]>([]);
  const mountedRef = useRef(true);

  const startPath = normalizeLocalPath(initialPath);
  const [history, setHistory] = useState<string[]>([startPath]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const [addressInput, setAddressInput] = useState(startPath);
  const [currentPort, setCurrentPort] = useState(port);
  const [portInput, setPortInput] = useState(String(port));
  const [snapshot, setSnapshot] = useState<WebPageSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const [viewport, setViewport] = useState<ViewportPreset>("auto");
  const [devtoolsOpen, setDevtoolsOpen] = useState(false);
  const [devtoolsTab, setDevtoolsTab] = useState<DevtoolsTab>("console");
  const [consoleLogs, setConsoleLogs] = useState<ConsoleEntry[]>([]);
  const [networkLogs, setNetworkLogs] = useState<NetworkEntry[]>([]);
  const [sseStreams, setSseStreams] = useState<SseStreamEntry[]>([]);
  const [wsStreams, setWsStreams] = useState<WsStreamEntry[]>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    wsStreamsRef.current = wsStreams;
  }, [wsStreams]);

  // Reset history when parent switches active tab / target port or initial path changes.
  useEffect(() => {
    const clean = normalizeLocalPath(initialPath);
    setCurrentPort(port);
    setPortInput(String(port));
    setHistory([clean]);
    setHistoryIndex(0);
    setAddressInput(clean);
    setSnapshot(null);
    setLoadError(null);
    setReloadNonce((n) => n + 1);
  }, [activeTabId, port, initialPath]);

  const appendConsole = useCallback((level: ConsoleEntry["level"], message: string) => {
    setConsoleLogs((prev) => {
      const next = [...prev, { id: makeLocalId("c"), level, message, ts: Date.now() }];
      return next.length > 200 ? next.slice(next.length - 200) : next;
    });
  }, []);

  const appendNetwork = useCallback((entry: Omit<NetworkEntry, "id" | "ts">) => {
    setNetworkLogs((prev) => {
      const next = [...prev, { ...entry, id: makeLocalId("n"), ts: Date.now() }];
      return next.length > 200 ? next.slice(next.length - 200) : next;
    });
  }, []);

  const updateNetworkStatus = useCallback((matchPath: string, kind: NetworkEntry["kind"], status: string) => {
    setNetworkLogs((prev) => {
      for (let i = prev.length - 1; i >= 0; i--) {
        if (prev[i].kind === kind && prev[i].path === matchPath) {
          const copy = prev.slice();
          copy[i] = { ...copy[i], status };
          return copy;
        }
      }
      return prev;
    });
  }, []);

  const currentPath = history[historyIndex] ?? "/";

  // Load page snapshot whenever target port, history entry, or reloadNonce changes.
  useEffect(() => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setLoadError(null);
    setSseStreams([]);
    setWsStreams((prev) => {
      for (const s of prev) {
        void wsCloseRpc({ sessionId: s.sessionId }).catch(() => undefined);
      }
      return [];
    });

    void openPageRpc({ port: currentPort, path: currentPath })
      .then((res) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        setSnapshot(res);
        setAddressInput(res.path);
        setLoading(false);
        appendNetwork({
          kind: "PAGE",
          method: "GET",
          path: res.path,
          status: String(res.status),
          latencyMs: res.latencyMs,
        });
        onPageLoaded?.({ port: res.port, path: res.path, title: res.title });
      })
      .catch((err) => {
        if (!mountedRef.current || seq !== loadSeqRef.current) return;
        const msg = formatErrorMessage(err, t("viewer.loadFailed"));
        setLoadError(msg);
        setLoading(false);
        appendConsole("error", `Load :${currentPort}${currentPath} failed: ${msg}`);
        appendNetwork({
          kind: "PAGE",
          method: "GET",
          path: currentPath,
          status: "ERR",
        });
      });
  }, [appendConsole, appendNetwork, currentPath, currentPort, onPageLoaded, openPageRpc, reloadNonce, t, wsCloseRpc]);

  // Clean up any open WS sessions on unmount.
  useEffect(() => {
    return () => {
      for (const s of wsStreamsRef.current) {
        void wsCloseRpc({ sessionId: s.sessionId }).catch(() => undefined);
      }
    };
  }, [wsCloseRpc]);

  const navigateTo = useCallback((nextPort: number, nextPathRaw: string) => {
    const cleanPath = normalizeLocalPath(nextPathRaw);
    setCurrentPort(nextPort);
    setPortInput(String(nextPort));
    setAddressInput(cleanPath);
    setHistory((prev) => {
      if (nextPort !== currentPort) {
        setHistoryIndex(0);
        return [cleanPath];
      }
      const sliced = prev.slice(0, historyIndex + 1);
      if (sliced[sliced.length - 1] === cleanPath) {
        setReloadNonce((n) => n + 1);
        return sliced;
      }
      const updated = [...sliced, cleanPath];
      setHistoryIndex(updated.length - 1);
      return updated;
    });
  }, [currentPort, historyIndex]);

  const handleGo = useCallback(() => {
    const p = Number(portInput.trim());
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      toast.error(t("quick.invalidPort"));
      return;
    }
    navigateTo(p, addressInput);
  }, [addressInput, navigateTo, portInput, t, toast]);

  const handleBack = useCallback(() => {
    if (historyIndex <= 0) return;
    const nextIdx = historyIndex - 1;
    setHistoryIndex(nextIdx);
    setAddressInput(history[nextIdx] ?? "/");
  }, [history, historyIndex]);

  const handleForward = useCallback(() => {
    if (historyIndex >= history.length - 1) return;
    const nextIdx = historyIndex + 1;
    setHistoryIndex(nextIdx);
    setAddressInput(history[nextIdx] ?? "/");
  }, [history, historyIndex]);

  const handleReload = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  const handleSseEvent = useCallback(
    (id: string, event: WebSseEvent) => {
      frameRef.current?.postMessage({
        __portalBridge: 1,
        type: "sse:event",
        id,
        event,
      });
      const entry = sseStreams.find((s) => s.id === id);
      if (entry) {
        if (event.kind === "open") updateNetworkStatus(entry.path, "SSE", "OPEN");
        else if (event.kind === "error") updateNetworkStatus(entry.path, "SSE", "ERR");
        else if (event.kind === "closed") updateNetworkStatus(entry.path, "SSE", "CLOSED");
      }
    },
    [sseStreams, updateNetworkStatus],
  );

  const handleWsEvent = useCallback(
    (id: string, event: WebWsServerEvent) => {
      frameRef.current?.postMessage({
        __portalBridge: 1,
        type: "ws:event",
        id,
        event,
      });
      const entry = wsStreamsRef.current.find((s) => s.id === id);
      if (entry) {
        if (event.kind === "open") {
          updateNetworkStatus(entry.path, "WS", event.protocol ? `OPEN (${event.protocol})` : "OPEN");
        } else if (event.kind === "error") {
          updateNetworkStatus(entry.path, "WS", "ERR");
        } else if (event.kind === "close") {
          updateNetworkStatus(entry.path, "WS", `CLOSED ${event.code ?? 1000}`);
          setWsStreams((prev) => prev.filter((s) => s.id !== id));
        }
      }
    },
    [updateNetworkStatus],
  );

  const handleFrameMessage = useCallback(
    (raw: unknown) => {
      if (!raw || typeof raw !== "object") return;
      const msg = raw as Record<string, unknown>;
      if (msg.__portalBridge !== 1) return;
      const type = String(msg.type ?? "");

      if (type === "fetch") {
        const id = String(msg.id ?? "");
        const reqPath = normalizeLocalPath(String(msg.path ?? "/"));
        const method = String(msg.method ?? "GET").toUpperCase() as
          | "GET"
          | "HEAD"
          | "POST"
          | "PUT"
          | "PATCH"
          | "DELETE"
          | "OPTIONS";
        const headers = (msg.headers && typeof msg.headers === "object"
          ? msg.headers
          : {}) as Record<string, string>;
        const bodyBase64 = typeof msg.bodyBase64 === "string" ? msg.bodyBase64 : null;

        void proxyFetchRpc({
          port: currentPort,
          path: reqPath,
          method,
          headers,
          bodyBase64,
        })
          .then((res) => {
            appendNetwork({
              kind: "FETCH",
              method,
              path: reqPath,
              status: res.truncated ? `${res.status}*` : String(res.status),
              latencyMs: res.latencyMs,
            });
            frameRef.current?.postMessage({
              __portalBridge: 1,
              type: "fetch:res",
              id,
              status: res.status,
              statusText: res.statusText,
              headers: res.headers,
              bodyBase64: res.bodyBase64,
            });
          })
          .catch((err) => {
            const errMsg = formatErrorMessage(err, "Fetch failed");
            appendNetwork({
              kind: "FETCH",
              method,
              path: reqPath,
              status: "ERR",
            });
            appendConsole("error", `${method} ${reqPath} failed: ${errMsg}`);
            frameRef.current?.postMessage({
              __portalBridge: 1,
              type: "fetch:res",
              id,
              error: errMsg,
            });
          });
        return;
      }

      if (type === "sse:open") {
        const id = String(msg.id ?? "");
        const ssePath = normalizeLocalPath(String(msg.path ?? "/"));
        appendNetwork({ kind: "SSE", method: "SSE", path: ssePath, status: "CONNECTING" });
        setSseStreams((prev) => [...prev.filter((s) => s.id !== id), { id, port: currentPort, path: ssePath }]);
        return;
      }

      if (type === "sse:close") {
        const id = String(msg.id ?? "");
        setSseStreams((prev) => prev.filter((s) => s.id !== id));
        return;
      }

      if (type === "ws:open") {
        const id = String(msg.id ?? "");
        const wsPath = normalizeLocalPath(String(msg.path ?? "/"));
        const protocols = Array.isArray(msg.protocols)
          ? msg.protocols.map(String).slice(0, 16)
          : [];
        const sessionId = makeLocalId("ws");
        appendNetwork({ kind: "WS", method: "WS", path: wsPath, status: "CONNECTING" });
        setWsStreams((prev) => [
          ...prev.filter((s) => s.id !== id),
          { id, sessionId, port: currentPort, path: wsPath, protocols },
        ]);
        return;
      }

      if (type === "ws:send") {
        const id = String(msg.id ?? "");
        const entry = wsStreamsRef.current.find((s) => s.id === id);
        if (!entry) return;
        void wsSendRpc({
          sessionId: entry.sessionId,
          isBinary: Boolean(msg.isBinary),
          data: String(msg.data ?? ""),
        }).catch(() => undefined);
        return;
      }

      if (type === "ws:close") {
        const id = String(msg.id ?? "");
        const entry = wsStreamsRef.current.find((s) => s.id === id);
        if (!entry) return;
        const code = typeof msg.code === "number" ? msg.code : undefined;
        const reason = typeof msg.reason === "string" ? msg.reason : undefined;
        void wsCloseRpc({ sessionId: entry.sessionId, code, reason }).catch(() => undefined);
        setWsStreams((prev) => prev.filter((s) => s.id !== id));
        return;
      }

      if (type === "navigate") {
        navigateTo(currentPort, String(msg.path ?? "/"));
        return;
      }

      if (type === "url:changed") {
        if (typeof msg.path === "string") {
          setAddressInput(normalizeLocalPath(msg.path));
        }
        return;
      }

      if (type === "open-external") {
        const url = typeof msg.url === "string" ? msg.url : "";
        if (url) {
          void openExternalUrl(url).catch((err) => {
            toast.error(formatErrorMessage(err, t("detected.openFailed")));
          });
        }
        return;
      }

      if (type === "console") {
        const rawLevel = String(msg.level ?? "log");
        const level: ConsoleEntry["level"] =
          rawLevel === "error" || rawLevel === "warn" || rawLevel === "info" ? rawLevel : "log";
        appendConsole(level, String(msg.message ?? ""));
      }
    },
    [appendConsole, appendNetwork, currentPort, navigateTo, proxyFetchRpc, t, toast, wsCloseRpc, wsSendRpc],
  );

  const handleFrameError = useCallback(
    (event: HtmlFrameErrorEvent) => {
      if (event.type === "csp") return;
      appendConsole("error", `[frame:${event.type}] ${event.message}`);
    },
    [appendConsole],
  );

  const errorCount = useMemo(
    () => consoleLogs.filter((c) => c.level === "error").length,
    [consoleLogs],
  );

  const handleCopyDiagnostics = useCallback(() => {
    const lines: string[] = [
      `### Paseo Portal Web 诊断日志`,
      `- 目标: \`http://127.0.0.1:${currentPort}${snapshot?.path ?? currentPath}\``,
      `- 页面标题: ${snapshot?.title ?? initialTitle ?? "-"}`,
      `- 状态: ${snapshot ? `HTTP ${snapshot.status} (${snapshot.latencyMs}ms)` : loadError ? `ERROR (${loadError})` : "loading"}`,
      `- 活跃流: SSE ${sseStreams.length}, WS ${wsStreams.length}`,
      "",
      `#### Console (${consoleLogs.length})`,
      ...(consoleLogs.length === 0
        ? ["(无)"]
        : consoleLogs.slice(-30).map((c) => `- [${formatTimeShort(c.ts)}] ${c.level.toUpperCase()}: ${c.message}`)),
      "",
      `#### Network (${networkLogs.length})`,
      ...(networkLogs.length === 0
        ? ["(无)"]
        : networkLogs.slice(-30).map((n) => `- [${formatTimeShort(n.ts)}] ${n.method} ${n.path} -> ${n.status}${n.latencyMs !== undefined ? ` (${n.latencyMs}ms)` : ""}`)),
    ];
    void copyText(lines.join("\n"))
      .then(() => toast.show(t("viewer.diagnosticsCopied"), { variant: "success" }))
      .catch(() => toast.error(t("forwards.copyFailed")));
  }, [consoleLogs, currentPath, currentPort, initialTitle, loadError, networkLogs, snapshot, sseStreams.length, t, toast, wsStreams.length]);

  const frameWrapperStyle: ViewStyle = useMemo(() => {
    if (viewport === "mobile") {
      return {
        flex: 1,
        width: "100%",
        maxWidth: 390,
        alignSelf: "center",
        borderLeftWidth: 1,
        borderRightWidth: 1,
        borderColor: colors.border,
        minHeight: 0,
      };
    }
    if (viewport === "desktop") {
      return {
        flex: 1,
        width: "100%",
        maxWidth: 1280,
        alignSelf: "center",
        borderLeftWidth: 1,
        borderRightWidth: 1,
        borderColor: colors.border,
        minHeight: 0,
      };
    }
    return { flex: 1, width: "100%", minHeight: 0 };
  }, [colors.border, viewport]);

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      {/* Active streaming relays mounted per dynamic EventSource / WebSocket */}
      {sseStreams.map((entry) => (
        <WebSseSubscriptionItem key={entry.id} entry={entry} onEvent={handleSseEvent} />
      ))}
      {wsStreams.map((entry) => (
        <WebWsSubscriptionItem key={entry.sessionId} entry={entry} onEvent={handleWsEvent} />
      ))}

      {/* Optional Multi-Tab Strip */}
      {tabs && onSelectTab && onBackToPorts ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "flex-end",
            gap: 4,
            paddingHorizontal: 8,
            paddingTop: 5,
            borderBottomWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <View style={{ paddingBottom: 4, paddingRight: 2 }}>
            <ToolbarButton
              iconName="ArrowLeft"
              label={t("viewer.backToPorts")}
              onPress={onBackToPorts}
              colors={colors}
              variant="ghost"
            />
          </View>
          <View
            style={{
              width: 1,
              height: 16,
              backgroundColor: colors.border,
              marginBottom: 7,
              marginRight: 2,
            }}
          />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ flexDirection: "row", alignItems: "flex-end", gap: 2 }}
            style={{ flex: 1 }}
          >
            {tabs.map((tab) => {
              const isActive = tab.id === activeTabId;
              const dotColor = isActive
                ? loadError
                  ? colors.statusDanger
                  : loading
                    ? colors.foregroundMuted
                    : colors.statusSuccess
                : colors.foregroundMuted;
              return (
                <View
                  key={tab.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingLeft: 9,
                    paddingRight: onCloseTab ? 4 : 9,
                    paddingVertical: 6,
                    borderTopLeftRadius: 6,
                    borderTopRightRadius: 6,
                    borderBottomWidth: 2,
                    borderBottomColor: isActive ? colors.accent : "transparent",
                    backgroundColor: isActive ? colors.surface0 : "transparent",
                  }}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected: isActive }}
                    onPress={() => onSelectTab(tab.id)}
                    style={(pressState: { pressed: boolean; hovered?: boolean }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      opacity: pressState.pressed ? 0.78 : isActive || pressState.hovered ? 1 : 0.75,
                      cursor: "pointer",
                    } as ViewStyle)}
                  >
                    <View
                      style={{
                        width: 6,
                        height: 6,
                        borderRadius: 3,
                        backgroundColor: dotColor,
                        opacity: isActive ? 1 : 0.55,
                      }}
                    />
                    <Text
                      style={{
                        color: isActive ? colors.accent : colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: "700",
                        fontFamily: "monospace",
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      :{tab.port}
                    </Text>
                    <Text
                      numberOfLines={1}
                      style={{
                        color: isActive ? colors.foreground : colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: isActive ? "600" : "400",
                        maxWidth: 170,
                      }}
                    >
                      {tab.title || tab.path}
                    </Text>
                  </Pressable>
                  {onCloseTab ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={t("viewer.closeTab")}
                      onPress={() => onCloseTab(tab.id)}
                      style={(pressState: { pressed: boolean; hovered?: boolean }) => ({
                        width: 18,
                        height: 18,
                        alignItems: "center",
                        justifyContent: "center",
                        borderRadius: 4,
                        backgroundColor:
                          pressState.pressed || pressState.hovered ? colors.surface2 : "transparent",
                        cursor: "pointer",
                      } as ViewStyle)}
                    >
                      <Icon
                        name="X"
                        size={11}
                        color={isActive ? colors.foregroundMuted : colors.foregroundMuted}
                      />
                    </Pressable>
                  ) : null}
                </View>
              );
            })}
          </ScrollView>
        </View>
      ) : null}

      {/* Browser Address & Controls Toolbar */}
      <View
        style={{
          flexDirection: "row",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 5,
          paddingHorizontal: 10,
          paddingVertical: 6,
          borderBottomWidth: 1,
          borderColor: colors.border,
          backgroundColor: colors.surface1,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 1 }}>
          <ToolbarButton
            iconName="ChevronLeft"
            accessibilityLabel={t("viewer.back")}
            disabled={historyIndex <= 0}
            onPress={handleBack}
            colors={colors}
          />
          <ToolbarButton
            iconName="ChevronRight"
            accessibilityLabel={t("viewer.forward")}
            disabled={historyIndex >= history.length - 1}
            onPress={handleForward}
            colors={colors}
          />
          <ToolbarButton
            iconName="RotateCw"
            accessibilityLabel={t("viewer.reload")}
            onPress={handleReload}
            colors={colors}
          />
        </View>

        {/* Unified URL Omnibox */}
        <View
          style={{
            flex: 1,
            minWidth: compact ? 180 : 250,
            flexDirection: "row",
            alignItems: "center",
            borderWidth: 1,
            borderColor: loadError ? colors.statusDanger : colors.border,
            borderRadius: 8,
            backgroundColor: colors.surface0,
            paddingLeft: 8,
            paddingRight: 4,
            minHeight: 30,
            gap: 4,
          }}
        >
          <Icon name="Globe" size={12} color={colors.foregroundMuted} />
          <Text
            style={{
              color: colors.foregroundMuted,
              fontSize: 11,
              fontFamily: "monospace",
              fontVariant: ["tabular-nums"],
            }}
          >
            127.0.0.1:
          </Text>
          <TextInput
            value={portInput}
            onChangeText={setPortInput}
            keyboardType="number-pad"
            onSubmitEditing={handleGo}
            placeholder="8000"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              width: 46,
              paddingVertical: 4,
              paddingHorizontal: 0,
              color: colors.accent,
              fontSize: 12,
              fontWeight: "700",
              fontFamily: "monospace",
            }}
          />
          <View style={{ width: 1, height: 14, backgroundColor: colors.border, marginHorizontal: 2 }} />
          <TextInput
            value={addressInput}
            onChangeText={setAddressInput}
            onSubmitEditing={handleGo}
            placeholder="/"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              flex: 1,
              minWidth: 68,
              paddingHorizontal: 4,
              paddingVertical: 4,
              color: colors.foreground,
              fontSize: 12,
              fontFamily: "monospace",
            }}
          />

          {/* Inline HTTP Status / Latency / Stream Telemetry Pill */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 7,
              paddingVertical: 2,
              borderRadius: 999,
              backgroundColor: colors.surface2,
            }}
          >
            <View
              style={{
                width: 6,
                height: 6,
                borderRadius: 3,
                backgroundColor: loadError
                  ? colors.statusDanger
                  : loading
                    ? colors.foregroundMuted
                    : snapshot && snapshot.status < 400
                      ? colors.statusSuccess
                      : colors.statusWarning,
              }}
            />
            <Text
              style={{
                fontSize: 10,
                fontWeight: "600",
                fontFamily: "monospace",
                fontVariant: ["tabular-nums"],
                color: loadError
                  ? colors.statusDanger
                  : loading
                    ? colors.foregroundMuted
                    : snapshot && snapshot.status < 400
                      ? colors.statusSuccess
                      : colors.statusWarning,
              }}
            >
              {loadError
                ? "ERR"
                : loading
                  ? t("viewer.loadingShort")
                  : snapshot
                    ? `${snapshot.status} · ${snapshot.latencyMs}ms`
                    : "-"}
            </Text>
            {sseStreams.length > 0 ? (
              <Text
                style={{
                  fontSize: 9,
                  fontWeight: "700",
                  fontFamily: "monospace",
                  color: colors.accent,
                }}
              >
                SSE {sseStreams.length}
              </Text>
            ) : null}
            {wsStreams.length > 0 ? (
              <Text
                style={{
                  fontSize: 9,
                  fontWeight: "700",
                  fontFamily: "monospace",
                  color: colors.statusSuccess,
                }}
              >
                WS {wsStreams.length}
              </Text>
            ) : null}
          </View>

          <ToolbarButton
            label={t("viewer.go")}
            onPress={handleGo}
            colors={colors}
            variant="ghost"
          />
        </View>

        {/* Segmented Viewport Presets */}
        {!compact ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 1,
              padding: 2,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface0,
            }}
          >
            <ToolbarButton
              label={t("viewer.vpAuto")}
              active={viewport === "auto"}
              onPress={() => setViewport("auto")}
              colors={colors}
              variant="segmented"
            />
            <ToolbarButton
              label="1280"
              active={viewport === "desktop"}
              onPress={() => setViewport("desktop")}
              colors={colors}
              variant="segmented"
            />
            <ToolbarButton
              label="390"
              active={viewport === "mobile"}
              onPress={() => setViewport("mobile")}
              colors={colors}
              variant="segmented"
            />
          </View>
        ) : null}

        {onOpenBeside ? (
          <ToolbarButton
            iconName="PanelRight"
            label={compact ? undefined : t("viewer.openBeside")}
            accessibilityLabel={t("viewer.openBeside")}
            onPress={() => onOpenBeside(currentPort, snapshot?.path ?? currentPath, snapshot?.title ?? initialTitle)}
            colors={colors}
            variant="ghost"
          />
        ) : null}

        <ToolbarButton
          iconName="Terminal"
          label={errorCount > 0 ? `${t("viewer.devtools")} (${errorCount})` : t("viewer.devtools")}
          active={devtoolsOpen}
          onPress={() => setDevtoolsOpen((v) => !v)}
          colors={colors}
          variant="outline"
        />
      </View>

      {/* Main Web Frame Canvas */}
      <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface2 }}>
        {loadError ? (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24, gap: 12 }}>
            <Icon name="AlertCircle" size={28} color={colors.statusDanger} />
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
              {t("viewer.loadFailed")}
            </Text>
            <Text selectable style={{ color: colors.foregroundMuted, fontSize: 12, fontFamily: "monospace", textAlign: "center", maxWidth: 460 }}>
              http://127.0.0.1:{currentPort}{currentPath} — {loadError}
            </Text>
            <ToolbarButton label={t("viewer.retry")} iconName="RotateCw" active variant="outline" onPress={handleReload} colors={colors} />
          </View>
        ) : snapshot ? (
          <View style={frameWrapperStyle}>
            <HtmlFrame
              key={`${snapshot.virtualUrl}#${reloadNonce}`}
              ref={frameRef}
              html={snapshot.html}
              csp={snapshot.csp}
              fill
              scrollEnabled
              onMessage={handleFrameMessage}
              onError={handleFrameError}
            />
          </View>
        ) : (
          <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 24 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontFamily: "monospace" }}>
              {t("viewer.loading")} http://127.0.0.1:{currentPort}{currentPath}
            </Text>
          </View>
        )}
      </View>

      {/* Collapsible DevTools Drawer */}
      {devtoolsOpen ? (
        <View
          style={{
            height: 204,
            borderTopWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface0,
          }}
        >
          <View
            style={{
              flexDirection: "row",
              justifyContent: "space-between",
              alignItems: "center",
              paddingHorizontal: 10,
              borderBottomWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              {(
                [
                  { id: "console" as const, label: t("viewer.consoleTab"), count: consoleLogs.length, badgeTone: errorCount > 0 ? colors.statusDanger : colors.foregroundMuted },
                  { id: "network" as const, label: t("viewer.networkTab"), count: networkLogs.length, badgeTone: colors.foregroundMuted },
                ]
              ).map((item) => {
                const isActive = devtoolsTab === item.id;
                return (
                  <Pressable
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: isActive }}
                    onPress={() => setDevtoolsTab(item.id)}
                    style={(pressState: { pressed: boolean; hovered?: boolean }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      paddingHorizontal: 8,
                      paddingVertical: 7,
                      borderBottomWidth: 2,
                      borderBottomColor: isActive ? colors.accent : "transparent",
                      opacity: pressState.pressed ? 0.78 : isActive || pressState.hovered ? 1 : 0.75,
                      cursor: "pointer",
                    } as ViewStyle)}
                  >
                    <Text
                      style={{
                        color: isActive ? colors.foreground : colors.foregroundMuted,
                        fontSize: 11,
                        fontWeight: isActive ? "600" : "500",
                      }}
                    >
                      {item.label}
                    </Text>
                    <View
                      style={{
                        paddingHorizontal: 5,
                        paddingVertical: 1,
                        borderRadius: 999,
                        backgroundColor: colors.surface2,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 9,
                          fontWeight: "700",
                          fontFamily: "monospace",
                          fontVariant: ["tabular-nums"],
                          color: item.id === "console" && errorCount > 0 ? item.badgeTone : colors.foregroundMuted,
                        }}
                      >
                        {item.count}
                      </Text>
                    </View>
                  </Pressable>
                );
              })}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: 3 }}>
              <ToolbarButton
                iconName="Copy"
                label={t("viewer.copyDiagnostics")}
                onPress={handleCopyDiagnostics}
                colors={colors}
                variant="ghost"
              />
              <ToolbarButton
                label={t("viewer.clearLogs")}
                onPress={() => {
                  if (devtoolsTab === "console") setConsoleLogs([]);
                  else setNetworkLogs([]);
                }}
                colors={colors}
                variant="ghost"
              />
            </View>
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 4 }}>
            {devtoolsTab === "console" ? (
              consoleLogs.length === 0 ? (
                <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 28, gap: 6 }}>
                  <Icon name="Terminal" size={18} color={colors.foregroundMuted} />
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("viewer.consoleEmpty")}</Text>
                </View>
              ) : (
                consoleLogs.map((entry) => {
                  const levelColor =
                    entry.level === "error"
                      ? colors.statusDanger
                      : entry.level === "warn"
                        ? colors.statusWarning
                        : entry.level === "info"
                          ? colors.accent
                          : colors.foregroundMuted;
                  const levelLabel = entry.level === "error" ? "ERR" : entry.level.toUpperCase();
                  return (
                    <View
                      key={entry.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: 8,
                        paddingVertical: 4,
                        borderBottomWidth: 1,
                        borderColor: colors.border,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 10,
                          fontFamily: "monospace",
                          fontVariant: ["tabular-nums"],
                          color: colors.foregroundMuted,
                          paddingTop: 1,
                        }}
                      >
                        {formatTimeShort(entry.ts)}
                      </Text>
                      <View
                        style={{
                          minWidth: 38,
                          alignItems: "center",
                          paddingHorizontal: 5,
                          paddingVertical: 1,
                          borderRadius: 4,
                          borderWidth: 1,
                          borderColor: levelColor,
                          backgroundColor: colors.surface1,
                        }}
                      >
                        <Text
                          style={{
                            fontSize: 9,
                            fontWeight: "700",
                            fontFamily: "monospace",
                            color: levelColor,
                          }}
                        >
                          {levelLabel}
                        </Text>
                      </View>
                      <Text
                        selectable
                        style={{
                          flex: 1,
                          fontSize: 11,
                          fontFamily: "monospace",
                          color:
                            entry.level === "error"
                              ? colors.statusDanger
                              : entry.level === "warn"
                                ? colors.statusWarning
                                : colors.foreground,
                        }}
                      >
                        {entry.message}
                      </Text>
                    </View>
                  );
                })
              )
            ) : networkLogs.length === 0 ? (
              <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 28, gap: 6 }}>
                <Icon name="Globe" size={18} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("viewer.networkEmpty")}</Text>
              </View>
            ) : (
              networkLogs.map((entry) => {
                const statusNum = Number(entry.status.replace(/\D.*$/, ""));
                const isErr = entry.status === "ERR" || (Number.isFinite(statusNum) && statusNum >= 500);
                const isWarn = Number.isFinite(statusNum) && statusNum >= 400 && statusNum < 500;
                const isStream = entry.kind === "SSE" || entry.kind === "WS";
                const statusColor = isErr
                  ? colors.statusDanger
                  : isWarn
                    ? colors.statusWarning
                    : isStream
                      ? colors.accent
                      : colors.statusSuccess;
                return (
                  <View
                    key={entry.id}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 8,
                      paddingVertical: 4,
                      borderBottomWidth: 1,
                      borderColor: colors.border,
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 10,
                        fontFamily: "monospace",
                        fontVariant: ["tabular-nums"],
                        color: colors.foregroundMuted,
                      }}
                    >
                      {formatTimeShort(entry.ts)}
                    </Text>
                    <View
                      style={{
                        minWidth: 46,
                        alignItems: "center",
                        paddingHorizontal: 5,
                        paddingVertical: 1,
                        borderRadius: 4,
                        backgroundColor: colors.surface2,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 9,
                          fontWeight: "700",
                          fontFamily: "monospace",
                          color: isStream ? colors.accent : colors.foreground,
                        }}
                      >
                        {entry.method}
                      </Text>
                    </View>
                    <Text
                      selectable
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: 11,
                        fontFamily: "monospace",
                        color: colors.foreground,
                      }}
                    >
                      {entry.path}
                    </Text>
                    <View
                      style={{
                        paddingHorizontal: 6,
                        paddingVertical: 1,
                        borderRadius: 999,
                        borderWidth: 1,
                        borderColor: statusColor,
                        backgroundColor: colors.surface1,
                      }}
                    >
                      <Text
                        style={{
                          fontSize: 9,
                          fontWeight: "700",
                          fontFamily: "monospace",
                          fontVariant: ["tabular-nums"],
                          color: statusColor,
                        }}
                      >
                        {entry.status}
                      </Text>
                    </View>
                    <Text
                      style={{
                        minWidth: 44,
                        textAlign: "right",
                        fontSize: 10,
                        fontFamily: "monospace",
                        fontVariant: ["tabular-nums"],
                        color: colors.foregroundMuted,
                      }}
                    >
                      {entry.latencyMs !== undefined ? `${entry.latencyMs}ms` : ""}
                    </Text>
                  </View>
                );
              })
            )}
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

export function PortalWebWorkspacePanel(
  props: PluginWorkspacePanelProps<{ port: number; path?: string; title?: string }>,
) {
  const { port, path, title } = props.params;
  const setTitle = props.tab?.setTitle;
  const safeSetTitle = useCallback(
    (next: string | null) => {
      if (typeof setTitle === "function") {
        setTitle(next);
      }
    },
    [setTitle],
  );

  useEffect(() => {
    const initialLabel = title?.trim() || path?.trim() || "Web";
    safeSetTitle(`:${port} ${initialLabel}`);
  }, [path, port, safeSetTitle, title]);

  useEffect(() => {
    return () => {
      safeSetTitle(null);
    };
  }, [safeSetTitle]);

  const handlePageLoaded = useCallback(
    (info: { port: number; path: string; title: string }) => {
      const label = info.title?.trim() || info.path?.trim() || "Web";
      safeSetTitle(`:${info.port} ${label}`);
    },
    [safeSetTitle],
  );

  return (
    <PortalWebViewer
      key={`${props.host.id}:${props.params.port}`}
      theme={props.theme}
      port={port}
      initialPath={path ?? "/"}
      initialTitle={title}
      onPageLoaded={handlePageLoaded}
      compact={props.layout.compact}
    />
  );
}
