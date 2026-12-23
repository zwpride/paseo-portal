import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transport } from "@getpaseo/relay/e2ee";
import {
  decodeBridgePacket,
  encodeBridgePacket,
} from "../shared/bridge-codec.js";
import { PortalService } from "../server/portal-service.js";
import { MemoryPortalStorage } from "../server/storage.js";
import { SafeLogger } from "../server/redact.js";

async function startHttpServer(
  host: string,
  body: string,
): Promise<{ server: Server; port: number } | null> {
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/sse")) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
      });
      res.write("data: {\"seq\":1}\n\n");
      setTimeout(() => {
        res.write("data: {\"seq\":2}\n\n");
        res.end();
      }, 20);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end(`${body}:${req.method}:${req.url}`);
  });
  const wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => {
      ws.send(data, { binary: isBinary });
    });
  });

  try {
    server.listen(0, host);
    await once(server, "listening");
  } catch {
    wss.close();
    return null;
  }
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    wss.close();
    server.close();
    return null;
  }
  return { server, port: addr.port };
}

describe("v0.2.0 zero-config, auto-discovery & multi-transport", () => {
  const logger = new SafeLogger({ debug: false });
  let upstreamV4: { server: Server; port: number };
  let upstreamV6: { server: Server; port: number } | null = null;
  let remote: PortalService;
  let macDirect: PortalService;
  let macBridge: PortalService;

  beforeAll(async () => {
    const v4 = await startHttpServer("127.0.0.1", "ok-v4");
    if (!v4) throw new Error("Failed to bind 127.0.0.1 test server");
    upstreamV4 = v4;
    upstreamV6 = await startHttpServer("::1", "ok-v6");

    remote = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "linux-zero-cfg",
      paseoServerId: "srv_remote_test",
      enableRelay: false,
      enableDirect: true,
      directBindHost: "127.0.0.1",
      localControllerPort: 0,
      portScanIntervalMs: 0,
    });
    macDirect = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "mac-direct",
      paseoServerId: "srv_mac_test",
      enableRelay: false,
      enableDirect: false,
      localControllerPort: 0,
      portScanIntervalMs: 0,
      disableSshDial: true,
      disableRelayDial: true,
    });
    macBridge = new PortalService({
      storage: new MemoryPortalStorage(),
      logger,
      hostLabel: "mac-bridge",
      paseoServerId: "srv_mac_bridge",
      enableRelay: false,
      enableDirect: false,
      localControllerPort: 0,
      portScanIntervalMs: 0,
      disableDirectDial: true,
      disableSshDial: true,
      disableRelayDial: true,
    });

    await remote.start();
    await macDirect.start();
    await macBridge.start();
  });

  afterAll(async () => {
    await macBridge.stop();
    await macDirect.stop();
    await remote.stop();
    upstreamV4.server.close();
    upstreamV6?.server.close();
  });

  it("discovers listening web services automatically and excludes internal portal ports", async () => {
    const state = await remote.scanListeningPorts();
    const ports = state.detectedPorts.map((p) => p.port);
    expect(ports).toContain(upstreamV4.port);
    if (remote.directPort) expect(ports).not.toContain(remote.directPort);
    if (remote.localControllerPort) expect(ports).not.toContain(remote.localControllerPort);
  });

  it("connects via direct encrypted Noise NK without pairing code or port whitelist (HTTP/SSE/WS)", async () => {
    const bundle = {
      ...remote.getAutoConnectBundle(),
      directEndpoints: [`127.0.0.1:${remote.directPort!}`],
    };
    const [synced] = await macDirect.syncRemoteBundles([bundle]);
    expect(synced).toBeDefined();

    const opened = await macDirect.openForward({
      hostRefId: synced.id,
      remotePort: upstreamV4.port,
      path: "/",
      name: "Direct Test",
    });
    expect(opened.forward.status).toBe("active");
    expect(opened.forward.activeTransport).toBe("direct");

    const token = macDirect.getForwardAccessTokenForTesting(opened.forward.id)!;
    const base = `http://127.0.0.1:${opened.forward.actualLocalPort}`;
    const res = await fetch(`${base}/hello`, {
      headers: { "X-Paseo-Portal-Token": token },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-v4:GET:/hello");

    const sseRes = await fetch(`${base}/sse`, {
      headers: { "X-Paseo-Portal-Token": token },
    });
    const sseText = await sseRes.text();
    expect(sseText).toContain("\"seq\":1");
    expect(sseText).toContain("\"seq\":2");

    const ws = new WebSocket(`ws://127.0.0.1:${opened.forward.actualLocalPort}/ws`, {
      headers: { "X-Paseo-Portal-Token": token, Origin: base },
    });
    await once(ws, "open");
    ws.send("ping-direct");
    const [echo] = (await once(ws, "message")) as [Buffer];
    expect(echo.toString("utf8")).toBe("ping-direct");
    ws.close(1000);
  });

  it("falls back automatically from 127.0.0.1 to IPv6 [::1] for IPv6-only upstream", async () => {
    if (!upstreamV6) return;
    const hostRef = macDirect.getState().pairedHosts[0];
    const opened = await macDirect.openForward({
      hostRefId: hostRef.id,
      remotePort: upstreamV6.port,
      path: "/",
    });
    const token = macDirect.getForwardAccessTokenForTesting(opened.forward.id)!;
    const res = await fetch(`http://127.0.0.1:${opened.forward.actualLocalPort}/v6`, {
      headers: { "X-Paseo-Portal-Token": token },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-v6:GET:/v6");
  });

  it("forwards HTTP & WebSocket over Paseo RPC binary bridge fallback", async () => {
    const bundle = {
      ...remote.getAutoConnectBundle(),
      directEndpoints: [],
    };
    const [synced] = await macBridge.syncRemoteBundles([bundle]);
    const sessionId = "sess_bridge_1";

    const clientTransport: Transport = {
      send: async (data) => {
        const raw =
          typeof data === "string"
            ? Buffer.concat([Buffer.from([0x00]), Buffer.from(data, "utf8")])
            : Buffer.concat([Buffer.from([0x01]), Buffer.from(new Uint8Array(data))]);
        const packet = encodeBridgePacket(sessionId, raw);
        const decoded = decodeBridgePacket(packet)!;
        remote.handleRpcBridgeData(decoded.sessionId, decoded.payload);
      },
      close: () => remote.closeRpcBridgeSession(sessionId),
      onmessage: null,
      onclose: null,
      onerror: null,
    };

    remote.openRpcBridgeSession(sessionId, (bytes) => {
      const tag = bytes[0];
      const body = bytes.subarray(1);
      if (tag === 0x00) {
        clientTransport.onmessage?.({
          data: Buffer.from(body).toString("utf8"),
          isBinary: false,
        });
      } else {
        const copy = new Uint8Array(body.byteLength);
        copy.set(body);
        clientTransport.onmessage?.({ data: copy.buffer, isBinary: true });
      }
    });

    const ok = await macBridge.attachBridgeTransport(synced.id, clientTransport);
    expect(ok).toBe(true);

    const opened = await macBridge.openForward({
      hostRefId: synced.id,
      remotePort: upstreamV4.port,
      path: "/",
    });
    expect(opened.forward.activeTransport).toBe("paseo-rpc");
    const token = macBridge.getForwardAccessTokenForTesting(opened.forward.id)!;
    const base = `http://127.0.0.1:${opened.forward.actualLocalPort}`;
    const res = await fetch(`${base}/rpc-test`, {
      headers: { "X-Paseo-Portal-Token": token },
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("ok-v4:GET:/rpc-test");

    const ws = new WebSocket(`ws://127.0.0.1:${opened.forward.actualLocalPort}/ws`, {
      headers: { "X-Paseo-Portal-Token": token, Origin: base },
    });
    await once(ws, "open");
    ws.send("hello-bridge");
    const [echo] = (await once(ws, "message")) as [Buffer];
    expect(echo.toString("utf8")).toBe("hello-bridge");
    ws.close(1000);
  });

  it("enforces Origin & custom header on LocalControllerServer and serves one-click open", async () => {
    const ctrlPort = macDirect.localControllerPort!;
    expect(ctrlPort).toBeGreaterThan(0);

    // Reject untrusted external website origin
    const evilRes = await fetch(`http://127.0.0.1:${ctrlPort}/portal-local/v1/state`, {
      headers: {
        Origin: "https://evil.example.com",
        "X-Paseo-Portal-Local": "1",
      },
    });
    expect(evilRes.status).toBe(403);
    expect(evilRes.headers.get("access-control-allow-origin")).toBeNull();

    // Reject missing custom header
    const noHeaderRes = await fetch(`http://127.0.0.1:${ctrlPort}/portal-local/v1/state`, {
      headers: { Origin: "https://app.paseo.sh" },
    });
    expect(noHeaderRes.status).toBe(403);

    // Allow Paseo origin with X-Paseo-Portal-Local header
    const bundle = {
      ...remote.getAutoConnectBundle(),
      directEndpoints: [`127.0.0.1:${remote.directPort!}`],
    };
    const openRes = await fetch(`http://127.0.0.1:${ctrlPort}/portal-local/v1/forwards/open`, {
      method: "POST",
      headers: {
        Origin: "https://app.paseo.sh",
        "Content-Type": "application/json",
        "X-Paseo-Portal-Local": "1",
      },
      body: JSON.stringify({
        bundle,
        remotePort: upstreamV4.port,
        path: "/",
        name: "OneClick",
      }),
    });
    expect(openRes.status).toBe(200);
    expect(openRes.headers.get("access-control-allow-origin")).toBe("https://app.paseo.sh");
    const json = (await openRes.json()) as {
      forward: { status: string; activeTransport: string };
      launchUrl: string;
    };
    expect(json.forward.status).toBe("active");
    expect(json.forward.activeTransport).toBe("direct");
    expect(json.launchUrl).toContain("http://127.0.0.1:");
  });
});
