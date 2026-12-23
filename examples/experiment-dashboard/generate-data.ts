import { createHash } from "node:crypto";
import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface ExperimentSummary {
  id: string;
  name: string;
  model: string;
  seed: number;
  points: number;
  bestValLoss: number;
  updatedAt: string;
  note: string;
}

export interface ExperimentPoint {
  step: number;
  loss: number;
  valLoss: number;
  lr: number;
  tokensPerSec: number;
  gradNorm: number;
  gpuMemMb: number;
  anomaly: boolean;
}

export interface ExperimentDataset {
  summary: ExperimentSummary;
  points: ExperimentPoint[];
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildDemoLogoPng(): Buffer {
  const w = 128;
  const h = 40;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    const row = y * (1 + w * 4);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      const px = row + 1 + x * 4;
      const t = x / w;
      const wave = 20 + Math.sin(t * Math.PI * 3) * 10;
      const d = Math.abs(y - wave);
      const onLine = Math.max(0, 1 - d / 2.6);
      const onDot = Math.hypot(x - 24, y - 20) < 7 ? 1 : 0;
      const r = Math.round(15 + onLine * 41 + onDot * 37);
      const g = Math.round(23 + onLine * 166 + onDot * 188);
      const b = Math.round(42 + onLine * 206 + onDot * 111);
      raw[px] = Math.min(255, r);
      raw[px + 1] = Math.min(255, g);
      raw[px + 2] = Math.min(255, b);
      raw[px + 3] = 255;
    }
  }
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tBuf = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([len, tBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function generateDemoData(
  outDir = join(dirname(fileURLToPath(import.meta.url)), ".generated"),
  pointCount = 10_000,
): { outDir: string; artifactSha256: string; experiments: ExperimentSummary[] } {
  mkdirSync(outDir, { recursive: true });

  const specs = [
    { id: "exp-baseline", name: "Baseline Llama-7B", model: "llama-7b", seed: 101, floor: 1.62, speed: 41200, mem: 61200 },
    { id: "exp-cosine-warmup", name: "Cosine + Warmup 2k", model: "llama-7b", seed: 202, floor: 1.48, speed: 41800, mem: 61400 },
    { id: "exp-flash-attn3", name: "FlashAttention-3", model: "llama-7b", seed: 303, floor: 1.44, speed: 58900, mem: 54100 },
    { id: "exp-moe-top2", name: "MoE Top-2 Sparse", model: "moe-8x2b", seed: 404, floor: 1.37, speed: 64300, mem: 68500 },
  ];

  const now = "2026-12-23T08:00:00.000Z";
  const experiments: ExperimentSummary[] = [];

  for (const spec of specs) {
    const rand = mulberry32(spec.seed);
    const points: ExperimentPoint[] = [];
    let bestValLoss = Number.POSITIVE_INFINITY;

    for (let i = 0; i < pointCount; i++) {
      const progress = i / Math.max(1, pointCount - 1);
      const warmup = Math.min(1, i / 500);
      const lr = Number((3e-4 * warmup * (0.1 + 0.9 * (0.5 * (1 + Math.cos(Math.PI * progress))))).toFixed(7));
      const spike = rand() > 0.9965 ? 0.25 + rand() * 0.45 : 0;
      const noise = (rand() - 0.5) * 0.08;
      const loss = Number((spec.floor + 2.4 * Math.exp(-progress * 4.2) + noise + spike).toFixed(4));
      const valLoss = Number((spec.floor + 2.45 * Math.exp(-progress * 4.0) + (rand() - 0.5) * 0.04).toFixed(4));
      if (valLoss < bestValLoss) bestValLoss = valLoss;
      const tokensPerSec = Math.round(spec.speed * (0.94 + rand() * 0.12));
      const gradNorm = Number((0.45 + 0.35 * Math.exp(-progress * 2.5) + rand() * 0.2 + spike * 2.2).toFixed(4));
      const gpuMemMb = Math.round(spec.mem + (rand() - 0.5) * 900);
      points.push({
        step: i + 1,
        loss,
        valLoss,
        lr,
        tokensPerSec,
        gradNorm,
        gpuMemMb,
        anomaly: spike > 0,
      });
    }

    const summary: ExperimentSummary = {
      id: spec.id,
      name: spec.name,
      model: spec.model,
      seed: spec.seed,
      points: pointCount,
      bestValLoss: Number(bestValLoss.toFixed(4)),
      updatedAt: now,
      note: "Synthetic reproducible training curve for Paseo Portal.",
    };
    experiments.push(summary);
    const dataset: ExperimentDataset = { summary, points };
    writeFileSync(join(outDir, `${spec.id}.json`), JSON.stringify(dataset), "utf8");
  }

  writeFileSync(join(outDir, "experiments.json"), JSON.stringify({ experiments }, null, 2), "utf8");

  // 100 KiB deterministic JSON fixture for latency benchmark
  const kbRows: Array<{ idx: number; loss: number; tag: string }> = [];
  let sizeEst = 24;
  let idx = 0;
  while (sizeEst < 102_250) {
    const row = { idx, loss: Number((1.4 + (idx % 97) * 0.003).toFixed(4)), tag: `step_${String(idx).padStart(5, "0")}_metric` };
    kbRows.push(row);
    sizeEst += JSON.stringify(row).length + 1;
    idx += 1;
  }
  let payload100kb = JSON.stringify({ kind: "bench-100kb", rows: kbRows });
  if (Buffer.byteLength(payload100kb) < 102_400) {
    payload100kb = JSON.stringify({
      kind: "bench-100kb",
      pad: "x".repeat(102_400 - Buffer.byteLength(payload100kb) - 10),
      rows: kbRows,
    });
  }
  writeFileSync(join(outDir, "payload-100kb.json"), payload100kb, "utf8");

  // 1 MiB synthetic JS payload for first-interactive / asset load benchmark
  const target1Mb = 1024 * 1024;
  const header = "window.__PORTAL_BUNDLE_1MB__ = ";
  const payload1mbBody = JSON.stringify("A".repeat(target1Mb - header.length - 2));
  writeFileSync(join(outDir, "bundle-1mb.js"), `${header}${payload1mbBody};\n`, "utf8");

  // 10 MiB deterministic binary artifact for throughput & integrity verification
  const artifactSize = 10 * 1024 * 1024;
  const artifact = Buffer.allocUnsafe(artifactSize);
  const randBin = mulberry32(20261223);
  for (let i = 0; i < artifactSize; i += 4) {
    artifact.writeUInt32LE((randBin() * 0xffffffff) >>> 0, i);
  }
  const artifactSha256 = createHash("sha256").update(artifact).digest("hex");
  writeFileSync(join(outDir, "artifact-10mb.bin"), artifact);
  writeFileSync(join(outDir, "artifact-10mb.sha256"), `${artifactSha256}\n`, "utf8");

  // Demo PNG logo inside generated dir
  writeFileSync(join(outDir, "logo.png"), buildDemoLogoPng());

  return { outDir, artifactSha256, experiments };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = generateDemoData();
  console.log(
    `Generated synthetic demo data in ${result.outDir} (${result.experiments.length} experiments, 10MB sha256=${result.artifactSha256.slice(0, 12)}...)`,
  );
}
