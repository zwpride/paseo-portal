import type { PortalErrorCode } from "../shared/errors.js";
import type { RemoteServiceSummary } from "../shared/types.js";

export const MUX_MAGIC_0 = 0x50; // 'P'
export const MUX_MAGIC_1 = 0x50; // 'P'
export const MUX_VERSION = 1;
export const MUX_HEADER_BYTES = 15;
export const MAX_CHUNK_PAYLOAD_BYTES = 32 * 1024; // 32 KiB per frame payload
export const MAX_META_BYTES = 64 * 1024 - 1; // uint16 max
export const INITIAL_STREAM_CREDITS = 512 * 1024; // 512 KiB per stream
export const STREAM_CREDIT_REPLENISH_THRESHOLD = 128 * 1024; // send WINDOW_UPDATE once >=128 KiB consumed

export const FrameType = {
  AUTH_HELLO: 0x01,
  AUTH_OK: 0x02,
  AUTH_ERROR: 0x03,
  PING: 0x04,
  PONG: 0x05,
  LIST_SERVICES: 0x06,
  SERVICES_SNAPSHOT: 0x07,

  HTTP_REQ_HEAD: 0x10,
  HTTP_REQ_DATA: 0x11,
  HTTP_REQ_END: 0x12,
  HTTP_RES_HEAD: 0x13,
  HTTP_RES_DATA: 0x14,
  HTTP_RES_END: 0x15,

  WS_OPEN: 0x20,
  WS_OPEN_OK: 0x21,
  WS_OPEN_ERR: 0x22,
  WS_FRAME: 0x23,
  WS_CLOSE: 0x24,

  STREAM_WINDOW_UPDATE: 0x30,
  STREAM_RESET: 0x31,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export const WsFrameFlag = {
  BINARY: 0x01,
  FIN: 0x02,
} as const;

export type HeaderTuple = [string, string];

export interface AuthHelloMeta {
  pairingId: string;
  pairingToken: string;
  clientLabel?: string;
}

export interface AuthOkMeta {
  hostId: string;
  hostLabel: string;
  services: RemoteServiceSummary[];
}

export interface ErrorMeta {
  code: PortalErrorCode;
  message: string;
  statusCode?: number;
}

export interface ServicesSnapshotMeta {
  services: RemoteServiceSummary[];
}

export interface HttpReqHeadMeta {
  port: number;
  method: string;
  path: string;
  headers: HeaderTuple[];
}

export interface HttpResHeadMeta {
  statusCode: number;
  statusMessage?: string;
  headers: HeaderTuple[];
}

export interface WsOpenMeta {
  port: number;
  path: string;
  protocols: string[];
  headers: HeaderTuple[];
}

export interface WsOpenOkMeta {
  protocol?: string;
  headers?: HeaderTuple[];
}

export interface WsCloseMeta {
  code: number;
  reason?: string;
}

export interface WindowUpdateMeta {
  delta: number;
}

export interface PingPongMeta {
  ts: number;
}

export interface MuxFrame {
  type: FrameTypeValue;
  flags: number;
  streamId: number;
  meta: unknown | null;
  payload: Uint8Array;
}

const EMPTY_PAYLOAD = new Uint8Array(0);
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeMuxFrame(
  type: FrameTypeValue,
  streamId: number,
  options: { flags?: number; meta?: unknown; payload?: Uint8Array } = {},
): ArrayBuffer {
  const flags = options.flags ?? 0;
  const payload = options.payload ?? EMPTY_PAYLOAD;
  if (payload.byteLength > MAX_CHUNK_PAYLOAD_BYTES) {
    throw new Error(`Mux payload exceeds ${MAX_CHUNK_PAYLOAD_BYTES} bytes`);
  }
  const metaBytes =
    options.meta !== undefined && options.meta !== null
      ? textEncoder.encode(JSON.stringify(options.meta))
      : EMPTY_PAYLOAD;
  if (metaBytes.byteLength > MAX_META_BYTES) {
    throw new Error(`Mux metadata exceeds ${MAX_META_BYTES} bytes`);
  }

  const total = MUX_HEADER_BYTES + metaBytes.byteLength + payload.byteLength;
  const buf = new ArrayBuffer(total);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  view.setUint8(0, MUX_MAGIC_0);
  view.setUint8(1, MUX_MAGIC_1);
  view.setUint8(2, MUX_VERSION);
  view.setUint8(3, type);
  view.setUint8(4, flags);
  view.setUint32(5, streamId >>> 0, false);
  view.setUint16(9, metaBytes.byteLength, false);
  view.setUint32(11, payload.byteLength, false);

  if (metaBytes.byteLength > 0) {
    bytes.set(metaBytes, MUX_HEADER_BYTES);
  }
  if (payload.byteLength > 0) {
    bytes.set(payload, MUX_HEADER_BYTES + metaBytes.byteLength);
  }
  return buf;
}

export function decodeMuxFrame(raw: ArrayBuffer | Uint8Array): MuxFrame {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < MUX_HEADER_BYTES) {
    throw new Error("Truncated mux frame header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== MUX_MAGIC_0 || view.getUint8(1) !== MUX_MAGIC_1) {
    throw new Error("Invalid mux frame magic");
  }
  const version = view.getUint8(2);
  if (version !== MUX_VERSION) {
    throw new Error(`Unsupported mux frame version: ${version}`);
  }
  const type = view.getUint8(3) as FrameTypeValue;
  const flags = view.getUint8(4);
  const streamId = view.getUint32(5, false);
  const metaLen = view.getUint16(9, false);
  const payloadLen = view.getUint32(11, false);
  if (payloadLen > MAX_CHUNK_PAYLOAD_BYTES) {
    throw new Error("Mux frame payload exceeds maximum allowed size");
  }
  const expected = MUX_HEADER_BYTES + metaLen + payloadLen;
  if (bytes.byteLength !== expected) {
    throw new Error(`Mux frame length mismatch: got ${bytes.byteLength}, expected ${expected}`);
  }

  let meta: unknown | null = null;
  if (metaLen > 0) {
    const metaSlice = bytes.subarray(MUX_HEADER_BYTES, MUX_HEADER_BYTES + metaLen);
    meta = JSON.parse(textDecoder.decode(metaSlice));
  }
  const payloadStart = MUX_HEADER_BYTES + metaLen;
  const payload =
    payloadLen > 0 ? bytes.subarray(payloadStart, payloadStart + payloadLen) : EMPTY_PAYLOAD;

  return { type, flags, streamId, meta, payload };
}

export function isControlFrame(type: FrameTypeValue): boolean {
  return (
    type === FrameType.AUTH_HELLO ||
    type === FrameType.AUTH_OK ||
    type === FrameType.AUTH_ERROR ||
    type === FrameType.PING ||
    type === FrameType.PONG ||
    type === FrameType.LIST_SERVICES ||
    type === FrameType.SERVICES_SNAPSHOT ||
    type === FrameType.STREAM_WINDOW_UPDATE ||
    type === FrameType.STREAM_RESET ||
    type === FrameType.WS_OPEN ||
    type === FrameType.WS_OPEN_OK ||
    type === FrameType.WS_OPEN_ERR
  );
}

export function splitPayloadIntoChunks(data: Uint8Array): Uint8Array[] {
  if (data.byteLength === 0) return [];
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < data.byteLength; offset += MAX_CHUNK_PAYLOAD_BYTES) {
    chunks.push(data.subarray(offset, Math.min(data.byteLength, offset + MAX_CHUNK_PAYLOAD_BYTES)));
  }
  return chunks;
}
