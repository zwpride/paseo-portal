import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectTailscaleIp,
  isTailscaleInterfaceName,
} from "../server/net-discovery.js";
import {
  areDetectedPortsEqual,
  classifyBindScope,
  mergeProcNetPorts,
  parseLsofOutput,
  parseSsOutput,
  PortScanner,
} from "../server/port-scanner.js";
import { PortalService } from "../server/portal-service.js";
import { SafeLogger } from "../server/redact.js";
import { FilePortalStorage } from "../server/storage.js";
import {
  AutoConnectBundleSchema,
  DetectedPortServiceSchema,
  PortalFullStateSchema,
  type DetectedPortService,
} from "../shared/types.js";

const servers: Server[] = [];
const sockets = new Set<Socket>();
const tempDirs: string[] = [];

async function listenTcp(host: string): Promise<number> {
  const srv = createServer();
  srv.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
  });
  servers.push(srv);
  await new Promise<void>((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, host, () => resolve());
  });
  return (srv.address() as AddressInfo).port;
}

afterEach(async () => {
  for (const socket of sockets) {
    socket.destroy();
  }
  sockets.clear();
  while (servers.length > 0) {
    const srv = servers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Tailscale interface and IP detection", () => {
  it("classifies Tailscale interface names accurately and excludes container/NIC names", () => {
    expect(isTailscaleInterfaceName("tailscale0")).toBe(true);
    expect(isTailscaleInterfaceName("tailscale")).toBe(true);
    expect(isTailscaleInterfaceName("tailscale1", "255.255.255.255")).toBe(true);
    expect(isTailscaleInterfaceName("ts0")).toBe(true);
    expect(isTailscaleInterfaceName("ts12")).toBe(true);
    expect(isTailscaleInterfaceName("tun-tailscale")).toBe(true);
    expect(isTailscaleInterfaceName("TAILSCALE0")).toBe(true);

    expect(isTailscaleInterfaceName("utun4", "255.255.255.255")).toBe(true);
    expect(isTailscaleInterfaceName("utun4", "255.255.255.0")).toBe(false);
    expect(isTailscaleInterfaceName("utun4", null)).toBe(false);
    expect(isTailscaleInterfaceName("utun4")).toBe(false);

    expect(isTailscaleInterfaceName("eth0", "255.255.255.255")).toBe(false);
    expect(isTailscaleInterfaceName("ens3", "255.255.255.0")).toBe(false);
    expect(isTailscaleInterfaceName("en0", "255.255.255.0")).toBe(false);
    expect(isTailscaleInterfaceName("docker0", "255.255.0.0")).toBe(false);
    expect(isTailscaleInterfaceName("cni0", "255.255.255.0")).toBe(false);
  });

  it("avoids Kubernetes/container CGNAT false positives on eth0", () => {
    expect(
      detectTailscaleIp({
        eth0: [
          {
            address: "100.101.4.234",
            netmask: "255.255.255.0",
            family: "IPv4",
            internal: false,
          },
        ],
      }),
    ).toBeNull();
  });

  it("detects tailscale0 IPv4 with /32 or /8 netmask", () => {
    expect(
      detectTailscaleIp({
        eth0: [
          {
            address: "100.101.4.234",
            netmask: "255.255.255.0",
            family: "IPv4",
            internal: false,
          },
        ],
        tailscale0: [
          {
            address: "100.90.1.2",
            netmask: "255.255.255.255",
            family: "IPv4",
            internal: false,
          },
        ],
      }),
    ).toBe("100.90.1.2");

    expect(
      detectTailscaleIp({
        tailscale0: [
          {
            address: "100.90.1.2",
            netmask: "255.0.0.0",
            family: "IPv4",
            internal: false,
          },
        ],
      }),
    ).toBe("100.90.1.2");
  });

  it("requires /32 netmask on macOS utun interfaces", () => {
    expect(
      detectTailscaleIp({
        utun4: [
          {
            address: "100.88.2.3",
            netmask: "255.255.255.255",
            family: "IPv4",
            internal: false,
          },
        ],
      }),
    ).toBe("100.88.2.3");

    expect(
      detectTailscaleIp({
        utun4: [
          {
            address: "100.88.2.3",
            netmask: "255.255.255.0",
            family: "IPv4",
            internal: false,
          },
        ],
      }),
    ).toBeNull();
  });

  it("skips internal, IPv6, and non-CGNAT entries on Tailscale interfaces", () => {
    expect(
      detectTailscaleIp({
        tailscale0: [
          { address: "100.90.1.2", netmask: "255.255.255.255", family: "IPv4", internal: true },
          { address: "fd7a:115c:a1e0::1", netmask: "ffff:ffff:ffff::", family: "IPv6", internal: false },
          { address: "192.168.1.5", netmask: "255.255.255.0", family: "IPv4", internal: false },
        ],
      }),
    ).toBeNull();
  });
});

describe("PortScanner bindScope classification", () => {
  it("classifies individual bind hosts correctly", () => {
    expect(classifyBindScope("127.0.0.1")).toBe("loopback");
    expect(classifyBindScope("127.0.0.53")).toBe("loopback");
    expect(classifyBindScope("::1")).toBe("loopback");
    expect(classifyBindScope("[::1]")).toBe("loopback");
    expect(classifyBindScope("localhost")).toBe("loopback");

    expect(classifyBindScope("0.0.0.0")).toBe("network");
    expect(classifyBindScope("::")).toBe("network");
    expect(classifyBindScope("[::]")).toBe("network");
    expect(classifyBindScope("*")).toBe("network");
    expect(classifyBindScope("100.90.1.2")).toBe("network");
    expect(classifyBindScope("192.168.1.10")).toBe("network");
  });

  it("merges /proc/net/tcp and /proc/net/tcp6 listeners per port", () => {
    // 0BB8 = 3000, 0FA0 = 4000, 1388 = 5000, 1F90 = 8080, 238C = 9100
    const tcp4 = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1001 1 0 100 0",
      "   1: 00000000:0FA0 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1002 1 0 100 0",
      "   2: 0100007F:1388 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1003 1 0 100 0",
      "   3: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1004 1 0 100 0",
      "   4: 02015A64:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1005 1 0 100 0",
      "   5: EA046564:238C 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1006 1 0 100 0",
    ].join("\n");
    const tcp6 = [
      "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 00000000000000000000000001000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2001 1 0 100 0",
      "   1: 00000000000000000000000000000000:1388 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 2002 1 0 100 0",
    ].join("\n");

    const merged = mergeProcNetPorts(tcp4, tcp6);
    expect(merged.get(3000)?.bindScope).toBe("loopback");
    expect(merged.get(4000)?.bindScope).toBe("network");
    // 127.0.0.1 + :: -> network
    expect(merged.get(5000)?.bindScope).toBe("network");
    // 127.0.0.1 + 100.90.1.2 -> network
    expect(merged.get(8080)?.bindScope).toBe("network");
    // eth0-only 100.101.4.234:9100 excluded
    expect(merged.has(9100)).toBe(false);
  });

  it("merges ss -tlnp listeners per port and upgrades bindScope to network", () => {
    const ssOutput = [
      "State  Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
      'LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:(("node",pid=101,fd=18))',
      'LISTEN 0 511 [::1]:3000 [::]:* users:(("node",pid=101,fd=19))',
      'LISTEN 0 511 127.0.0.1:4000 0.0.0.0:* users:(("python3",pid=102,fd=3))',
      'LISTEN 0 511 0.0.0.0:4000 0.0.0.0:* users:(("python3",pid=102,fd=4))',
      'LISTEN 0 511 [::]:5173 [::]:* users:(("vite",pid=103,fd=12))',
      'LISTEN 0 511 *:6006 *:* users:(("node",pid=104,fd=12))',
    ].join("\n");

    const listeners = parseSsOutput(ssOutput);
    const byPort = new Map(listeners.map((l) => [l.port, l]));
    expect(byPort.get(3000)?.bindScope).toBe("loopback");
    expect(byPort.get(4000)?.bindScope).toBe("network");
    expect(byPort.get(5173)?.bindScope).toBe("network");
    expect(byPort.get(6006)?.bindScope).toBe("network");
  });

  it("merges macOS lsof listeners per port and upgrades bindScope to network", () => {
    const lsofOutput = [
      "p201",
      "cnode",
      "n127.0.0.1:3000",
      "n[::1]:3000",
      "p202",
      "cpython3",
      "n127.0.0.1:4000",
      "n*:4000",
      "p203",
      "cvite",
      "n[::]:5173",
      "p204",
      "capp",
      "n127.0.0.1:8080",
      "n100.88.2.3:8080",
    ].join("\n");

    const listeners = parseLsofOutput(lsofOutput);
    const byPort = new Map(listeners.map((l) => [l.port, l]));
    expect(byPort.get(3000)?.bindScope).toBe("loopback");
    expect(byPort.get(4000)?.bindScope).toBe("network");
    expect(byPort.get(5173)?.bindScope).toBe("network");
    expect(byPort.get(8080)?.bindScope).toBe("network");
  });

  it("detects bindScope changes in areDetectedPortsEqual", () => {
    const base: DetectedPortService = {
      port: 3000,
      processName: "node",
      label: "Vite",
      defaultPath: "/",
      source: "scan",
      bindScope: "loopback",
      protocol: "http",
    };
    expect(areDetectedPortsEqual([base], [{ ...base }])).toBe(true);
    expect(areDetectedPortsEqual([base], [{ ...base, bindScope: "network" }])).toBe(false);
  });

  it("classifies real listening sockets and defaults synthetic agent entries safely", async () => {
    const loopbackPort = await listenTcp("127.0.0.1");
    const wildcardPort = await listenTcp("0.0.0.0");
    const syntheticAgentPort = 64999;

    const scanner = new PortScanner();
    const scanned = await scanner.scanNow(new Set(), [
      {
        id: "prev_agent_wildcard",
        workspaceId: "ws_1",
        workspaceCwd: "/tmp",
        agentId: "agent_1",
        port: wildcardPort,
        path: "/",
        title: "Agent Wildcard",
        createdAt: new Date().toISOString(),
        status: "approved",
      },
      {
        id: "prev_agent_only",
        workspaceId: "ws_1",
        workspaceCwd: "/tmp",
        agentId: "agent_1",
        port: syntheticAgentPort,
        path: "/",
        title: "Agent Only",
        createdAt: new Date().toISOString(),
        status: "approved",
      },
    ]);

    const byPort = new Map(scanned.map((s) => [s.port, s]));
    expect(byPort.get(loopbackPort)?.bindScope).toBe("loopback");
    expect(byPort.get(wildcardPort)?.bindScope).toBe("network");
    expect(byPort.get(wildcardPort)?.source).toBe("agent");
    expect(byPort.get(syntheticAgentPort)?.source).toBe("agent");
    expect(byPort.get(syntheticAgentPort)?.bindScope).toBe("loopback");
  });
});

