import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import { ExperimentDashboardServer } from "../examples/experiment-dashboard/server.js";
import {
  PortalWebViewerService,
  buildVirtualBrowserBridgeScript,
  resolveVirtualBridgeUrl,
  validateLoopbackPath,
} from "../server/web-viewer.js";
import type { WebSseEvent, WebWsServerEvent } from "../shared/types.js";

describe("Enhanced Paseo Web Viewer (v1.1.0)", () => {
  it("resolves virtual URLs across about:srcdoc quirks and external origins", () => {
    const base = "http://127.0.0.1:18000/report/";

    expect(resolveVirtualBridgeUrl("ws:///ws", base, 18000)).toEqual({
      isLocal: true,
      port: 18000,
      pathWithQuery: "/ws",
      fullUrl: "ws://127.0.0.1:18000/ws",
      protocol: "ws:",
    });

    expect(resolveVirtualBridgeUrl("wss:///ws?token=abc", base, 18000)).toEqual({
      isLocal: true,
      port: 18000,
      pathWithQuery: "/ws?token=abc",
      fullUrl: "ws://127.0.0.1:18000/ws?token=abc",
      protocol: "ws:",
    });

    expect(resolveVirtualBridgeUrl("null/api/status", base, 18000)).toEqual({
      isLocal: true,
      port: 18000,
      pathWithQuery: "/api/status",
      fullUrl: "http://127.0.0.1:18000/api/status",
      protocol: "http:",
    });

    expect(resolveVirtualBridgeUrl("about:///api/ping", base, 18000)).toEqual({
      isLocal: true,
      port: 18000,
      pathWithQuery: "/api/ping",
      fullUrl: "http://127.0.0.1:18000/api/ping",
      protocol: "http:",
    });

    expect(resolveVirtualBridgeUrl("../api/experiments", base, 18000)).toEqual({
      isLocal: true,
      port: 18000,
      pathWithQuery: "/api/experiments",
      fullUrl: "http://127.0.0.1:18000/api/experiments",
      protocol: "http:",
    });

    expect(resolveVirtualBridgeUrl("api/status", "http://127.0.0.1:8787/", 8787)).toEqual({
      isLocal: true,
      port: 8787,
      pathWithQuery: "/api/status",
      fullUrl: "http://127.0.0.1:8787/api/status",
      protocol: "http:",
    });

    expect(resolveVirtualBridgeUrl("http://localhost:18000/api/experiments", base, 18000)?.isLocal).toBe(true);
    expect(resolveVirtualBridgeUrl("http://127.0.0.1:9999/other", base, 18000)?.isLocal).toBe(false);
    expect(resolveVirtualBridgeUrl("https://cdn.jsdelivr.net/npm/chart.js", base, 18000)).toMatchObject({
      isLocal: false,
      fullUrl: "https://cdn.jsdelivr.net/npm/chart.js",
    });
    expect(resolveVirtualBridgeUrl("data:image/png;base64,abc", base, 18000)?.isLocal).toBe(false);
    expect(resolveVirtualBridgeUrl("#section", base, 18000)?.isLocal).toBe(false);
  });

  it("compiles dashboard HTML with inlined CSS/PNG/JS and proxies fetch, SSE, and WebSocket", async () => {
    const demo = new ExperimentDashboardServer({ port: 0, sseIntervalMs: 50 });
    const port = await demo.start();
    const viewer = new PortalWebViewerService({
      isBlockedPort: (p) => p === 18765,
    });

    try {
      // 1. HTML snapshot bundling
      const snap = await viewer.openPage(port, "/report/");
      expect(snap.status).toBe(200);
      expect(snap.title).toBe("Paseo Portal — 实验对比面板");
      expect(snap.virtualUrl).toBe(`http://127.0.0.1:${port}/report/`);
      expect(snap.html).toContain("window.__portalBridgeInstalled = true");
      expect(snap.html).toContain("<style>");
      expect(snap.html).toContain("data:image/png;base64,");
      expect(snap.html).toContain("/* portal-inlined:/report/app.js */");
      expect(snap.html).not.toMatch(/<!doctype/i);
      expect(snap.html).not.toContain('src="./app.js"');
      expect(snap.html).not.toContain('href="./styles.css"');
      expect(snap.html).not.toContain('src="./logo.png"');

      // 2. Proxy fetch (GET JSON)
      const fetched = await viewer.proxyFetch({
        port,
        path: "/api/experiments",
        method: "GET",
        headers: {},
      });
      expect(fetched.status).toBe(200);
      expect(fetched.truncated).toBe(false);
      const parsed = JSON.parse(Buffer.from(fetched.bodyBase64, "base64").toString("utf8")) as {
        experiments: Array<{ id: string }>;
      };
      expect(parsed.experiments.length).toBeGreaterThan(0);

      // 3. Streaming SSE
      const sseEvents: WebSseEvent[] = [];
      const sseCtrl = new AbortController();
      const stopSse = viewer.subscribeSse(
        port,
        "/api/events",
        (ev) => sseEvents.push(ev),
        sseCtrl.signal,
      );
      await waitFor(() => sseEvents.some((e) => e.kind === "event"), 5_000);
      expect(sseEvents[0]?.kind).toBe("open");
      const dataEv = sseEvents.find((e) => e.kind === "event");
      expect(dataEv?.data).toBeTruthy();
      sseCtrl.abort();
      stopSse();

      // 4. Bidirectional WebSocket (subprotocol + text + binary + clean close)
      const wsEvents: WebWsServerEvent[] = [];
      const wsCtrl = new AbortController();
      const sessionId = "ws_test_1";
      const stopWs = viewer.subscribeWs(
        { sessionId, port, path: "/ws", protocols: ["portal-demo.v1"] },
        (ev) => wsEvents.push(ev),
        wsCtrl.signal,
      );
      await waitFor(() => wsEvents.some((e) => e.kind === "open"), 5_000);
      expect(wsEvents.find((e) => e.kind === "open")?.protocol).toBe("portal-demo.v1");

      const sentText = viewer.sendWs({
        sessionId,
        isBinary: false,
        data: JSON.stringify({ msg: "hello-viewer" }),
      });
      expect(sentText).toBe(true);
      await waitFor(
        () => wsEvents.some((e) => e.kind === "message" && !e.isBinary && e.data?.includes("hello-viewer")),
        5_000,
      );

      const sampleBin = Buffer.from([1, 2, 3, 4, 250, 255]);
      const sentBin = viewer.sendWs({
        sessionId,
        isBinary: true,
        data: sampleBin.toString("base64"),
      });
      expect(sentBin).toBe(true);
      await waitFor(
        () =>
          wsEvents.some(
            (e) =>
              e.kind === "message" &&
              e.isBinary === true &&
              e.data === sampleBin.toString("base64"),
          ),
        5_000,
      );

      expect(viewer.closeWs({ sessionId, code: 1000, reason: "done" })).toBe(true);
      stopWs();
      wsCtrl.abort();
    } finally {
      viewer.stop();
      await demo.stop();
    }
  });

  it("enforces blocked ports, rejects CRLF paths, handles redirects & JSON/image snapshots, and handles POST bodies", async () => {
    const server: Server = createServer((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/final?ok=1" });
        res.end();
        return;
      }
      if (req.url === "/final?ok=1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/echo" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          res.writeHead(200, { "Content-Type": "application/octet-stream" });
          res.end(Buffer.concat(chunks));
        });
        return;
      }
      if (req.url === "/ext-html") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(
          `<!doctype html><html><head><title>Ext</title><meta http-equiv="Content-Security-Policy" content="default-src 'self'"><script src="https://cdn.example.com/lib.js"></script></head><body>Hi</body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const viewer = new PortalWebViewerService({
      isBlockedPort: (p) => p === 18765,
    });

    try {
      await expect(viewer.openPage(18765, "/")).rejects.toThrow(/reserved/i);
      await expect(viewer.proxyFetch({ port, path: "/a\r\nb", method: "GET", headers: {} })).rejects.toThrow(
        /control characters/i,
      );
      expect(() => validateLoopbackPath("//evil.example.com/x")).toThrow(/protocol-relative/i);

      const redirected = await viewer.openPage(port, "/redirect");
      expect(redirected.path).toBe("/final?ok=1");
      expect(redirected.html).toContain("&quot;ok&quot;: true");

      const extSnap = await viewer.openPage(port, "/ext-html");
      expect(extSnap.csp.resourceDomains).toContain("https://cdn.example.com/");
      expect(extSnap.html).not.toMatch(/http-equiv="Content-Security-Policy"/i);

      const payload = Buffer.from([10, 20, 30, 40]).toString("base64");
      const echoed = await viewer.proxyFetch({
        port,
        path: "/echo",
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        bodyBase64: payload,
      });
      expect(echoed.status).toBe(200);
      expect(echoed.bodyBase64).toBe(payload);

      const bridgeScript = buildVirtualBrowserBridgeScript({
        port,
        path: "/",
        origin: `http://127.0.0.1:${port}`,
        virtualUrl: `http://127.0.0.1:${port}/`,
      });
      expect(bridgeScript).not.toContain("</script");
    } finally {
      viewer.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

async function waitFor(fn: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out after ${timeoutMs}ms`);
}
