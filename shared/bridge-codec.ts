const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Encodes a binary bridge packet carrying a sessionId prefix + raw bytes.
 * Layout: [sessionIdLen: 2 bytes uint16BE][sessionId UTF-8][payload bytes]
 */
export function encodeBridgePacket(sessionId: string, payload: Uint8Array): Uint8Array {
  const idBytes = textEncoder.encode(sessionId);
  if (idBytes.byteLength === 0 || idBytes.byteLength > 256) {
    throw new Error("Invalid bridge sessionId length");
  }
  const out = new Uint8Array(2 + idBytes.byteLength + payload.byteLength);
  out[0] = (idBytes.byteLength >>> 8) & 0xff;
  out[1] = idBytes.byteLength & 0xff;
  out.set(idBytes, 2);
  out.set(payload, 2 + idBytes.byteLength);
  return out;
}

export function decodeBridgePacket(packet: Uint8Array): {
  sessionId: string;
  payload: Uint8Array;
} | null {
  if (packet.byteLength < 3) return null;
  const idLen = (packet[0] << 8) | packet[1];
  if (idLen === 0 || idLen > 256 || 2 + idLen > packet.byteLength) return null;
  const sessionId = textDecoder.decode(packet.subarray(2, 2 + idLen));
  const payload = packet.subarray(2 + idLen);
  return { sessionId, payload };
}

/**
 * Wraps a Noise Transport frame (text string or binary ArrayBuffer) into Uint8Array
 * so both text and binary frames survive binary RPC/WS bridges identically.
 * Tag: 0x00 = UTF-8 string, 0x01 = binary bytes
 */
export function encodeTransportFrame(data: string | ArrayBuffer | Uint8Array): Uint8Array {
  if (typeof data === "string") {
    const encoded = textEncoder.encode(data);
    const out = new Uint8Array(1 + encoded.byteLength);
    out[0] = 0x00;
    out.set(encoded, 1);
    return out;
  }
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  const out = new Uint8Array(1 + view.byteLength);
  out[0] = 0x01;
  out.set(view, 1);
  return out;
}

export function decodeTransportFrame(
  bytes: Uint8Array,
): { data: string | ArrayBuffer; isBinary: boolean } | null {
  if (bytes.byteLength === 0) return null;
  const tag = bytes[0];
  const body = bytes.subarray(1);
  if (tag === 0x00) {
    return { data: textDecoder.decode(body), isBinary: false };
  }
  if (tag === 0x01) {
    const copy = new Uint8Array(body.byteLength);
    copy.set(body);
    return { data: copy.buffer, isBinary: true };
  }
  return null;
}
