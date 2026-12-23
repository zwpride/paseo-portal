import { describe, expect, it, vi } from "vitest";
import en from "../client/locales/en.json";
import zhCN from "../client/locales/zh-CN.json";
import {
  LOCAL_HOST_SELECTOR,
  buildDetectedItems,
  formatErrorMessage,
  groupDetectedPortsForWorkspace,
  invokeOpenBrowserSafely,
  matchWorkspaceCwd,
  normalizeLocalPath,
  parsePortsSlashArgs,
  resolveBuiltinWebTarget,
  resolveLocalHostSelection,
  resolveTailscaleDirectUrl,
} from "../client/portal-helpers.js";
import type { DetectedPortService } from "../shared/types.js";

function collectLeafKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = [];
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      keys.push(...collectLeafKeys(value as Record<string, unknown>, fullKey));
    } else {
      keys.push(fullKey);
    }
  }
  return keys.sort();
}

function getValueAtPath(obj: Record<string, unknown>, path: string): unknown {
  let cursor: unknown = obj;
  for (const part of path.split(".")) {
    if (!cursor || typeof cursor !== "object") return undefined;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return cursor;
}

function makeService(port: number, overrides: Partial<DetectedPortService> = {}): DetectedPortService {
  return {
    port,
    processName: "node",
    label: `svc-${port}`,
    defaultPath: "/",
    source: "scan",
    protocol: "http",
    httpStatus: 200,
    ...overrides,
  };
}

describe("resolveBuiltinWebTarget", () => {
  it("never picks a foreign host workspace even when it sorts first", () => {
    const target = resolveBuiltinWebTarget({
      port: 8000,
      path: "/report/",
      hasOpenBrowser: true,
      isLocalHostView: false,
      currentHostId: "srv_develop",
      hostWorkspaceRefs: [
        { id: "ws_mac_alpha", hostId: "srv_mac" },
        { id: "ws_develop_orion", hostId: "srv_develop" },
      ],
      currentHostWorkspaces: null,
      peerWorkspaces: {},
      selectedHostRefId: "host_ref_dev",
      pairedHosts: [],
    });

    expect(target).toEqual({
      url: "http://127.0.0.1:8000/report/",
      workspaceId: "ws_develop_orion",
      serverId: "srv_develop",
    });
  });

  it("returns null when the target host has zero open workspaces despite other hosts having workspaces", () => {
    const target = resolveBuiltinWebTarget({
      port: 3000,
      path: "/",
      hasOpenBrowser: true,
      isLocalHostView: false,
      currentHostId: "srv_develop",
      hostWorkspaceRefs: [{ id: "ws_mac_alpha", hostId: "srv_mac" }],
      currentHostWorkspaces: null,
      peerWorkspaces: {},
      selectedHostRefId: "host_ref_dev",
      pairedHosts: [],
    });

    expect(target).toBeNull();
  });

  it("matches service cwd with longest-prefix workspace directory and falls back to firstId", () => {
    const currentHostWorkspaces = {
      firstId: "ws_first",
      byCwd: [
        { cwd: "/work/repo", id: "ws_root" },
        { cwd: "/work/repo/apps/web", id: "ws_web" },
        { cwd: "/work/repo-2", id: "ws_repo2" },
      ],
    };

    const nestedMatch = resolveBuiltinWebTarget({
      port: 5173,
      path: "dashboard",
      hasOpenBrowser: true,
      isLocalHostView: false,
      currentHostId: "srv_develop",
      hostWorkspaceRefs: [{ id: "ws_mac", hostId: "srv_mac" }],
      currentHostWorkspaces,
      peerWorkspaces: {},
      selectedHostRefId: "host_ref_dev",
      pairedHosts: [],
      opts: { cwd: "/work/repo/apps/web/src" },
    });
    expect(nestedMatch).toEqual({
      url: "http://127.0.0.1:5173/dashboard",
      workspaceId: "ws_web",
      serverId: "srv_develop",
    });

    const boundaryFallback = resolveBuiltinWebTarget({
      port: 9000,
      path: "/",
      hasOpenBrowser: true,
      isLocalHostView: false,
      currentHostId: "srv_develop",
      hostWorkspaceRefs: [],
      currentHostWorkspaces,
      peerWorkspaces: {},
      selectedHostRefId: "host_ref_dev",
      pairedHosts: [],
      opts: { cwd: "/other/unmatched" },
    });
    expect(boundaryFallback).toEqual({
      url: "http://127.0.0.1:9000/",
      workspaceId: "ws_first",
      serverId: "srv_develop",
    });

    expect(matchWorkspaceCwd("/work/repo-2/file", "/work/repo")).toBe(false);
    expect(matchWorkspaceCwd("/work/repo-2/file", "/work/repo-2")).toBe(true);
  });

  it("ignores a foreign opts.workspaceId when target host workspace list is known", () => {
    const target = resolveBuiltinWebTarget({
      port: 8080,
      path: "/",
      hasOpenBrowser: true,
      isLocalHostView: false,
      currentHostId: "srv_develop",
      hostWorkspaceRefs: [{ id: "ws_dev_only", hostId: "srv_develop" }],
      currentHostWorkspaces: {
        firstId: "ws_dev_only",
        byCwd: [{ cwd: "/srv/dev", id: "ws_dev_only" }],
      },
      peerWorkspaces: {},
      selectedHostRefId: "host_ref_dev",
      pairedHosts: [],
      opts: { workspaceId: "ws_foreign_mac" },
    });

    expect(target).toEqual({
      url: "http://127.0.0.1:8080/",
      workspaceId: "ws_dev_only",
      serverId: "srv_develop",
    });
  });

  it("resolves peer workspace on local view when a paired host is selected, and current host when __local__ is selected", () => {
    const peerTarget = resolveBuiltinWebTarget({
      port: 8001,
      path: "/metrics",
      hasOpenBrowser: true,
      isLocalHostView: true,
      currentHostId: "srv_mac",
      hostWorkspaceRefs: [{ id: "ws_mac", hostId: "srv_mac" }],
      currentHostWorkspaces: { firstId: "ws_mac", byCwd: [{ cwd: "/Users/me/app", id: "ws_mac" }] },
      peerWorkspaces: {
        srv_develop: { firstId: "ws_dev_1", byCwd: [{ cwd: "/data/exp", id: "ws_dev_exp" }] },
      },
      selectedHostRefId: "ref_dev",
      pairedHosts: [{ id: "ref_dev", paseoServerId: "srv_develop" }],
      opts: { cwd: "/data/exp/run1" },
    });
    expect(peerTarget).toEqual({
      url: "http://127.0.0.1:8001/metrics",
      workspaceId: "ws_dev_exp",
      serverId: "srv_develop",
    });

    const localTarget = resolveBuiltinWebTarget({
      port: 3000,
      path: "/",
      hasOpenBrowser: true,
      isLocalHostView: true,
      currentHostId: "srv_mac",
      hostWorkspaceRefs: [{ id: "ws_mac", hostId: "srv_mac" }],
      currentHostWorkspaces: { firstId: "ws_mac", byCwd: [{ cwd: "/Users/me/app", id: "ws_mac" }] },
      peerWorkspaces: {
        srv_develop: { firstId: "ws_dev_1", byCwd: [] },
      },
      selectedHostRefId: LOCAL_HOST_SELECTOR,
      pairedHosts: [{ id: "ref_dev", paseoServerId: "srv_develop" }],
    });
    expect(localTarget).toEqual({
      url: "http://127.0.0.1:3000/",
      workspaceId: "ws_mac",
      serverId: "srv_mac",
    });
  });

  it("returns null when openBrowser is unavailable", () => {
    const target = resolveBuiltinWebTarget({
      port: 3000,
      path: "/",
      hasOpenBrowser: false,
      isLocalHostView: false,
      currentHostId: "srv_develop",
      hostWorkspaceRefs: [{ id: "ws_dev", hostId: "srv_develop" }],
      currentHostWorkspaces: null,
      peerWorkspaces: {},
      selectedHostRefId: "",
      pairedHosts: [],
    });
    expect(target).toBeNull();
  });
});

describe("invokeOpenBrowserSafely", () => {
  it("catches synchronous openBrowser throws and returns the error message", () => {
    const throwingOpen = vi.fn(() => {
      throw new Error("Workspace is unavailable on the requested host.");
    });

    const result = invokeOpenBrowserSafely(
      throwingOpen,
      { url: "http://127.0.0.1:8000/", workspaceId: "ws_bad", serverId: "srv_develop" },
      "fallback unavailable",
    );

    expect(throwingOpen).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: false,
      message: "Workspace is unavailable on the requested host.",
    });
  });

  it("returns unavailable message when openBrowser or target is missing", () => {
    expect(invokeOpenBrowserSafely(undefined, null, "Unavailable")).toEqual({
      ok: false,
      message: "Unavailable",
    });
    expect(invokeOpenBrowserSafely(() => undefined, null, "No workspace")).toEqual({
      ok: false,
      message: "No workspace",
    });
  });

  it("returns ok when openBrowser succeeds", () => {
    const open = vi.fn();
    const target = { url: "http://127.0.0.1:3000/", workspaceId: "ws_ok", serverId: "srv_ok" };
    expect(invokeOpenBrowserSafely(open, target, "Unavailable")).toEqual({ ok: true });
    expect(open).toHaveBeenCalledWith(target);
  });
});

