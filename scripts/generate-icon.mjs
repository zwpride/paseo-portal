import { deflateSync } from "node:zlib";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const WIDTH = 256;
const HEIGHT = 256;

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function roundedRectSignedDist(x, y, cx, cy, hw, hh, r) {
  const dx = Math.abs(x - cx) - hw + r;
  const dy = Math.abs(y - cy) - hh + r;
  const out = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inside = Math.min(Math.max(dx, dy), 0);
  return out + inside - r;
}

function clamp(v, lo = 0, hi = 1) {
  return Math.max(lo, Math.min(hi, v));
}

function mix(a, b, t) {
  return a + (b - a) * t;
}

const raw = Buffer.alloc(HEIGHT * (1 + WIDTH * 4));
for (let y = 0; y < HEIGHT; y++) {
  const rowStart = y * (1 + WIDTH * 4);
  raw[rowStart] = 0;
  for (let x = 0; x < WIDTH; x++) {
    const px = rowStart + 1 + x * 4;
    const bgDist = roundedRectSignedDist(x, y, 128, 128, 118, 118, 52);
    const bgAlpha = clamp(1 - bgDist);
    const t = clamp((x * 0.45 + y * 0.55) / WIDTH);
    let r = mix(15, 22, t);
    let g = mix(23, 52, t);
    let b = mix(42, 92, t);

    // Subtle radial glow
    const glowDist = Math.hypot(x - 128, y - 118) / 115;
    const glow = Math.pow(clamp(1 - glowDist), 2) * 0.35;
    r = mix(r, 56, glow);
    g = mix(g, 189, glow);
    b = mix(b, 248, glow);

    // Outer portal ring
    const ringDist = Math.abs(Math.hypot(x - 128, y - 128) - 66) - 10;
    const ringAlpha = clamp(1 - ringDist);
    if (ringAlpha > 0) {
      const rt = clamp((x - 62) / 132);
      r = mix(r, mix(56, 52, rt), ringAlpha);
      g = mix(g, mix(189, 211, rt), ringAlpha);
      b = mix(b, mix(248, 153, rt), ringAlpha);
    }

    // Inner bridging chevrons / tunnel nodes
    const leftNode = clamp(1 - (Math.hypot(x - 84, y - 128) - 12));
    const rightNode = clamp(1 - (Math.hypot(x - 172, y - 128) - 12));
    const lineDist = Math.max(Math.abs(y - 128) - 5.5, Math.abs(x - 128) - 42);
    const bridgeAlpha = Math.max(leftNode, rightNode, clamp(1 - lineDist));
    if (bridgeAlpha > 0) {
      r = mix(r, 240, bridgeAlpha);
      g = mix(g, 249, bridgeAlpha);
      b = mix(b, 255, bridgeAlpha);
    }

    // Small arrowhead pointing right
    const arrowDx = x - 142;
    const arrowDist = Math.max(Math.abs(Math.abs(y - 128) + arrowDx) - 5.5, arrowDx < -18 || arrowDx > 4 ? 10 : -10);
    const arrowAlpha = clamp(1 - arrowDist);
    if (arrowAlpha > 0) {
      r = mix(r, 52, arrowAlpha);
      g = mix(g, 211, arrowAlpha);
      b = mix(b, 153, arrowAlpha);
    }

    raw[px] = Math.round(clamp(r, 0, 255));
    raw[px + 1] = Math.round(clamp(g, 0, 255));
    raw[px + 2] = Math.round(clamp(b, 0, 255));
    raw[px + 3] = Math.round(bgAlpha * 255);
  }
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(WIDTH, 0);
ihdr.writeUInt32BE(HEIGHT, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const png = Buffer.concat([
  signature,
  pngChunk("IHDR", ihdr),
  pngChunk("IDAT", deflateSync(raw, { level: 9 })),
  pngChunk("IEND", Buffer.alloc(0)),
]);

const outPath = join(dirname(fileURLToPath(import.meta.url)), "..", "assets", "icon.png");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, png);
console.log(`Generated ${outPath} (${png.byteLength} bytes)`);
