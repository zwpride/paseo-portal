import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { generateDemoData } from "../examples/experiment-dashboard/generate-data.js";
import { ExperimentDashboardServer } from "../examples/experiment-dashboard/server.js";
import { PortalService } from "../server/portal-service.js";
import { MemoryPortalStorage } from "../server/storage.js";
import { SafeLogger } from "../server/redact.js";

const execFileAsync = promisify(execFile);
const RELAY_ENDPOINT = process.env.PASEO_PORTAL_RELAY_ENDPOINT ?? "relay.paseo.sh:443";
const RELAY_USE_TLS = process.env.PASEO_PORTAL_RELAY_TLS !== "0";

function parseMinutes(): number {
  const idx = process.argv.indexOf("--minutes");
  if (idx >= 0 && process.argv[idx + 1]) {
    const val = Number(process.argv[idx + 1]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return 2;
}

async function waitFor(fn: () => boolean, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Relay connection");
}

async function main() {
  const minutes = parseMinutes();
  const durationMs = minutes * 60_000;
  const sampleIntervalMs = 10_000;

  const tmpRoot = mkdtempSync(join(tmpdir(), "paseo-portal-soak-"));
  const dataDir = join(tmpRoot, "data");
  generateDemoData(dataDir, 1000);
  const demo = new ExperimentDashboardServer({ hostLabel: "soak-linux", dataDir });
  const demoPort = await demo.start(0);

  const logger = new SafeLogger({ sink: () => {} });
  const remote = new PortalService({
    storage: new MemoryPortalStorage(),
    logger,
    hostLabel: "soak-linux",
    defaultRelayEndpoint: RELAY_ENDPOINT,
    defaultRelayUseTls: RELAY_USE_TLS,
  });
  const client = new PortalService({
    storage: new MemoryPortalStorage(),
    logger,
    hostLabel: "soak-client",
    defaultRelayEndpoint: RELAY_ENDPOINT,
    defaultRelayUseTls: RELAY_USE_TLS,
  });

  const samples: Array<{
    elapsedSec: number;
    rssMb: number;
    heapUsedMb: number;
    relayStatus: string;
    requestMs: number;
    ok: boolean;
    daemonStatusMs: number | null;
  }> = [];
  let disconnects = 0;
  let lastConnected = true;

  try {
    await remote.start();
    await client.start();
    const offer = remote.createPairingOffer({
      label: "Soak Client",
      authorizePorts: [{ port: demoPort, label: "Soak", defaultPath: "/report/" }],
    });
    await waitFor(() => remote.getState().sharing.relayStatus === "ready");
    const paired = await client.addPairedHost(offer.pairingCode);
    await waitFor(() => client.getState().pairedHosts[0]?.status === "connected");
    const fwd = await client.openForward({
      hostRefId: paired.host.id,
      remotePort: demoPort,
      path: "/report/",
    });
    const token = client.getForwardAccessTokenForTesting(fwd.forward.id)!;
    const base = `http://127.0.0.1:${fwd.forward.actualLocalPort}`;

    const startedAt = Date.now();
    console.log(`Starting ${minutes}-minute real Relay soak test against ${RELAY_ENDPOINT}...`);

    while (Date.now() - startedAt < durationMs) {
      const hostStatus = client.getState().pairedHosts[0]?.status ?? "unknown";
      const connected = hostStatus === "connected";
      if (lastConnected && !connected) disconnects += 1;
      lastConnected = connected;

      const t0 = Date.now();
      let ok = false;
      try {
        const res = await fetch(`${base}/api/experiments`, {
          headers: { "X-Paseo-Portal-Token": token },
        });
        ok = res.status === 200;
        await res.arrayBuffer();
      } catch {
        ok = false;
      }
      const requestMs = Date.now() - t0;

      let daemonStatusMs: number | null = null;
      try {
        const d0 = Date.now();
        await execFileAsync("paseo", ["daemon", "status"], { timeout: 5_000 });
        daemonStatusMs = Date.now() - d0;
      } catch {
        daemonStatusMs = null;
      }

      const mem = process.memoryUsage();
      samples.push({
        elapsedSec: Math.round((Date.now() - startedAt) / 1000),
        rssMb: Number((mem.rss / (1024 * 1024)).toFixed(2)),
        heapUsedMb: Number((mem.heapUsed / (1024 * 1024)).toFixed(2)),
        relayStatus: hostStatus,
        requestMs,
        ok,
        daemonStatusMs,
      });

      const remaining = durationMs - (Date.now() - startedAt);
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(sampleIntervalMs, remaining)));
    }

    const report = {
      executedAt: new Date().toISOString(),
      relayEndpoint: RELAY_ENDPOINT,
      requestedMinutes: minutes,
      totalSamples: samples.length,
      succeededSamples: samples.filter((s) => s.ok).length,
      disconnectCount: disconnects,
      rssStartMb: samples[0]?.rssMb ?? 0,
      rssEndMb: samples[samples.length - 1]?.rssMb ?? 0,
      heapStartMb: samples[0]?.heapUsedMb ?? 0,
      heapEndMb: samples[samples.length - 1]?.heapUsedMb ?? 0,
      samples,
    };

    mkdirSync(join(process.cwd(), "docs", "artifacts"), { recursive: true });
    const outPath = join(process.cwd(), "docs", "artifacts", "soak-results.json");
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(
      `Soak finished (${minutes}m): ${report.succeededSamples}/${report.totalSamples} OK, disconnects=${disconnects}, rss=${report.rssStartMb}->${report.rssEndMb}MB, heap=${report.heapStartMb}->${report.heapEndMb}MB`,
    );
  } finally {
    await client.stop();
    await remote.stop();
    await demo.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