describe("resolveLocalHostSelection", () => {
  it("defaults to first paired host when present", () => {
    expect(
      resolveLocalHostSelection({
        currentSelection: "",
        pairedHosts: [{ id: "host-a" }, { id: "host-b" }],
      }),
    ).toBe("host-a");
  });

  it("defaults to __local__ when no paired hosts exist", () => {
    expect(
      resolveLocalHostSelection({
        currentSelection: "",
        pairedHosts: [],
      }),
    ).toBe(LOCAL_HOST_SELECTOR);
  });

  it("preserves valid selections including __local__ and resets stale ones", () => {
    expect(
      resolveLocalHostSelection({
        currentSelection: LOCAL_HOST_SELECTOR,
        pairedHosts: [{ id: "host-a" }],
      }),
    ).toBe(LOCAL_HOST_SELECTOR);

    expect(
      resolveLocalHostSelection({
        currentSelection: "host-b",
        pairedHosts: [{ id: "host-a" }, { id: "host-b" }],
      }),
    ).toBe("host-b");

    expect(
      resolveLocalHostSelection({
        currentSelection: "host-removed",
        pairedHosts: [{ id: "host-a" }],
      }),
    ).toBe("host-a");
  });
});

describe("buildDetectedItems", () => {
  const localHostState = {
    hostId: "mac-local",
    hostLabel: "MacBook",
    detectedPorts: [
      makeService(5173, { cwd: "/Users/me/web" }),
      makeService(3000, { cwd: "/Users/me/other" }),
    ],
  };

  const pairedHosts = [
    {
      id: "ref-dev",
      hostId: "linux-dev",
      label: "develop",
      paseoServerId: "srv_dev",
      detectedPorts: [makeService(8000, { cwd: "/work/exp" })],
    },
    {
      id: "ref-gpu",
      hostId: "linux-gpu",
      label: "gpu-box",
      paseoServerId: "srv_gpu",
      detectedPorts: [makeService(6006, { cwd: "/work/tb" })],
    },
  ];

  it("shows local detected ports when __local__ is selected", () => {
    const items = buildDetectedItems({
      isLocalHostView: true,
      selectedHostRefId: LOCAL_HOST_SELECTOR,
      currentHostId: "srv_mac",
      hostState: localHostState,
      pairedHosts,
      filterWorkspaceCwd: "/Users/me/web",
    });

    expect(items.map((i) => i.service.port)).toEqual([5173, 3000]);
    expect(items[0]?.isLocalDirect).toBe(true);
    expect(items[0]?.inWorkspace).toBe(true);
    expect(items[0]?.hostRefId).toBe(LOCAL_HOST_SELECTOR);
    expect(items[0]?.serverId).toBe("srv_mac");
  });

  it("shows local detected ports when pairedHosts is empty on local view", () => {
    const items = buildDetectedItems({
      isLocalHostView: true,
      selectedHostRefId: "",
      currentHostId: "srv_mac",
      hostState: localHostState,
      pairedHosts: [],
    });

    expect(items.map((i) => i.service.port)).toEqual([5173, 3000]);
    expect(items.every((i) => i.isLocalDirect)).toBe(true);
  });

  it("shows only the selected paired host ports when a remote host chip is active", () => {
    const items = buildDetectedItems({
      isLocalHostView: true,
      selectedHostRefId: "ref-gpu",
      currentHostId: "srv_mac",
      hostState: localHostState,
      pairedHosts,
    });

    expect(items).toHaveLength(1);
    expect(items[0]?.service.port).toBe(6006);
    expect(items[0]?.hostLabel).toBe("gpu-box");
    expect(items[0]?.isLocalDirect).toBe(false);
    expect(items[0]?.serverId).toBe("srv_gpu");
  });
});

