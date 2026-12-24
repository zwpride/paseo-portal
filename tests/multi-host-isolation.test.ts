import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalService } from "../server/portal-service.js";
import { SafeLogger } from "../server/redact.js";
import { FilePortalStorage } from "../server/storage.js";
import type { AutoConnectBundle, DetectedPortService, PortalFullState } from "../shared/types.js";

vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: <T,>(cfg: T) => ({
    ...cfg,
    message: (key: string) => key,
  }),
  useRpc: () => async () => null,
}));

import {
  ensureWorkspaceHeaderButton,
  initPortalHeaderButtons,
  resetPortalHeaderButtonsForTesting,
} from "../client/header-button.js";

interface ButtonRecord {
  id: string;
  workspaceId: string;
  label?: string;
  removed: boolean;
  updates: Array<{ label?: string }>;
}

interface MockHostClient {
  client: PluginClientContext;
  buttons: Map<string, ButtonRecord>;
  emitState: (state: PortalFullState) => void;
  setWorkspaces: (ids: string[]) => void;
  resolveRpc: (state: PortalFullState) => void;
  isUnsubscribed: () => boolean;
  listCallCount: () => number;
}

function makeDetectedPort(
  port: number,
  overrides: Partial<DetectedPortService> = {},
): DetectedPortService {
  return {
    port,
    processName: "node",
    label: `Service ${port}`,
    defaultPath: "/",
    source: "scan",
    bindScope: "loopback",
    protocol: "http",
    httpStatus: 200,
    ...overrides,
  };
}

function makePortalState(
  hostId: string,
  paseoServerId: string | null,
  detectedPorts: DetectedPortService[],
): PortalFullState {
  return {
    version: "0.4.1",
    hostLabel: hostId,
    hostId,
    paseoServerId,
    tailscaleIp: null,
    localControllerPort: null,
    directPort: null,
    detectedPorts,
    portAttributes: [],
    settings: {
      relayEndpoint: "relay.example.test:443",
      relayUseTls: true,
      requireLocalAuth: true,
      defaultAutoOpen: true,
      autoForwardNewPorts: false,
      notifyOnNewPort: true,
    },
    forwards: [],
    pairedHosts: [],
    sharing: {
      relayEnabled: false,
      relayStatus: "disabled",
      relayFault: null,
      routeIdPreview: null,
      authorizedServices: [],
      pendingAgentPreviews: [],
      staticPreviews: [],
      activePairings: [],
      activeDataSessions: 0,
      activeUpstreamStreams: 0,
      activeUpstreamWebSockets: 0,
    },
  };
}

function createMockHostClient(options: {
  initialWorkspaces?: string[];
  deferRpc?: boolean;
  rpcState?: PortalFullState;
  omitWorkspacesList?: boolean;
}): MockHostClient {
  const buttons = new Map<string, ButtonRecord>();
  let workspaceIds = [...(options.initialWorkspaces ?? [])];
  let subHandler: ((state: PortalFullState) => void) | null = null;
  let unsubscribed = false;
  let listCalls = 0;

  let resolveDeferredRpc: ((state: PortalFullState) => void) | null = null;
  const rpcPromise = options.deferRpc
    ? new Promise<PortalFullState>((resolve) => {
        resolveDeferredRpc = resolve;
      })
    : options.rpcState
      ? Promise.resolve(options.rpcState)
      : new Promise<PortalFullState>(() => {});

  const client = {
    addHeaderButton: (contribution: {
      id: string;
      workspaceId: string;
      button: { label?: string };
    }) => {
      const record: ButtonRecord = {
        id: contribution.id,
        workspaceId: contribution.workspaceId,
        label: contribution.button.label,
        removed: false,
        updates: [],
      };
      buttons.set(contribution.workspaceId, record);
      return {
        update: (patch: { label?: string }) => {
          record.label = patch.label;
          record.updates.push(patch);
        },
        remove: () => {
          record.removed = true;
          buttons.delete(contribution.workspaceId);
        },
      };
    },
    subscribe: (_contract: unknown, _input: unknown, onEvent: (state: PortalFullState) => void) => {
      subHandler = onEvent;
      return () => {
        unsubscribed = true;
        subHandler = null;
      };
    },
    rpc: () => rpcPromise,
    paseo: options.omitWorkspacesList
      ? {}
      : {
          workspaces: {
            list: async () => {
              listCalls += 1;
              return { entries: workspaceIds.map((id) => ({ id })) };
            },
          },
        },
  } as unknown as PluginClientContext;

  return {
    client,
    buttons,
    emitState: (state) => subHandler?.(state),
    setWorkspaces: (ids) => {
      workspaceIds = [...ids];
    },
    resolveRpc: (state) => {
      resolveDeferredRpc?.(state);
    },
    isUnsubscribed: () => unsubscribed,
    listCallCount: () => listCalls,
  };
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 10));
}

