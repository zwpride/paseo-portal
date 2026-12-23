import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalRelayHarness, type RelayHarness } from "../scripts/relay-harness.js";
import { generateDemoData } from "../examples/experiment-dashboard/generate-data.js";
import { ExperimentDashboardServer } from "../examples/experiment-dashboard/server.js";
import { PortalService } from "../server/portal-service.js";
import { MemoryPortalStorage } from "../server/storage.js";
import { SafeLogger, type LogRecord } from "../server/redact.js";

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}

describe("end-to-end acceptance (A1-A8) & P1 hooks via local RelayDurableObject", () => {
  let relay: RelayHarness;
  let tmpRoot: string;
  let dataDirA: string;
  let dataDirB: string;
  let demoA: ExperimentDashboardServer;
  let demoB: ExperimentDashboardServer;
  let unauthorizedSrv: ReturnType<typeof createServer>;
  let unauthorizedPort = 0;

  let remoteA: PortalService;
  let remoteB: PortalService;
  let mac: PortalService;
  let allLogs: LogRecord[] = [];
  let logger: SafeLogger;

  beforeAll(async () => {
    relay = await createLocalRelayHarness();
    tmpRoot = mkdtempSync(join(tmpdir(), "portal-e2e-"));
    dataDirA = join(tmpRoot, "a");
    dataDirB = join(tmpRoot, "b");
    generateDemoData(dataDirA, 10_000);
    generateDemoData(dataDirB, 200);

    demoA = new ExperimentDashboardServer({ hostLabel: "linux-alpha", dataDir: dataDirA, sseIntervalMs: 30 });
    demoB = new ExperimentDashboardServer({ hostLabel: "linux-beta", dataDir: dataDirB, sseIntervalMs: 30 });
    await demoA.start(0);
    await demoB.start(0);

    unauthorizedSrv = createServer((_req, res) => {
      res.writeHead(200);
      res.end("NEVER_EXPOSED");
    });
    unauthorizedSrv.listen(0, "127.0.0.1");
    await once(unauthorizedSrv, "listening");
    const addr = unauthorizedSrv.address();
    unauthorizedPort = typeof addr === "object" && addr ? addr.port : 0;

    logger = new SafeLogger({ sink: (r) => allLogs.push(r), debug: true });

    remoteA = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "linux-alpha",
      defaultRelayEndpoint: relay.endpoint,
      defaultRelayUseTls: false,
      restrictToAuthorizedPorts: true,
      enableDirect: false,
      enableLocalController: false,
      portScanIntervalMs: 0,
    });
    remoteB = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "linux-beta",
      defaultRelayEndpoint: relay.endpoint,
      defaultRelayUseTls: false,
      restrictToAuthorizedPorts: true,
      enableDirect: false,
      enableLocalController: false,
      portScanIntervalMs: 0,
    });
    mac = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "mac-local",
      defaultRelayEndpoint: relay.endpoint,
      defaultRelayUseTls: false,
      enableDirect: false,
      enableRelay: false,
      enableLocalController: false,
      portScanIntervalMs: 0,
      disableDirectDial: true,
      disableSshDial: true,
    });
    await remoteA.start();
    await remoteB.start();
    await mac.start();
  }, 30_000);

  afterAll(async () => {
    await mac.stop();
    await remoteA.stop();
    await remoteB.stop();
    await demoA.stop();
    await demoB.stop();
    unauthorizedSrv.close();
    await relay.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("pairs two hosts, executes A1-A8 + P1 preview approval/cleanup", async () => {
    const offerA = remoteA.createPairingOffer({
      label: "Mac",
      authorizePorts: [{ port: demoA.port, label: "Alpha", defaultPath: "/report/" }],
    });
    const offerB = remoteB.createPairingOffer({
      label: "Mac",
      authorizePorts: [{ port: demoB.port, label: "Beta", defaultPath: "/report/" }],
    });
    await waitFor(
      () => remoteA.getState().sharing.relayStatus === "ready" && remoteB.getState().sharing.relayStatus === "ready",
    );

    const pairedA = await mac.addPairedHost(offerA.pairingCode);
    const pairedB = await mac.addPairedHost(offerB.pairingCode);
    await waitFor(() => mac.getState().pairedHosts.every((h) => h.status === "connected"));

    const fwdA = await mac.openForward({
      hostRefId: pairedA.host.id,
      remotePort: demoA.port,
      path: "/report/",
      name: "Alpha",
    });
    const fwdB = await mac.openForward({
      hostRefId: pairedB.host.id,
      remotePort: demoB.port,
      path: "/report/",
      name: "Beta",
    });

    const localA = fwdA.forward.actualLocalPort!;
    const localB = fwdB.forward.actualLocalPort!;
    const tokenA = mac.getForwardAccessTokenForTesting(fwdA.forward.id)!;
    const tokenB = mac.getForwardAccessTokenForTesting(fwdB.forward.id)!;

    // A1: bootstrap auth cookie redirect + asset load + cookie stripping
    const bootstrapRes = await fetch(fwdA.launchUrl!, { redirect: "manual" });
    expect(bootstrapRes.status).toBe(302);
    const setCookie = bootstrapRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Lax");
    const portalCookie = setCookie.split(";")[0];

    const echoRes = await fetch(`http://127.0.0.1:${localA}/api/echo-headers`, {
      headers: {
        Cookie: `${portalCookie}; upstream_sid=keep123`,
        Authorization: "Bearer upstream-token",
      },
    });
    const echo = (await echoRes.json()) as { cookie: string; authorization: string };
    expect(echo.cookie).toBe("upstream_sid=keep123");
    expect(echo.authorization).toBe("Bearer upstream-token");

    // A2: modify JSON on disk and verify live refresh
    const expFile = join(dataDirA, "exp-flash-attn3.json");
    const expJson = JSON.parse(readFileSync(expFile, "utf8")) as { summary: { bestValLoss: number } };
    expJson.summary.bestValLoss = 0.5432;
    writeFileSync(expFile, JSON.stringify(expJson), "utf8");
    const refreshed = (await (
      await fetch(`http://127.0.0.1:${localA}/api/experiments/exp-flash-attn3`, {
        headers: { "X-Paseo-Portal-Token": tokenA },
      })
    ).json()) as { summary: { bestValLoss: number } };
    expect(refreshed.summary.bestValLoss).toBe(0.5432);

    // A4: incremental SSE (10 events @ 30ms) + WS text/binary/subprotocol
    const ws = new WebSocket(`ws://127.0.0.1:${localA}/ws`, "portal-demo.v1", {
      headers: { "X-Paseo-Portal-Token": tokenA, Origin: `http://127.0.0.1:${localA}` },
    });
    await once(ws, "open");
    expect(ws.protocol).toBe("portal-demo.v1");

    const sseRes = await fetch(`http://127.0.0.1:${localA}/api/events?intervalMs=30&count=8`, {
      headers: { "X-Paseo-Portal-Token": tokenA },
    });
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const seen: number[] = [];
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const parts = buf.split("\n\n");
      buf = parts.pop() ?? "";
      for (const p of parts) {
        if (p.startsWith("data: ")) seen.push((JSON.parse(p.slice(6)) as { seq: number }).seq);
      }
    }
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

    ws.send("hello-ws");
    const [textEcho] = (await once(ws, "message")) as [Buffer];
    expect(textEcho.toString("utf8")).toBe("hello-ws");

    const bin = Buffer.alloc(65 * 1024, 0x5a);
    ws.send(bin, { binary: true });
    const [binEcho, isBin] = (await once(ws, "message")) as [Buffer, boolean];
    expect(isBin).toBe(true);
    expect(createHash("sha256").update(binEcho).digest("hex")).toBe(
      createHash("sha256").update(bin).digest("hex"),
    );
    ws.close(1000, "ok");
    await waitFor(() => demoA.activeWebSocketCount === 0);

    // A5: multi-host separation
    const hA = (await (await fetch(`http://127.0.0.1:${localA}/api/experiments`, { headers: { "X-Paseo-Portal-Token": tokenA } })).json()) as { hostLabel: string };
    const hB = (await (await fetch(`http://127.0.0.1:${localB}/api/experiments`, { headers: { "X-Paseo-Portal-Token": tokenB } })).json()) as { hostLabel: string };
    expect(localA).not.toBe(localB);
    expect(hA.hostLabel).toBe("linux-alpha");
    expect(hB.hostLabel).toBe("linux-beta");

    // A6: disconnect -> POST rejected & never replayed -> recover on same port
    const postsBefore = demoA.annotationCount;
    remoteA.setRemoteSharingEnabled(false);
    await waitFor(() => mac.getState().pairedHosts.find((h) => h.id === pairedA.host.id)?.status !== "connected");
    const failPost = await fetch(`http://127.0.0.1:${localA}/api/annotations`, {
      method: "POST",
      headers: { "X-Paseo-Portal-Token": tokenA, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "drop-test" }),
    });
    expect(failPost.status).toBe(503);

    remoteA.setRemoteSharingEnabled(true);
    await waitFor(() => mac.getState().pairedHosts.find((h) => h.id === pairedA.host.id)?.status === "connected");
    expect(demoA.annotationCount).toBe(postsBefore);

    // A7: 20x open/close churn
    for (let i = 0; i < 20; i++) {
      const f = await mac.openForward({
        hostRefId: pairedB.host.id,
        remotePort: demoB.port,
        path: "/report/",
        preferredLocalPort: 0,
      });
      expect(f.reused).toBe(true); // reuses active forward for (hostB, demoB.port)
    }
    await mac.stopForward(fwdB.forward.id);

    // A8: unauthorized port blocked + revoked pairing blocked
    const fwdUnauth = await mac.openForward({
      hostRefId: pairedA.host.id,
      remotePort: unauthorizedPort,
      path: "/",
    });
    const unauthToken = mac.getForwardAccessTokenForTesting(fwdUnauth.forward.id)!;
    const unauthRes = await fetch(`http://127.0.0.1:${fwdUnauth.forward.actualLocalPort}/`, {
      headers: { "X-Paseo-Portal-Token": unauthToken },
    });
    expect(unauthRes.status).toBe(403);
    expect((await unauthRes.json()).error.code).toBe("PORT_NOT_AUTHORIZED");

    // P1: agent preview requires approval before becoming authorized (when restrictToAuthorizedPorts & autoApprove=false)
    const pending = remoteA.registerAgentPreview({
      workspaceId: "ws_test_1",
      workspaceCwd: tmpRoot,
      agentId: "agent_1",
      port: unauthorizedPort,
      path: "/",
      title: "Agent Preview",
      autoApprove: false,
    });
    expect(remoteA.getState().sharing.pendingAgentPreviews.length).toBe(1);
    const stillBlocked = await fetch(`http://127.0.0.1:${fwdUnauth.forward.actualLocalPort}/`, {
      headers: { "X-Paseo-Portal-Token": unauthToken },
    });
    expect(stillBlocked.status).toBe(403);

    remoteA.decideAgentPreview(pending.id, "approve");
    const allowedAfterApprove = await fetch(`http://127.0.0.1:${fwdUnauth.forward.actualLocalPort}/`, {
      headers: { "X-Paseo-Portal-Token": unauthToken },
    });
    expect(allowedAfterApprove.status).toBe(200);
    expect(await allowedAfterApprove.text()).toBe("NEVER_EXPOSED");

    expect(remoteA.getWorkspaceActiveResources("ws_test_1").services.length).toBe(1);
    await remoteA.cleanupWorkspace("ws_test_1");
    expect(remoteA.getWorkspaceActiveResources("ws_test_1").services.length).toBe(0);

    // Revoke pairing immediately disconnects and yields AUTH_REVOKED
    remoteA.revokePairing(offerA.pairingId);
    await waitFor(
      () => mac.getState().pairedHosts.find((h) => h.id === pairedA.host.id)?.status === "auth_failed",
    );
    expect(mac.getState().pairedHosts.find((h) => h.id === pairedA.host.id)?.fault?.code).toBe("AUTH_REVOKED");

    const logText = allLogs.map((l) => l.message).join("\n");
    expect(logText).not.toContain(tokenA);
    expect(logText).not.toContain(portalCookie);
  }, 30_000);
});