describe("groupDetectedPortsForWorkspace", () => {
  it("filters ignored ports, sorts ascending, and separates workspace vs other global ports", () => {
    const ports = [
      makeService(9000, { cwd: "/other/service" }),
      makeService(8080, { cwd: "/work/app/sub" }),
      makeService(3000, { cwd: "/work/app", ignored: true }),
      makeService(5173, { cwd: "/work/app-2" }),
      makeService(4000, { cwd: "/work/app" }),
      makeService(7000),
    ];

    const grouped = groupDetectedPortsForWorkspace(ports, "/work/app/");
    expect(grouped.workspacePorts.map((p) => p.port)).toEqual([4000, 8080]);
    expect(grouped.otherPorts.map((p) => p.port)).toEqual([5173, 7000, 9000]);
  });

  it("puts all non-ignored ports in otherPorts when workspaceDir is missing", () => {
    const ports = [
      makeService(8000),
      makeService(3000, { ignored: true }),
      makeService(5000),
    ];
    const grouped = groupDetectedPortsForWorkspace(ports, null);
    expect(grouped.workspacePorts).toEqual([]);
    expect(grouped.otherPorts.map((p) => p.port)).toEqual([5000, 8000]);
  });
});

describe("resolveTailscaleDirectUrl", () => {
  it("returns direct URL only when tailscaleIp is non-empty and bindScope is network", () => {
    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: "100.64.12.34",
        bindScope: "network",
        port: 8000,
        path: "report/",
      }),
    ).toBe("http://100.64.12.34:8000/report/");

    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: " 100.64.12.34 ",
        bindScope: "network",
        port: 3000,
        path: "",
      }),
    ).toBe("http://100.64.12.34:3000/");

    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: "fd7a:115c:a1e0::1",
        bindScope: "network",
        port: 5173,
        path: "/",
      }),
    ).toBe("http://[fd7a:115c:a1e0::1]:5173/");
  });

  it("returns null for loopback services, missing/blank tailscaleIp, or invalid port", () => {
    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: "100.64.12.34",
        bindScope: "loopback",
        port: 8000,
        path: "/",
      }),
    ).toBeNull();
    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: "100.64.12.34",
        port: 8000,
        path: "/",
      }),
    ).toBeNull();
    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: "   ",
        bindScope: "network",
        port: 8000,
        path: "/",
      }),
    ).toBeNull();
    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: null,
        bindScope: "network",
        port: 8000,
        path: "/",
      }),
    ).toBeNull();
    expect(
      resolveTailscaleDirectUrl({
        tailscaleIp: "100.64.12.34",
        bindScope: "network",
        port: 70000,
        path: "/",
      }),
    ).toBeNull();
  });
});

