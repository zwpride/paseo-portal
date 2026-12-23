import { describe, expect, it } from "vitest";
import { formatPairingCode, parsePairingCode } from "../shared/pairing-code.js";
import {
  FrameType,
  MAX_CHUNK_PAYLOAD_BYTES,
  WsFrameFlag,
  decodeMuxFrame,
  encodeMuxFrame,
  splitPayloadIntoChunks,
} from "../server/protocol.js";
import { redactSensitiveText, sanitizePathForLog, SafeLogger, type LogRecord } from "../server/redact.js";
import { createRemoteIdentity, generatePairingToken } from "../server/storage.js";
import {
  rewriteRequestHeadersForUpstream,
  rewriteResponseHeadersForClient,
  sanitizeRequestHeadersForTunnel,
  stripCookieByName,
} from "../server/http-headers.js";

describe("binary mux protocol codec", () => {
  it("encodes and decodes control + metadata + binary payload cleanly", () => {
    const payload = new Uint8Array([1, 2, 3, 250, 251, 255]);
    const buf = encodeMuxFrame(FrameType.WS_FRAME, 42, {
      flags: WsFrameFlag.BINARY | WsFrameFlag.FIN,
      meta: { note: "hello" },
      payload,
    });
    const decoded = decodeMuxFrame(buf);
    expect(decoded.type).toBe(FrameType.WS_FRAME);
    expect(decoded.streamId).toBe(42);
    expect(decoded.flags).toBe(WsFrameFlag.BINARY | WsFrameFlag.FIN);
    expect(decoded.meta).toEqual({ note: "hello" });
    expect(Array.from(decoded.payload)).toEqual([1, 2, 3, 250, 251, 255]);
  });

  it("splits large payloads into MAX_CHUNK_PAYLOAD_BYTES chunks", () => {
    const big = new Uint8Array(MAX_CHUNK_PAYLOAD_BYTES * 2 + 500);
    big.fill(0xab);
    const chunks = splitPayloadIntoChunks(big);
    expect(chunks.length).toBe(3);
    expect(chunks[0].byteLength).toBe(MAX_CHUNK_PAYLOAD_BYTES);
    expect(chunks[1].byteLength).toBe(MAX_CHUNK_PAYLOAD_BYTES);
    expect(chunks[2].byteLength).toBe(500);
  });

  it("rejects malformed magic or oversized payload", () => {
    const bad = new Uint8Array(15);
    bad[0] = 0x00;
    expect(() => decodeMuxFrame(bad)).toThrow(/magic/i);
    expect(() =>
      encodeMuxFrame(FrameType.HTTP_RES_DATA, 1, {
        payload: new Uint8Array(MAX_CHUNK_PAYLOAD_BYTES + 1),
      }),
    ).toThrow(/exceeds/i);
  });
});

describe("pairing code encoding & redaction", () => {
  it("roundtrips valid pairing offers without leaking invalid input on error", () => {
    const id = createRemoteIdentity();
    const token = generatePairingToken();
    const code = formatPairingCode({
      v: 1,
      relayEndpoint: "relay.paseo.sh:443",
      relayUseTls: true,
      routeId: id.routeId,
      publicKeyB64: id.publicKeyB64,
      hostId: "portal_abc123",
      hostLabel: "GPU 服务器",
      pairingId: "pair_01",
      pairingToken: token,
      suggestedServices: [{ port: 8000, defaultPath: "/report/", label: "实验面板" }],
    });
    expect(code.startsWith("paseo-portal://pair#")).toBe(true);
    const parsed = parsePairingCode(code);
    expect(parsed.hostLabel).toBe("GPU 服务器");
    expect(parsed.pairingToken).toBe(token);

    const secretInput = "paseo-portal://pair#SUPER_SECRET_INVALID_TOKEN_12345";
    let caught = "";
    try {
      parsePairingCode(secretInput);
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught).not.toContain("SUPER_SECRET_INVALID_TOKEN_12345");
  });

  it("redacts sensitive values and strips query strings in logs", () => {
    const records: LogRecord[] = [];
    const logger = new SafeLogger({ sink: (r) => records.push(r), debug: true });
    logger.info("offer=paseo-portal://pair#abc123 token=secretXYZ Authorization: Bearer tok_999 preimage.v1.abc_def");
    logger.info(`path=${sanitizePathForLog("/report/?token=supersecret&foo=bar#frag")}`);
    logger.error('failed {"pairingToken":"my-secret","routeSecret":"rsec"}');
    const joined = records.map((r) => r.message).join("\n");
    expect(joined).not.toContain("abc123");
    expect(joined).not.toContain("secretXYZ");
    expect(joined).not.toContain("tok_999");
    expect(joined).not.toContain("abc_def");
    expect(joined).not.toContain("supersecret");
    expect(joined).not.toContain("my-secret");
    expect(joined).not.toContain("rsec");
    expect(joined).toContain("path=/report/");
    expect(redactSensitiveText("?secret=123&a=1")).toBe("?secret=[REDACTED]&a=1");
  });
});

describe("HTTP header rewriting", () => {
  it("strips internal portal cookie while preserving upstream cookies and Authorization", () => {
    expect(stripCookieByName("__paseo_portal_sid=abc; _xsrf=xyz; sid=1", "__paseo_portal_sid")).toBe(
      "_xsrf=xyz; sid=1",
    );
    const cleaned = sanitizeRequestHeadersForTunnel([
      "Cookie",
      "__paseo_portal_sid=psid_secret; _xsrf=keepme",
      "X-Paseo-Portal-Token",
      "ptok_secret",
      "Authorization",
      "Bearer upstream-jwt",
      "Connection",
      "keep-alive, x-custom-hop",
      "X-Custom-Hop",
      "dropme",
    ]);
    const map = Object.fromEntries(cleaned.map(([k, v]) => [k.toLowerCase(), v]));
    expect(map.cookie).toBe("_xsrf=keepme");
    expect(map["x-paseo-portal-token"]).toBeUndefined();
    expect(map.authorization).toBe("Bearer upstream-jwt");
    expect(map["x-custom-hop"]).toBeUndefined();
  });

  it("rewrites loopback Host/Origin for upstream and loopback Location for client", () => {
    const reqHeaders = rewriteRequestHeadersForUpstream(
      [
        ["Host", "127.0.0.1:18321"],
        ["Origin", "http://127.0.0.1:18321"],
        ["Referer", "http://localhost:18321/report/?a=1"],
      ],
      "127.0.0.1",
      8000,
    );
    expect(Object.fromEntries(reqHeaders.map(([k, v]) => [k.toLowerCase(), v]))).toEqual({
      host: "127.0.0.1:8000",
      origin: "http://127.0.0.1:8000",
      referer: "http://127.0.0.1:8000/report/?a=1",
    });

    const resHeaders = rewriteResponseHeadersForClient(
      [
        ["Location", "http://127.0.0.1:8000/next?ok=1"],
        ["X-Keep", "yes"],
      ],
      "127.0.0.1:18321",
      8000,
    );
    expect(resHeaders[0][1]).toBe("http://127.0.0.1:18321/next?ok=1");
  });
});