const tempDirs: string[] = [];
const activeServices: PortalService[] = [];
const activeServers: Server[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function startHttpServer(body: string): Promise<{ server: Server; port: number }> {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind test HTTP server");
  activeServers.push(server);
  return { server, port: addr.port };
}

async function closeHttpServer(server: Server): Promise<void> {
  const idx = activeServers.indexOf(server);
  if (idx >= 0) activeServers.splice(idx, 1);
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function createService(opts: {
  dir: string;
  hostLabel: string;
  paseoServerId: string;
  enableDirect?: boolean;
  enableLocalController?: boolean;
}): PortalService {
  const storage = new FilePortalStorage(join(opts.dir, `${opts.hostLabel}.json`));
  const service = new PortalService({
    storage,
    logger: new SafeLogger({ debug: false }),
    hostLabel: opts.hostLabel,
    paseoServerId: opts.paseoServerId,
    enableRelay: false,
    enableDirect: opts.enableDirect ?? true,
    directBindHost: "127.0.0.1",
    enableLocalController: opts.enableLocalController ?? true,
    localControllerPort: 0,
    portScanIntervalMs: 0,
    disableRelayDial: true,
    disableSshDial: true,
  });
  activeServices.push(service);
  return service;
}

afterEach(async () => {
  resetPortalHeaderButtonsForTesting();
  vi.restoreAllMocks();
  while (activeServices.length > 0) {
    await activeServices.pop()!.stop();
  }
  while (activeServers.length > 0) {
    await closeHttpServer(activeServers[0]);
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("header-button multi-host isolation", () => {
  it("keeps both hosts alive simultaneously, isolates port counts, routes by explicit hostId, and disposes independently", async () => {
    const DummyPopover = (() => null) as unknown as Parameters<typeof initPortalHeaderButtons>[1];
    const hostA = createMockHostClient({
      initialWorkspaces: ["ws_dev_1"],
      rpcState: makePortalState("portal_dev", "srv_dev", [
        makeDetectedPort(8000),
        makeDetectedPort(8001),
        makeDetectedPort(8002, { ignored: true }),
      ]),
    });
    const hostB = createMockHostClient({
      initialWorkspaces: ["ws_mac_1"],
      rpcState: makePortalState("portal_mac", "srv_mac", [makeDetectedPort(3000)]),
    });

    const disposeA = initPortalHeaderButtons(hostA.client, DummyPopover);
    const disposeB = initPortalHeaderButtons(hostB.client, DummyPopover);
    await flushAsync();

    // Initializing host B MUST NOT dispose or unsubscribe host A.
    expect(hostA.isUnsubscribed()).toBe(false);
    expect(hostB.isUnsubscribed()).toBe(false);

    // Explicit hostId routing supports both paseoServerId and portal hostId.
    ensureWorkspaceHeaderButton("ws_dev_1", "srv_dev");
    ensureWorkspaceHeaderButton("ws_dev_2", "portal_dev");
    ensureWorkspaceHeaderButton("ws_mac_1", "srv_mac");

    expect(hostA.buttons.size).toBe(2);
    expect(hostA.buttons.get("ws_dev_1")?.label).toBe("Ports (2)");
    expect(hostA.buttons.get("ws_dev_2")?.label).toBe("Ports (2)");
    expect(hostB.buttons.size).toBe(1);
    expect(hostB.buttons.get("ws_mac_1")?.label).toBe("Ports (1)");

    // Updating host A's count must not mutate host B's buttons.
    hostA.emitState(
      makePortalState("portal_dev", "srv_dev", [
        makeDetectedPort(8000),
        makeDetectedPort(8001),
        makeDetectedPort(8003),
      ]),
    );
    expect(hostA.buttons.get("ws_dev_1")?.label).toBe("Ports (3)");
    expect(hostA.buttons.get("ws_dev_2")?.label).toBe("Ports (3)");
    expect(hostB.buttons.get("ws_mac_1")?.label).toBe("Ports (1)");

    // Disposing host A leaves host B intact.
    disposeA();
    expect(hostA.isUnsubscribed()).toBe(true);
    expect(hostA.buttons.size).toBe(0);
    expect(hostB.isUnsubscribed()).toBe(false);
    expect(hostB.buttons.size).toBe(1);
    expect(hostB.buttons.get("ws_mac_1")?.label).toBe("Ports (1)");

    disposeB();
    expect(hostB.isUnsubscribed()).toBe(true);
    expect(hostB.buttons.size).toBe(0);
  });

  it("routes 1-arg ensureWorkspaceHeaderButton via owned workspace IDs with lazy refresh, and queues deferred hostId calls", async () => {
    const DummyPopover = (() => null) as unknown as Parameters<typeof initPortalHeaderButtons>[1];
    const hostA = createMockHostClient({
      initialWorkspaces: ["ws_a1"],
      deferRpc: true,
    });
    const hostB = createMockHostClient({
      initialWorkspaces: ["ws_b1"],
      deferRpc: true,
    });

    initPortalHeaderButtons(hostA.client, DummyPopover);
    initPortalHeaderButtons(hostB.client, DummyPopover);

    // Queue explicit hostId request before RPC resolves.
    ensureWorkspaceHeaderButton("ws_deferred_b", "srv_b");
    expect(hostA.buttons.size).toBe(0);
    expect(hostB.buttons.size).toBe(0);

    // 1-arg routing finds the owning host even while RPC identity is still pending.
    ensureWorkspaceHeaderButton("ws_a1");
    ensureWorkspaceHeaderButton("ws_b1");
    await flushAsync();

    expect(hostA.buttons.has("ws_a1")).toBe(true);
    expect(hostA.buttons.has("ws_b1")).toBe(false);
    expect(hostB.buttons.has("ws_b1")).toBe(true);
    expect(hostB.buttons.has("ws_a1")).toBe(false);

    // Lazy refresh picks up a newly created workspace on host B.
    hostB.setWorkspaces(["ws_b1", "ws_b2"]);
    ensureWorkspaceHeaderButton("ws_b2");
    await flushAsync();

    expect(hostB.buttons.has("ws_b2")).toBe(true);
    expect(hostA.buttons.has("ws_b2")).toBe(false);

    // Unknown workspace MUST NOT fall back to an arbitrary host when 2 managers exist.
    ensureWorkspaceHeaderButton("ws_unknown");
    await flushAsync();
    expect(hostA.buttons.has("ws_unknown")).toBe(false);
    expect(hostB.buttons.has("ws_unknown")).toBe(false);

    // Resolving deferred RPCs flushes queued explicit request strictly to host B with its own count.
    hostA.resolveRpc(makePortalState("portal_a", "srv_a", [makeDetectedPort(9001)]));
    hostB.resolveRpc(
      makePortalState("portal_b", "srv_b", [makeDetectedPort(9002), makeDetectedPort(9003)]),
    );
    await flushAsync();

    expect(hostA.buttons.get("ws_a1")?.label).toBe("Ports (1)");
    expect(hostB.buttons.get("ws_b1")?.label).toBe("Ports (2)");
    expect(hostB.buttons.get("ws_b2")?.label).toBe("Ports (2)");
    expect(hostB.buttons.get("ws_deferred_b")?.label).toBe("Ports (2)");
    expect(hostA.buttons.has("ws_deferred_b")).toBe(false);
  });

  it("falls back to the sole manager for 1-arg calls when only one host is registered", async () => {
    const DummyPopover = (() => null) as unknown as Parameters<typeof initPortalHeaderButtons>[1];
    const sole = createMockHostClient({
      omitWorkspacesList: true,
      rpcState: makePortalState("portal_sole", "srv_sole", [makeDetectedPort(5173)]),
    });

    initPortalHeaderButtons(sole.client, DummyPopover);
    ensureWorkspaceHeaderButton("ws_unlisted");
    await flushAsync();

    expect(sole.buttons.has("ws_unlisted")).toBe(true);
    expect(sole.buttons.get("ws_unlisted")?.label).toBe("Ports (1)");
  });
});

describe("PortalService forward-port exclusion and multi-host safety", () => {
  it("immediately strips active forward listener ports from getState() and getAutoConnectBundle() on open, update, and stop", async () => {
    const dir = createTempDir("portal-fwd-excl-");
    const remote = createService({ dir, hostLabel: "develop", paseoServerId: "srv_develop" });
    const mac = createService({ dir, hostLabel: "macbook", paseoServerId: "srv_macbook" });
    await remote.start();
    await mac.start();

    const remoteSrv = await startHttpServer("<html><title>Remote App</title><body>ok</body></html>");
    // Spin up a local server on mac, scan it into mac's portScanner.lastSnapshot, then close it
    // so mac can bind its forward listener to the exact same local port while lastSnapshot still holds it.
    const transientLocal = await startHttpServer("<html><title>Old Local</title><body>old</body></html>");
    const sharedPort = transientLocal.port;
    const secondSrv = await startHttpServer("<html><title>Other Local</title><body>other</body></html>");
    const secondPort = secondSrv.port;

    await remote.scanListeningPorts();
    await mac.scanListeningPorts();
    expect(mac.getState().detectedPorts.some((svc) => svc.port === sharedPort)).toBe(true);

    await closeHttpServer(transientLocal.server);
    await closeHttpServer(secondSrv.server);

    const [paired] = await mac.syncRemoteBundles([remote.getAutoConnectBundle()]);
    expect(paired).toBeTruthy();

    const emitted: PortalFullState[] = [];
    const unsub = mac.subscribe((s) => emitted.push(s));

    // Open forward bound to local `sharedPort` without waiting for a rescan.
    const opened = await mac.openForward({
      hostRefId: paired.id,
      remotePort: remoteSrv.port,
      preferredLocalPort: sharedPort,
      name: "Remote App",
    });
    expect(opened.forward.actualLocalPort).toBe(sharedPort);

    // Must immediately disappear from both getState() and getAutoConnectBundle().
    expect(mac.getState().detectedPorts.some((svc) => svc.port === sharedPort)).toBe(false);
    expect(mac.getAutoConnectBundle().detectedPorts.some((svc) => svc.port === sharedPort)).toBe(false);
    expect(emitted.at(-1)?.detectedPorts.some((svc) => svc.port === sharedPort)).toBe(false);

    // Updating the forward to bind `secondPort` immediately excludes `secondPort`.
    const updated = await mac.updateForward({
      id: opened.forward.id,
      preferredLocalPort: secondPort,
    });
    expect(updated.forward.actualLocalPort).toBe(secondPort);
    expect(mac.getState().detectedPorts.some((svc) => svc.port === secondPort)).toBe(false);
    expect(mac.getAutoConnectBundle().detectedPorts.some((svc) => svc.port === secondPort)).toBe(false);

    // Stopping and removing the forward succeeds cleanly and notifies listeners.
    const afterStop = await mac.stopForward(opened.forward.id);
    expect(afterStop.forwards.find((f) => f.id === opened.forward.id)?.status).toBe("stopped");
    const afterRemove = await mac.removeForward(opened.forward.id);
    expect(afterRemove.forwards).toHaveLength(0);

    unsub();
  });

  it("excludes self bundles by hostId, paseoServerId, and routeId, and prevents self-pairing", async () => {
    const dir = createTempDir("portal-self-excl-");
    const mac = createService({ dir, hostLabel: "macbook", paseoServerId: "srv_macbook" });
    await mac.start();

    const selfBundle = mac.getAutoConnectBundle();
    const byExactSelf: AutoConnectBundle = { ...selfBundle };
    const bySameHostId: AutoConnectBundle = {
      ...selfBundle,
      paseoServerId: "srv_other",
      routeId: "rt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    };
    const bySameServerId: AutoConnectBundle = {
      ...selfBundle,
      hostId: "portal_other",
      routeId: "rt-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    };
    const bySameRouteId: AutoConnectBundle = {
      ...selfBundle,
      hostId: "portal_other_2",
      paseoServerId: "srv_other_2",
    };

    const synced = await mac.syncRemoteBundles([
      byExactSelf,
      bySameHostId,
      bySameServerId,
      bySameRouteId,
    ]);
    expect(synced).toHaveLength(0);
    expect(mac.getState().pairedHosts).toHaveLength(0);

    const selfOffer = mac.createPairingOffer({ label: "Self Test" });
    await expect(mac.addPairedHost(selfOffer.pairingCode)).rejects.toThrow(/itself/i);
    expect(mac.getState().pairedHosts).toHaveLength(0);
  });

  it("does not auto-forward this host's own listener ports or leak local self rules onto remote hosts", async () => {
    const dir = createTempDir("portal-autofwd-guard-");
    const remote = createService({ dir, hostLabel: "develop", paseoServerId: "srv_develop" });
    const mac = createService({ dir, hostLabel: "macbook", paseoServerId: "srv_macbook" });
    await remote.start();
    await mac.start();

    mac.updateSettings({ autoForwardNewPorts: true });

    const remoteSrv = await startHttpServer("<html><title>Remote Web</title><body>hi</body></html>");
    const localCtrlPort = mac.localControllerPort!;
    const macDirectPort = mac.directPort!;

    // Local "self" autoForward rule for remoteSrv.port MUST NOT force remote's port to forward when autoForwardNewPorts is false.
    mac.updateSettings({ autoForwardNewPorts: false });
    await mac.setPortAttribute({
      hostKey: "self",
      port: remoteSrv.port,
      autoForward: true,
    });

    const remoteBundle = remote.getAutoConnectBundle();
    await mac.syncRemoteBundles([
      {
        ...remoteBundle,
        detectedPorts: [
          makeDetectedPort(remoteSrv.port, { autoForward: false }),
          makeDetectedPort(localCtrlPort, { protocol: "http", label: "Mac Ctrl Echo" }),
          makeDetectedPort(macDirectPort, { protocol: "http", label: "Mac Direct Echo" }),
        ],
      },
    ]);
    expect(mac.getState().forwards).toHaveLength(0);

    // Even with autoForwardNewPorts: true, mac's own listener ports must never be auto-forwarded.
    mac.updateSettings({ autoForwardNewPorts: true });
    await mac.syncRemoteBundles([
      {
        ...remoteBundle,
        detectedPorts: [
          makeDetectedPort(localCtrlPort, { protocol: "http", label: "Mac Ctrl Echo" }),
          makeDetectedPort(macDirectPort, { protocol: "http", label: "Mac Direct Echo" }),
        ],
      },
    ]);
    expect(mac.getState().forwards).toHaveLength(0);
  });
});