describe("utility helpers", () => {
  it("normalizes local paths and parses /ports slash arguments", () => {
    expect(normalizeLocalPath("")).toBe("/");
    expect(normalizeLocalPath("report/")).toBe("/report/");
    expect(normalizeLocalPath("//evil.com")).toBe("/");
    expect(parsePortsSlashArgs("8000 /report/")).toEqual({ port: 8000, path: "/report/" });
    expect(parsePortsSlashArgs("3000")).toEqual({ port: 3000, path: "/" });
    expect(parsePortsSlashArgs("not-a-port")).toEqual({});
    expect(parsePortsSlashArgs("70000")).toEqual({});
    expect(formatErrorMessage(new Error("boom"))).toBe("boom");
    expect(formatErrorMessage("", "fallback")).toBe("fallback");
  });
});

describe("locale key parity", () => {
  it("keeps identical, non-empty translation keys across en.json and zh-CN.json", () => {
    const enKeys = collectLeafKeys(en as Record<string, unknown>);
    const zhKeys = collectLeafKeys(zhCN as Record<string, unknown>);
    expect(zhKeys).toEqual(enKeys);

    for (const key of enKeys) {
      const enVal = getValueAtPath(en as Record<string, unknown>, key);
      const zhVal = getValueAtPath(zhCN as Record<string, unknown>, key);
      expect(typeof enVal, `en key ${key}`).toBe("string");
      expect(typeof zhVal, `zh-CN key ${key}`).toBe("string");
      expect((enVal as string).trim().length, `en empty ${key}`).toBeGreaterThan(0);
      expect((zhVal as string).trim().length, `zh-CN empty ${key}`).toBeGreaterThan(0);
    }
  });
});