describe("Portal v1.2.0 schemas and PortalService fields", () => {
  it("defaults bindScope and tailscaleIp in schemas and emits version 1.2.0 + tailscaleIp", () => {
    const parsedPort = DetectedPortServiceSchema.parse({
      port: 3000,
      processName: "node",
      label: "Dev",
      source: "scan",
    });
    expect(parsedPort.bindScope).toBe("loopback");

    const dir = mkdtempSync(join(tmpdir(), "portal-v12-"));
    tempDirs.push(dir);
    const service = new PortalService({
      storage: new FilePortalStorage(join(dir, "config.json")),
      logger: new SafeLogger({ debug: false }),
      hostLabel: "test-v12",
      paseoServerId: "srv_v12",
      enableRelay: false,
      enableDirect: false,
      enableLocalController: false,
      portScanIntervalMs: 0,
    });

    const state = service.getState();
    expect(state.version).toBe("1.3.0");
    expect("tailscaleIp" in state).toBe(true);
    expect(state.tailscaleIp === null || typeof state.tailscaleIp === "string").toBe(true);

    const parsedState = PortalFullStateSchema.parse(state);
    expect(parsedState.tailscaleIp).toBe(state.tailscaleIp);

    const bundle = service.getAutoConnectBundle();
    expect("tailscaleIp" in bundle).toBe(true);
    expect(bundle.tailscaleIp === null || typeof bundle.tailscaleIp === "string").toBe(true);
    const parsedBundle = AutoConnectBundleSchema.parse({
      ...bundle,
      tailscaleIp: undefined,
    });
    expect(parsedBundle.tailscaleIp).toBeUndefined();
  });
});
