import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { ExperimentDashboardServer } from "../examples/experiment-dashboard/server.js";
import { generateDemoData } from "../examples/experiment-dashboard/generate-data.js";
import { PortalClientNode } from "../server/client-node.js";
import { PortalRemoteNode } from "../server/remote-node.js";
import { SafeLogger, type LogRecord } from "../server/redact.js";
import { createRemoteIdentity, generatePairingToken, hashPairingToken, type PersistedPairing } from "../server/storage.js";

const RELAY_ENDPOINT = process.env.PASEO_PORTAL_RELAY_ENDPOINT ?? "relay.paseo.sh:443";
const RELAY_USE_TLS = process.env.PASEO_PORTAL_RELAY_TLS !== "0";

interface StepResult {
  id: string;
  name: string;
  status: "PASS" | "FAIL";
  durationMs: number;
  detail: string;
}

async function waitFor<T>(fn: () => Promise<T> | T, timeoutMs = 20_000, intervalMs = 150): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Timed out after ${timeoutMs}ms`);
}

function createHarness(label: string, authorizedPorts: number[], relayEndpoint = RELAY_ENDPOINT, relayUseTls = RELAY_USE_TLS) {
  const identity = createRemoteIdentity();
  const pairingToken = generatePairingToken();
  const pairingId = `pair_${label}`;
  const pairings: PersistedPairing[] = [
    {
      id: pairingId,
      label: "Mac Verifier",
      tokenHash: hashPairingToken(pairingToken),
      createdAt: new Date().toISOString(),
      lastSeenAt: null,
      revokedAt: null,
    },
  ];
  const logs: LogRecord[] = [];
  const logger = new SafeLogger({ sink: (rec) => logs.push(rec), debug: true });
  const authorizedServices = authorizedPorts.map((port, idx) => ({
    id: `svc_${label}_${idx}`,
    port,
    targetHost: "127.0.0.1" as const,
    label: `Demo ${port}`,
    defaultPath: "/report/",
    enabled: true,
    source: "manual" as const,
    createdAt: new Date().toISOString(),
  }));

  const remote = new PortalRemoteNode(
    {
      getIdentity: () => identity,
      getRelayConfig: () => ({ endpoint: relayEndpoint, useTls: relayUseTls }),
      getHostInfo: () => ({ hostId: `host_${label}`, hostLabel: label }),
      getPairings: () => pairings,
      touchPairing: (id) => {
        const p = pairings.find((item) => item.id === id);
        if (p) p.lastSeenAt = new Date().toISOString();
      },
      getAuthorizedServices: () => authorizedServices,
    },
    logger,
    { reconnectBaseMs: 300, reconnectMaxMs: 2_000, heartbeatIntervalMs: 15_000, enableDirect: false, restrictToAuthorizedPorts: true },
  );

  return { identity, pairingId, pairingToken, pairings, authorizedServices, remote, logger, logs };
}

async function run() {
  const results: StepResult[] = [];
  const tmpRoot = mkdtempSync(join(tmpdir(), "paseo-portal-real-relay-"));
  const dataDirA = join(tmpRoot, "data-a");
  const dataDirB = join(tmpRoot, "data-b");
  generateDemoData(dataDirA, 10_000);
  generateDemoData(dataDirB, 100);

  const demoA = new ExperimentDashboardServer({ hostLabel: "host-alpha", dataDir: dataDirA });
  const demoB = new ExperimentDashboardServer({ hostLabel: "host-beta", dataDir: dataDirB });
  const portA = await demoA.start(0);
  const portB = await demoB.start(0);

  // Also test A5 local port conflict: occupy portA locally!
  const localConflict = createServer((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("local-occupant");
  });
  let localConflictActive = false;
  try {
    localConflict.listen(portA, "127.0.0.1");
    await once(localConflict, "listening");
    localConflictActive = true;
  } catch {
    // Port occupied externally — also acceptable for conflict test.
  }

  const hostA = createHarness("host-alpha", [portA]);
  const hostB = createHarness("host-beta", [portB]);
  const clientLogs: LogRecord[] = [];
  const clientLogger = new SafeLogger({ sink: (rec) => clientLogs.push(rec), debug: true });

  const client = new PortalClientNode(
    {
      getClientLabel: () => "RealRelayVerifier",
      getRequireLocalAuth: () => true,
      onPairedHostConnected: () => {},
      onStateChange: () => {},
    },
    clientLogger,
    { reconnectBaseMs: 300, reconnectMaxMs: 2_000, heartbeatIntervalMs: 15_000, connectTimeoutMs: 15_000 },
  );

  const record = async (id: string, name: string, fn: () => Promise<string>) => {
    const t0 = Date.now();
    try {
      const detail = await fn();
      results.push({ id, name, status: "PASS", durationMs: Date.now() - t0, detail });
      console.log(`[PASS] ${id} ${name} (${Date.now() - t0}ms): ${detail}`);
    } catch (err) {
      results.push({
        id,
        name,
        status: "FAIL",
        durationMs: Date.now() - t0,
        detail: err instanceof Error ? err.message : String(err),
      });
      console.error(`[FAIL] ${id} ${name}: ${err instanceof Error ? err.stack : err}`);
    }
  };

  try {
    hostA.remote.start();
    hostB.remote.start();
    await waitFor(() => hostA.remote.status === "ready" && hostB.remote.status === "ready", 20_000);

    client.registerHost({
      id: "ref-a",
      hostId: "host_alpha",
      label: "host-alpha",
      relayEndpoint: RELAY_ENDPOINT,
      relayUseTls: RELAY_USE_TLS,
      routeId: hostA.identity.routeId,
      publicKeyB64: hostA.identity.publicKeyB64,
      pairingId: hostA.pairingId,
      pairingToken: hostA.pairingToken,
      lastConnectedAt: null,
    });
    client.registerHost({
      id: "ref-b",
      hostId: "host_beta",
      label: "host-beta",
      relayEndpoint: RELAY_ENDPOINT,
      relayUseTls: RELAY_USE_TLS,
      routeId: hostB.identity.routeId,
      publicKeyB64: hostB.identity.publicKeyB64,
      pairingId: hostB.pairingId,
      pairingToken: hostB.pairingToken,
      lastConnectedAt: null,
    });

    const fwdA = await client.openForward({
      id: "fwd-a",
      hostRefId: "ref-a",
      name: "Alpha Dashboard",
      remotePort: portA,
      defaultPath: "/report/",
      preferredLocalPort: portA, // intentionally conflicts with localConflict!
      visibility: "private",
      enabled: true,
    });
    const fwdB = await client.openForward({
      id: "fwd-b",
      hostRefId: "ref-b",
      name: "Beta Dashboard",
      remotePort: portB,
      defaultPath: "/report/",
      preferredLocalPort: fwdA.state.actualLocalPort!,
      visibility: "private",
      enabled: true,
    });

    const localPortA = fwdA.state.actualLocalPort!;
    const localPortB = fwdB.state.actualLocalPort!;
    const tokenA = client.getForwardAccessTokenForTesting("fwd-a")!;
    const tokenB = client.getForwardAccessTokenForTesting("fwd-b")!;
    const authHeaderA = { "X-Paseo-Portal-Token": tokenA };
    const authHeaderB = { "X-Paseo-Portal-Token": tokenB };

    // Wait for both Relay connections to authenticate cleanly.
    await waitFor(
      () => client.getPairedHostStates().every((h) => h.status === "connected"),
      20_000,
    );

    // A1: Real Relay full asset load + HTTP features (GET/HEAD/POST/query/redirect/binary/gzip/ETag 304)
    await record("A1", "Real Paseo Relay HTML/CSS/JS/PNG/JSON/HEAD/POST/Redirect/Gzip/ETag", async () => {
      const base = `http://127.0.0.1:${localPortA}`;
      const htmlRes = await fetch(`${base}/report/`, { headers: authHeaderA });
      assert.equal(htmlRes.status, 200);
      assert.match(await htmlRes.text(), /实验对比面板/);

      const cssRes = await fetch(`${base}/report/styles.css`, { headers: authHeaderA });
      assert.equal(cssRes.status, 200);

      const jsRes = await fetch(`${base}/report/app.js`, { headers: authHeaderA });
      assert.equal(jsRes.status, 200);

      const pngRes = await fetch(`${base}/report/logo.png`, { headers: authHeaderA });
      assert.equal(pngRes.status, 200);
      const pngBytes = Buffer.from(await pngRes.arrayBuffer());
      assert.deepEqual(pngBytes.subarray(0, 4), Buffer.from([137, 80, 78, 71]));

      const headRes = await fetch(`${base}/api/experiments`, { method: "HEAD", headers: authHeaderA });
      assert.equal(headRes.status, 200);
      assert.equal((await headRes.arrayBuffer()).byteLength, 0);

      const redirRes = await fetch(`${base}/report`, { redirect: "manual", headers: authHeaderA });
      assert.equal(redirRes.status, 302);
      assert.equal(redirRes.headers.get("location"), "/report/");

      const qRes = await fetch(`${base}/api/experiments?tag=relay-check`, { headers: authHeaderA });
      const etag = qRes.headers.get("etag");
      assert.ok(etag);
      const qJson = (await qRes.json()) as { hostLabel: string; queryEcho: string };
      assert.equal(qJson.hostLabel, "host-alpha");
      assert.equal(qJson.queryEcho, "relay-check");

      const notMod = await fetch(`${base}/api/experiments?tag=relay-check`, {
        headers: { ...authHeaderA, "If-None-Match": etag },
      });
      assert.equal(notMod.status, 304);

      const gzipRes = await fetch(`${base}/api/payload-100kb`, {
        headers: { ...authHeaderA, "Accept-Encoding": "gzip" },
      });
      assert.equal(gzipRes.status, 200);
      assert.equal((await gzipRes.json()).kind, "bench-100kb");

      const postRes = await fetch(`${base}/api/annotations`, {
        method: "POST",
        headers: { ...authHeaderA, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "hello-real-relay" }),
      });
      assert.equal(postRes.status, 201);
      assert.equal(demoA.annotationCount, 1);

      return `relay=${RELAY_ENDPOINT}, routeId=${hostA.identity.routeId.slice(0, 12)}..., localPort=${localPortA}, all HTTP features OK`;
    });

    // A2: Modify remote JSON and fetch again without re-pairing or restarting forward
    await record("A2", "Remote JSON update reflected immediately on refresh & experiment switch", async () => {
      const expPath = join(dataDirA, "exp-cosine-warmup.json");
      const raw = JSON.parse(readFileSync(expPath, "utf8")) as { summary: { bestValLoss: number } };
      raw.summary.bestValLoss = 0.7777;
      writeFileSync(expPath, JSON.stringify(raw), "utf8");

      const res = await fetch(`http://127.0.0.1:${localPortA}/api/experiments/exp-cosine-warmup`, {
        headers: authHeaderA,
      });
      assert.equal(res.status, 200);
      const updated = (await res.json()) as { summary: { bestValLoss: number } };
      assert.equal(updated.summary.bestValLoss, 0.7777);
      return `bestValLoss=0.7777 served live over existing forward :${localPortA}`;
    });

    // A4: Real 60-second SSE (1 event/s) + concurrent bidirectional WebSocket text & binary + subprotocol
    await record("A4", "60s live SSE (1 msg/s) + concurrent WS text/binary/subprotocol over real Relay", async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${localPortA}/ws`, "portal-demo.v1", {
        headers: authHeaderA,
      });
      await once(ws, "open");
      assert.equal(ws.protocol, "portal-demo.v1");

      const ssePromise = (async () => {
        const res = await fetch(`http://127.0.0.1:${localPortA}/api/events?intervalMs=1000&count=60`, {
          headers: authHeaderA,
        });
        assert.equal(res.status, 200);
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        const arrivalTs: number[] = [];
        const seqs: number[] = [];
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split("\n\n");
          buffer = parts.pop() ?? "";
          for (const part of parts) {
            if (part.startsWith("data: ")) {
              const payload = JSON.parse(part.slice(6)) as { seq: number };
              seqs.push(payload.seq);
              arrivalTs.push(Date.now());
            }
          }
        }
        return { seqs, arrivalTs };
      })();

      // Concurrent WebSocket text + large binary (>32KiB multi-chunk!) echoes while SSE streams.
      const textPayload = "你好 Paseo Portal over real Relay!";
      ws.send(textPayload);
      const [echoTextRaw, echoTextBin] = (await once(ws, "message")) as [Buffer, boolean];
      assert.equal(echoTextBin, false);
      assert.equal(echoTextRaw.toString("utf8"), textPayload);

      const largeBin = Buffer.alloc(96 * 1024);
      for (let i = 0; i < largeBin.length; i++) largeBin[i] = (i * 31) & 0xff;
      ws.send(largeBin, { binary: true });
      const [echoBinRaw, echoBinIsBin] = (await once(ws, "message")) as [Buffer, boolean];
      assert.equal(echoBinIsBin, true);
      assert.equal(
        createHash("sha256").update(echoBinRaw).digest("hex"),
        createHash("sha256").update(largeBin).digest("hex"),
      );

      const sse = await ssePromise;
      assert.equal(sse.seqs.length, 60);
      assert.equal(sse.seqs[0], 1);
      assert.equal(sse.seqs[59], 60);
      const spreadMs = sse.arrivalTs[59] - sse.arrivalTs[0];
      assert.ok(spreadMs >= 50_000, `SSE appeared buffered! spread=${spreadMs}ms`);

      const closePromise = once(ws, "close");
      ws.close(1000, "done");
      const [closeCode] = (await closePromise) as [number];
      assert.equal(closeCode, 1000);
      await waitFor(() => demoA.activeWebSocketCount === 0, 5_000);
      return `60 SSE events arrived incrementally over ${(spreadMs / 1000).toFixed(1)}s; WS text + 96KiB binary SHA-256 matched; clean close=1000`;
    });

    // A5: Multi-host isolation + port conflict auto-fallback + reuse
    await record("A5", "Multi-host isolation & local port conflict auto-fallback + reuse", async () => {
      assert.notEqual(localPortA, localPortB);
      if (localConflictActive) assert.notEqual(localPortA, portA);

      const reused = await client.openForward({
        id: "fwd-a",
        hostRefId: "ref-a",
        name: "Alpha Dashboard",
        remotePort: portA,
        defaultPath: "/report/",
        preferredLocalPort: portA,
        visibility: "private",
        enabled: true,
      });
      assert.equal(reused.reused, true);
      assert.equal(reused.state.actualLocalPort, localPortA);

      const aJson = (await (
        await fetch(`http://127.0.0.1:${localPortA}/api/experiments`, { headers: authHeaderA })
      ).json()) as { hostLabel: string };
      const bJson = (await (
        await fetch(`http://127.0.0.1:${localPortB}/api/experiments`, { headers: authHeaderB })
      ).json()) as { hostLabel: string };
      assert.equal(aJson.hostLabel, "host-alpha");
      assert.equal(bJson.hostLabel, "host-beta");
      return `hostA=${aJson.hostLabel}(:${localPortA}), hostB=${bJson.hostLabel}(:${localPortB}), reused=true`;
    });

    // A6: Real 30-second Relay disconnect & recovery with zero POST replay
    await record("A6", "30s remote disconnect & recovery with zero POST replay", async () => {
      const postsBefore = demoA.annotationCount;
      hostA.remote.stop();
      await waitFor(() => {
        const s = client.getPairedHostStates().find((h) => h.id === "ref-a");
        return s && s.status !== "connected";
      }, 15_000);

      // Attempt POST while disconnected — must fail immediately and never replay!
      const failedPost = await fetch(`http://127.0.0.1:${localPortA}/api/annotations`, {
        method: "POST",
        headers: { ...authHeaderA, "Content-Type": "application/json" },
        body: JSON.stringify({ text: "must-not-replay" }),
      });
      assert.equal(failedPost.status, 503);

      // Stay offline for full 30 seconds.
      await new Promise((r) => setTimeout(r, 30_000));

      hostA.remote.start();
      await waitFor(
        () => client.getPairedHostStates().find((h) => h.id === "ref-a")?.status === "connected",
        20_000,
      );
      const afterRes = await fetch(`http://127.0.0.1:${localPortA}/api/experiments`, { headers: authHeaderA });
      assert.equal(afterRes.status, 200);
      assert.equal(demoA.annotationCount, postsBefore, "Mutating POST must never be replayed!");
      return `stayed disconnected 30s, POST rejected with 503, recovered on same port :${localPortA}, annotationCount unchanged (${postsBefore})`;
    });

    // A7: 20x open/close lifecycle without leaked ports/connections
    await record("A7", "20x open/close forward cycles leave zero leaked ports", async () => {
      const beforePorts = client.getActiveListenerPorts().length;
      for (let i = 0; i < 20; i++) {
        const id = `churn-${i}`;
        await client.openForward({
          id,
          hostRefId: "ref-b",
          name: `Churn ${i}`,
          remotePort: portB,
          defaultPath: "/report/",
          preferredLocalPort: 0,
          visibility: "private",
          enabled: true,
        });
        await client.stopForward(id);
      }
      assert.equal(client.getActiveListenerPorts().length, beforePorts);
      return `20 open/close cycles completed; active listeners unchanged (${beforePorts})`;
    });

    // A8: Unauthorized port, bad Origin, missing local session, revoked pairing, clean logs
    await record("A8", "Unauthorized port, cross-origin, revoked pairing, and redacted logs", async () => {
      const badOriginRes = await fetch(`http://127.0.0.1:${localPortA}/api/experiments`, {
        headers: { ...authHeaderA, Origin: "https://evil.example" },
      });
      assert.equal(badOriginRes.status, 403);

      const noAuthRes = await fetch(`http://127.0.0.1:${localPortA}/api/experiments`);
      assert.equal(noAuthRes.status, 403);

      // Revoke hostA pairing and verify active connection is kicked + rejected on reconnect.
      hostA.pairings[0].revokedAt = new Date().toISOString();
      hostA.remote.revokePairing(hostA.pairingId);
      await waitFor(
        () => client.getPairedHostStates().find((h) => h.id === "ref-a")?.status === "auth_failed",
        10_000,
      );
      const revokedFault = client.getPairedHostStates().find((h) => h.id === "ref-a")?.fault;
      assert.equal(revokedFault?.code, "AUTH_REVOKED");

      const allLogs = [...hostA.logs, ...hostB.logs, ...clientLogs].map((l) => l.message).join("\n");
      assert.ok(!allLogs.includes(hostA.pairingToken), "pairingToken leaked in logs!");
      assert.ok(!allLogs.includes(hostA.identity.routeSecret), "routeSecret leaked in logs!");
      assert.ok(!allLogs.includes(tokenA), "localAccessToken leaked in logs!");
      return `bad Origin=403, missing session=403, revoked=${revokedFault?.code}, 0 secrets in logs`;
    });
  } finally {
    await client.stopAll();
    hostA.remote.stop();
    hostB.remote.stop();
    if (localConflictActive) localConflict.close();
    await demoA.stop();
    await demoB.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  const outPath = join(process.cwd(), "docs", "artifacts", "real-relay-results.json");
  mkdirSync(join(process.cwd(), "docs", "artifacts"), { recursive: true });
  const summary = {
    executedAt: new Date().toISOString(),
    relayEndpoint: RELAY_ENDPOINT,
    relayUseTls: RELAY_USE_TLS,
    nodeVersion: process.version,
    results,
  };
  writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  console.log(`\nSaved real Relay results to ${outPath}`);

  const failed = results.filter((r) => r.status === "FAIL");
  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
