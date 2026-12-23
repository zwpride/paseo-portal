import { once } from "node:events";
import { createServer, request as httpRequest, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PortalService } from "../server/portal-service.js";
import { MemoryPortalStorage } from "../server/storage.js";
import { SafeLogger } from "../server/redact.js";
import { discoverDirectEndpoints } from "../server/net-discovery.js";

async function startHtmlServer(html: string): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");
  return { server, port: addr.port };
}

async function rawHttpGet(
  connectHost: string,
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string; setCookie?: string }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ hostname: connectHost, port, path, method: "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const sc = res.headers["set-cookie"];
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString("utf8"),
          setCookie: Array.isArray(sc) ? sc[0] : sc,
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

describe("v0.3.0 VS Code Ports features", () => {
  const logger = new SafeLogger({ debug: false });
  let htmlSrv: { server: Server; port: number };
  let remote: PortalService;
  let mac: PortalService;
  let freePortReserve: Server;
  let freeTargetPort = 0;

  beforeAll(async () => {
    htmlSrv = await startHtmlServer(
      "<!doctype html><html><head><title>My Experiment v3</title></head><body><h1>Hello</h1></body></html>",
    );

    // Pick a currently free port to test same-port binding cleanly.
    freePortReserve = createServer();
    freePortReserve.listen(0, "127.0.0.1");
    await once(freePortReserve, "listening");
    const addr = freePortReserve.address();
    freeTargetPort = typeof addr === "object" && addr ? addr.port : 0;
    await new Promise<void>((resolve) => freePortReserve.close(() => resolve()));

    remote = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "linux-v3",
      paseoServerId: "srv_linux_v3",
      enableRelay: false,
      enableDirect: true,
      directBindHost: "127.0.0.1",
      localControllerPort: 0,
      portScanIntervalMs: 0,
    });
    mac = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "mac-v3",
      paseoServerId: "srv_mac_v3",
      enableRelay: false,
      enableDirect: false,
      localControllerPort: 0,
      portScanIntervalMs: 0,
      disableSshDial: true,
      disableRelayDial: true,
    });
    await remote.start();
    await mac.start();
  });

  afterAll(async () => {
    await mac.stop();
    await remote.stop();
    htmlSrv.server.close();
  });

  it("probes HTTP status code and HTML <title> automatically", async () => {
    const state = await remote.scanListeningPorts();
    const detected = state.detectedPorts.find((p) => p.port === htmlSrv.port);
    expect(detected).toBeDefined();
    expect(detected?.protocol).toBe("http");
    expect(detected?.httpStatus).toBe(200);
    expect(detected?.pageTitle).toBe("My Experiment v3");
  });

  it("binds same local port when free, falls back when busy, updates dynamically, and records telemetry", async () => {
    const bundle = {
      ...remote.getAutoConnectBundle(),
      directEndpoints: [`127.0.0.1:${remote.directPort!}`],
    };
    const [synced] = await mac.syncRemoteBundles([bundle]);

    // 1. Busy port (htmlSrv is on same loopback machine): automatically falls back to free port
    const busyFwd = await mac.openForward({
      hostRefId: synced.id,
      remotePort: htmlSrv.port,
      path: "/",
    });
    expect(busyFwd.forward.actualLocalPort).not.toBe(htmlSrv.port);
    const token = mac.getForwardAccessTokenForTesting(busyFwd.forward.id)!;
    const okRes = await rawHttpGet("127.0.0.1", busyFwd.forward.actualLocalPort!, "/", {
      Host: `127.0.0.1:${busyFwd.forward.actualLocalPort}`,
      "X-Paseo-Portal-Token": token,
    });
    expect(okRes.status).toBe(200);
    expect(okRes.body).toContain("My Experiment v3");

    const telemetryState = mac.getState().forwards.find((f) => f.id === busyFwd.forward.id)!;
    expect(telemetryState.lastHttpStatus).toBe(200);
    expect(telemetryState.lastLatencyMs).not.toBeNull();
    expect(telemetryState.lastLatencyMs!).toBeGreaterThanOrEqual(0);
    expect(telemetryState.bytesIn).toBeGreaterThan(0);

    // 2. Dynamic local port rebind via updateForward
    const rebound = await mac.updateForward({
      id: busyFwd.forward.id,
      preferredLocalPort: freeTargetPort,
      name: "Renamed Experiment",
    });
    expect(rebound.forward.actualLocalPort).toBe(freeTargetPort);
    expect(rebound.forward.name).toBe("Renamed Experiment");

    const oldPortCheck = await rawHttpGet("127.0.0.1", busyFwd.forward.actualLocalPort!, "/", {
      Host: `127.0.0.1:${busyFwd.forward.actualLocalPort}`,
      "X-Paseo-Portal-Token": token,
    }).catch(() => null);
    expect(oldPortCheck).toBeNull();

    await mac.stopForward(busyFwd.forward.id);

    // 3. Same-port default bind when remotePort is free locally
    const samePortFwd = await mac.openForward({
      hostRefId: synced.id,
      remotePort: freeTargetPort,
      path: "/",
    });
    expect(samePortFwd.forward.actualLocalPort).toBe(freeTargetPort);
    await mac.stopForward(samePortFwd.forward.id);
  });

  it("supports port attributes (label, ignore, autoForward)", async () => {
    await remote.setPortAttribute({
      hostKey: remote.hostId,
      port: htmlSrv.port,
      label: "Custom Exp Label",
      defaultPath: "/custom/",
      autoForward: true,
    });
    const scanAfter = await remote.scanListeningPorts();
    const svc = scanAfter.detectedPorts.find((p) => p.port === htmlSrv.port);
    expect(svc?.label).toBe("Custom Exp Label");
    expect(svc?.defaultPath).toBe("/custom/");
    expect(svc?.autoForward).toBe(true);

    // Sync bundle to mac -> autoForward triggers automatically!
    const bundle = {
      ...remote.getAutoConnectBundle(),
      directEndpoints: [`127.0.0.1:${remote.directPort!}`],
    };
    await mac.syncRemoteBundles([bundle]);
    const autoFwd = mac.getState().forwards.find((f) => f.remotePort === htmlSrv.port && f.enabled);
    expect(autoFwd).toBeDefined();
    expect(autoFwd?.status).toBe("active");

    // Ignore rule marks service ignored
    await remote.setPortAttribute({
      hostKey: remote.hostId,
      port: htmlSrv.port,
      ignored: true,
    });
    const ignoredSvc = remote.getState().detectedPorts.find((p) => p.port === htmlSrv.port);
    expect(ignoredSvc?.ignored).toBe(true);

    // Restore
    await remote.setPortAttribute({
      hostKey: remote.hostId,
      port: htmlSrv.port,
      ignored: false,
      autoForward: false,
    });
  });

  it("switches visibility between private (127.0.0.1) and lan (0.0.0.0) with enforced auth", async () => {
    const fwd = mac.getState().forwards.find((f) => f.remotePort === htmlSrv.port)!;
    const lanUpdated = await mac.updateForward({
      id: fwd.id,
      visibility: "lan",
    });
    expect(lanUpdated.forward.visibility).toBe("lan");
    const lanCandidates = discoverDirectEndpoints(lanUpdated.forward.actualLocalPort!).filter(
      (ep) => !ep.startsWith("["),
    );
    if (lanCandidates.length > 0) {
      expect(lanUpdated.forward.lanShareUrl).toBeTruthy();
      const lanHost = lanCandidates[0];
      const port = lanUpdated.forward.actualLocalPort!;

      // Unauthenticated LAN Host request must be rejected with 403!
      // Connect via loopback while spoofing the LAN Host header to avoid container hairpin drops.
      const unauth = await rawHttpGet("127.0.0.1", port, "/", { Host: lanHost });
      expect(unauth.status).toBe(403);

      // Unknown Host header must always be rejected (DNS rebinding guard)
      const evilHost = await rawHttpGet("127.0.0.1", port, "/", { Host: `evil.example:${port}` });
      expect(evilHost.status).toBe(403);

      // Bootstrap token URL returns 302 with HttpOnly session cookie
      const shareUrl = new URL(lanUpdated.forward.lanShareUrl!);
      const boot = await rawHttpGet("127.0.0.1", port, `${shareUrl.pathname}${shareUrl.search}`, {
        Host: lanHost,
      });
      expect(boot.status).toBe(302);
      expect(boot.setCookie).toContain("HttpOnly");
      const cookie = boot.setCookie!.split(";")[0];

      const authed = await rawHttpGet("127.0.0.1", port, "/", {
        Host: lanHost,
        Cookie: cookie,
      });
      expect(authed.status).toBe(200);
      expect(authed.body).toContain("My Experiment v3");
    }

    const backPrivate = await mac.updateForward({
      id: fwd.id,
      visibility: "private",
    });
    expect(backPrivate.forward.visibility).toBe("private");
    expect(backPrivate.forward.lanShareUrl).toBeNull();
    if (lanCandidates.length > 0) {
      const rejectedAfterPrivate = await rawHttpGet("127.0.0.1", backPrivate.forward.actualLocalPort!, "/", {
        Host: `${lanCandidates[0].slice(0, lanCandidates[0].lastIndexOf(":"))}:${backPrivate.forward.actualLocalPort}`,
      });
      expect(rejectedAfterPrivate.status).toBe(403);
    }
  });
});
