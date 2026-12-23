import { WebSocket, type RawData } from "ws";

export function normalizeWsCloseCode(code?: number): number {
  if (code === undefined) return 1000;
  if (code === 1000) return 1000;
  if (code >= 1001 && code <= 1003) return code;
  if (code >= 1007 && code <= 1014 && code !== 1015) return code;
  if (code >= 3000 && code <= 4999) return code;
  return 1000;
}

export function truncateWsReason(reason?: string, maxBytes = 120): string {
  if (!reason) return "";
  const buf = Buffer.from(reason, "utf8");
  if (buf.byteLength <= maxBytes) return reason;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString("utf8");
}

export function safeCloseWebSocket(ws: WebSocket, code?: number, reason?: string): void {
  if (ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
    return;
  }
  const safeCode = normalizeWsCloseCode(code);
  const safeReason = truncateWsReason(reason);
  try {
    ws.close(safeCode, safeReason);
  } catch {
    try {
      ws.terminate();
    } catch {
      // Ignore already-closed socket.
    }
  }
}

export function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return new Uint8Array(data);
}

export function rawDataToArrayBuffer(data: RawData): ArrayBuffer {
  const view = rawDataToUint8Array(data);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}
