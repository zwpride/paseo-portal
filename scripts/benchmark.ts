import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { WebSocket } from "ws";
import { generateDemoData, type ExperimentDataset } from "../examples/experiment-dashboard/generate-data.js";
import { ExperimentDashboardServer } from "../examples/experiment-dashboard/server.js";
import { PortalService } from "../server/portal-service.js";
import { MemoryPortalStorage } from "../server/storage.js";
import { SafeLogger } from "../server/redact.js";
import { createLocalRelayHarness } from "./relay-harness.js";

const RELAY_ENDPOINT = process.env.PASEO_PORTAL_RELAY_ENDPOINT ?? "relay.paseo.sh:443";
const RELAY_USE_TLS = process.env.PASEO_PORTAL_RELAY_TLS !== "0";

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarize(values: number[]) {
  return {
    n: values.length,
    min: Number(Math.min(...values).toFixed(2)),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

async function waitFor(fn: () => boolean, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Relay connection");
}

interface BenchCounts {
  mb1: number;
  mb1Gzip: number;
  kb100: number;
  kb100Gzip: number;
  mb10: number;
  wsText: number;
  wsBin: number;
}

async function runHttpBench(
  baseUrl: string,
  headers: Record<string, string>,
  label: string,
  counts: BenchCounts,
) {
  const load1mb: number[] = [];
  for (let i = 0; i < counts.mb1; i++) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/bundle-1mb.js`, { headers: { ...headers, "Accept-Encoding": "identity" } });
    const buf = await res.arrayBuffer();
    if (res.status !== 200 || buf.byteLength < 1024 * 1024) {
      throw new Error(`${label} 1MB fetch failed: status=${res.status}, bytes=${buf.byteLength}`);
    }
    const ms = performance.now() - t0;
    load1mb.push(ms);
    console.log(`[${label}] 1MB identity #${i + 1}/${counts.mb1}: ${ms.toFixed(1)}ms`);
  }

  const load1mbGzip: number[] = [];
  for (let i = 0; i < counts.mb1Gzip; i++) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/bundle-1mb.js`, { headers: { ...headers, "Accept-Encoding": "gzip" } });
    const text = await res.text();
    if (res.status !== 200 || text.length < 1024 * 1024) {
      throw new Error(`${label} 1MB gzip failed`);
    }
    const ms = performance.now() - t0;
    load1mbGzip.push(ms);
    console.log(`[${label}] 1MB gzip #${i + 1}/${counts.mb1Gzip}: ${ms.toFixed(1)}ms`);
  }

  const json100k: number[] = [];
  for (let i = 0; i < counts.kb100; i++) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/payload-100kb`, { headers: { ...headers, "Accept-Encoding": "identity" } });
    const text = await res.text();
    if (res.status !== 200 || text.length < 100_000) {
      throw new Error(`${label} 100KB fetch failed: status=${res.status}, len=${text.length}`);
    }
    json100k.push(performance.now() - t0);
  }
  console.log(`[${label}] 100KB identity x${counts.kb100}: p50=${percentile(json100k, 50)}ms p95=${percentile(json100k, 95)}ms`);

  const json100kGzip: number[] = [];
  for (let i = 0; i < counts.kb100Gzip; i++) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/payload-100kb`, { headers: { ...headers, "Accept-Encoding": "gzip" } });
    const text = await res.text();
    if (res.status !== 200 || text.length < 100_000) {
      throw new Error(`${label} 100KB gzip failed`);
    }
    json100kGzip.push(performance.now() - t0);
  }
  console.log(`[${label}] 100KB gzip x${counts.kb100Gzip}: p50=${percentile(json100kGzip, 50)}ms p95=${percentile(json100kGzip, 95)}ms`);

  const wsProto = baseUrl.replace(/^http/, "ws");
  const ws = new WebSocket(`${wsProto}/ws`, "portal-demo.v1", {
    headers: { ...headers, Origin: baseUrl },
  });
  await once(ws, "open");
  const wsTextRtt: number[] = [];
  for (let i = 0; i < counts.wsText; i++) {
    const msg = JSON.stringify({ seq: i, ts: Date.now() });
    const t0 = performance.now();
    ws.send(msg);
    await once(ws, "message");
    wsTextRtt.push(performance.now() - t0);
  }
  console.log(`[${label}] WS text RTT x${counts.wsText}: p50=${percentile(wsTextRtt, 50)}ms p95=${percentile(wsTextRtt, 95)}ms`);

  const wsBinRtt: number[] = [];
  const payload4k = Buffer.alloc(4096, 0x42);
  for (let i = 0; i < counts.wsBin; i++) {
    const t0 = performance.now();
    ws.send(payload4k, { binary: true });
    await once(ws, "message");
    wsBinRtt.push(performance.now() - t0);
  }
  console.log(`[${label}] WS 4KB binary RTT x${counts.wsBin}: p50=${percentile(wsBinRtt, 50)}ms p95=${percentile(wsBinRtt, 95)}ms`);
  const closeDone = once(ws, "close");
  ws.close(1000, "bench done");
  await closeDone;

  const dl10mbSec: number[] = [];
  const dl10mbMbps: number[] = [];
  let shaVerified = false;
  for (let i = 0; i < counts.mb10; i++) {
    const t0 = performance.now();
    const res = await fetch(`${baseUrl}/api/artifact-10mb.bin`, { headers });
    const expectedSha = res.headers.get("x-artifact-sha256");
    const buf = Buffer.from(await res.arrayBuffer());
    const sec = (performance.now() - t0) / 1000;
    const sha = createHash("sha256").update(buf).digest("hex");
    if (sha !== expectedSha) {
      throw new Error(`${label} 10MB SHA-256 mismatch!`);
    }
    shaVerified = true;
    const mbps = 10 / sec;
    dl10mbSec.push(sec * 1000);
    dl10mbMbps.push(mbps);
    console.log(`[${label}] 10MB binary #${i + 1}/${counts.mb10}: ${sec.toFixed(2)}s (${mbps.toFixed(3)} MB/s), SHA-256 OK`);
  }

  return {
    bundle1mbIdentityMs: summarize(load1mb),
    bundle1mbGzipMs: summarize(load1mbGzip),
    json100kbIdentityMs: summarize(json100k),
    json100kbGzipMs: summarize(json100kGzip),
    wsTextRttMs: summarize(wsTextRtt),
    wsBinary4kRttMs: summarize(wsBinRtt),
    artifact10mbDurationMs: summarize(dl10mbSec),
    artifact10mbThroughputMBs: summarize(dl10mbMbps),
    artifact10mbShaVerified: shaVerified,
  };
}

function runLocalInteractionBench(dataDir: string) {
  const dataset = JSON.parse(readFileSync(join(dataDir, "exp-baseline.json"), "utf8")) as ExperimentDataset;
  const pts = dataset.points;
  const zoomFilterMs: number[] = [];
  for (let iter = 0; iter < 100; iter++) {
    const start = (iter * 73) % 5000;
    const end = start + 1500 + (iter % 10) * 350;
    const plotW = 1032;
    const count = Math.max(1, end - start + 1);
    const stride = Math.max(1, Math.floor(count / plotW));
    const t0 = performance.now();
    let minY = Infinity;
    let maxY = -Infinity;
    for (let i = start; i <= end; i += stride) {
      const p = pts[i];
      if (p.loss < minY) minY = p.loss;
      if (p.loss > maxY) maxY = p.loss;
    }
    const q = String((iter % 9) + 1);
    let matches = 0;
    for (let i = 0; i < pts.length; i++) {
      if (pts[i].anomaly || String(pts[i].step).includes(q)) matches += 1;
    }
    if (matches < 0 || !Number.isFinite(minY) || !Number.isFinite(maxY)) {
      throw new Error("unreachable");
    }
    zoomFilterMs.push(performance.now() - t0);
  }
  return {
    points: pts.length,
    networkRequests: 0,
    zoomAndFilterComputeMs: summarize(zoomFilterMs),
  };
}

async function benchViaPortal(
  demoPort: number,
  relayEndpoint: string,
  relayUseTls: boolean,
  label: string,
  counts: BenchCounts,
) {
  const logger = new SafeLogger({ sink: () => {} });
  const remote = new PortalService({
    storage: new MemoryPortalStorage(),
    logger,
    hostLabel: `${label}-remote`,
    defaultRelayEndpoint: relayEndpoint,
    defaultRelayUseTls: relayUseTls,
  });
  const client = new PortalService({
    storage: new MemoryPortalStorage(),
    logger,
    hostLabel: `${label}-client`,
    defaultRelayEndpoint: relayEndpoint,
    defaultRelayUseTls: relayUseTls,
  });
  try {
    await remote.start();
    await client.start();
    const offer = remote.createPairingOffer({
      label: `${label}-client`,
      authorizePorts: [{ port: demoPort, label: "Bench", defaultPath: "/report/" }],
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
    return await runHttpBench(base, { "X-Paseo-Portal-Token": token }, label, counts);
  } finally {
    await client.stop();
    await remote.stop();
  }
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "paseo-portal-bench-"));
  const dataDir = join(tmpRoot, "data");
  generateDemoData(dataDir, 10_000);
  const demo = new ExperimentDashboardServer({ hostLabel: "bench-linux", dataDir });
  const demoPort = await demo.start(0);
  const localRelay = await createLocalRelayHarness();

  try {
    const localInteraction = runLocalInteractionBench(dataDir);
    console.log("Local 10k zoom+filter compute:", localInteraction.zoomAndFilterComputeMs);

    const directLoopback = await runHttpBench(
      `http://127.0.0.1:${demoPort}`,
      {},
      "direct",
      { mb1: 15, mb1Gzip: 15, kb100: 30, kb100Gzip: 30, wsText: 50, wsBin: 50, mb10: 5 },
    );

    const localRelayDO = await benchViaPortal(
      demoPort,
      localRelay.endpoint,
      false,
      "local-relay-do",
      { mb1: 15, mb1Gzip: 15, kb100: 30, kb100Gzip: 30, wsText: 50, wsBin: 50, mb10: 5 },
    );

    const realPaseoRelay = await benchViaPortal(
      demoPort,
      RELAY_ENDPOINT,
      RELAY_USE_TLS,
      "real-relay",
      { mb1: 2, mb1Gzip: 5, kb100: 8, kb100Gzip: 10, wsText: 25, wsBin: 20, mb10: 1 },
    );

    const report = {
      executedAt: new Date().toISOString(),
      environment: {
        nodeVersion: process.version,
        relayEndpoint: RELAY_ENDPOINT,
        relayUseTls: RELAY_USE_TLS,
        proxyConfigured: Boolean(process.env.HTTPS_PROXY || process.env.HTTP_PROXY),
        mode: "single-linux-host-through-real-relay (both legs share host & proxy; not dual-machine Mac-to-Linux)",
      },
      localInteraction10k: localInteraction,
      directLoopback,
      localRelayDO,
      realPaseoRelay,
    };

    mkdirSync(join(process.cwd(), "docs", "artifacts"), { recursive: true });
    const outPath = join(process.cwd(), "docs", "artifacts", "benchmark-results.json");
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`\nSaved benchmark results to ${outPath}`);
  } finally {
    await localRelay.stop();
    await demo.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
