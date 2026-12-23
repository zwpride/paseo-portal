import { chmodSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PortalService } from "../server/portal-service.js";
import { classifyService, normalizeProcessName } from "../server/port-scanner.js";
import { SafeLogger } from "../server/redact.js";
import { FilePortalStorage } from "../server/storage.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function rawRequest(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

describe("v1.0.0 server hardening", () => {
  it("handles PNA CORS preflight, rejects untrusted origin, updates settings, rejects invalid/malformed/oversized JSON, and shuts down cleanly", async () => {
    const dir = createTempDir("portal-v1-ctrl-");
    const configPath = join(dir, "portal", "config.json");
    const storage = new FilePortalStorage(configPath);
    const service = new PortalService({
      storage,
      logger: new SafeLogger({ debug: false }),
      hostLabel: "mac-v1",
      paseoServerId: "srv_mac_v1",
      enableRelay: false,
      enableDirect: false,
      enableLocalController: true,
      localControllerPort: 0,
      portScanIntervalMs: 0,
    });

    await service.start();
    const port = service.localControllerPort!;
    expect(port).toBeGreaterThan(0);
    expect(service.getState().version).toBe("0.4.0");

    try {
      // 1. PNA CORS preflight from https://app.paseo.sh
      const preflight = await rawRequest(port, "OPTIONS", "/portal-local/v1/settings/update", {
        Origin: "https://app.paseo.sh",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Content-Type, X-Paseo-Portal-Local",
        "Access-Control-Request-Private-Network": "true",
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers["access-control-allow-origin"]).toBe("https://app.paseo.sh");
      expect(preflight.headers["access-control-allow-private-network"]).toBe("true");

      // 2. Rejected untrusted Origin returns 403 without PNA header
      const rejected = await rawRequest(port, "OPTIONS", "/portal-local/v1/state", {
        Origin: "https://evil.example",
        "Access-Control-Request-Private-Network": "true",
      });
      expect(rejected.status).toBe(403);
      expect(rejected.headers["access-control-allow-private-network"]).toBeUndefined();

      // 3. POST /portal-local/v1/settings/update persists and returns updated state
      const updateRes = await rawRequest(
        port,
        "POST",
        "/portal-local/v1/settings/update",
        {
          Origin: "https://app.paseo.sh",
          "Content-Type": "application/json",
          "X-Paseo-Portal-Local": "1",
        },
        JSON.stringify({
          autoForwardNewPorts: true,
          notifyOnNewPort: false,
          defaultAutoOpen: false,
        }),
      );
      expect(updateRes.status).toBe(200);
      expect(updateRes.headers["access-control-allow-private-network"]).toBe("true");
      const updatedState = JSON.parse(updateRes.body) as {
        version: string;
        settings: {
          autoForwardNewPorts: boolean;
          notifyOnNewPort: boolean;
          defaultAutoOpen: boolean;
        };
      };
      expect(updatedState.version).toBe("0.4.0");
      expect(updatedState.settings.autoForwardNewPorts).toBe(true);
      expect(updatedState.settings.notifyOnNewPort).toBe(false);
      expect(updatedState.settings.defaultAutoOpen).toBe(false);

      const reloaded = storage.load();
      expect(reloaded.settings?.autoForwardNewPorts).toBe(true);
      expect(reloaded.settings?.notifyOnNewPort).toBe(false);
      expect(reloaded.settings?.defaultAutoOpen).toBe(false);

      // 4. Invalid Zod payload returns 400 cleanly
      const invalidRes = await rawRequest(
        port,
        "POST",
        "/portal-local/v1/settings/update",
        {
          "Content-Type": "application/json",
          "X-Paseo-Portal-Local": "1",
        },
        JSON.stringify({ relayUseTls: "yes", relayEndpoint: "" }),
      );
      expect(invalidRes.status).toBe(400);
      expect(JSON.parse(invalidRes.body).error).toBeTruthy();

      // 5. Malformed JSON body returns 400 cleanly
      const malformedRes = await rawRequest(
        port,
        "POST",
        "/portal-local/v1/settings/update",
        {
          "Content-Type": "application/json",
          "X-Paseo-Portal-Local": "1",
        },
        "{not-valid-json",
      );
      expect(malformedRes.status).toBe(400);
      expect(JSON.parse(malformedRes.body).error).toBe("Invalid JSON body");

      // 6. Oversized body (> 512 KiB) returns 400 cleanly without socket hang
      const hugePayload = JSON.stringify({ relayEndpoint: "a".repeat(520 * 1024) });
      const oversizedRes = await rawRequest(
        port,
        "POST",
        "/portal-local/v1/settings/update",
        {
          "Content-Type": "application/json",
          "X-Paseo-Portal-Local": "1",
        },
        hugePayload,
      );
      expect(oversizedRes.status).toBe(400);
      expect(JSON.parse(oversizedRes.body).error).toContain("too large");

      // 7. Active WS client is closed cleanly on stop(), and concurrent/double stop() is safe
      const ws = new WebSocket(`ws://127.0.0.1:${port}/portal-local/v1/rpc-bridge?hostRefId=h_test`);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const wsClosed = new Promise<void>((resolve) => {
        ws.once("close", () => resolve());
      });
      await Promise.all([service.stop(), service.stop()]);
      await wsClosed;
      expect(ws.readyState).toBe(WebSocket.CLOSED);
    } finally {
      await service.stop();
    }
  });

  it("saves atomically with 0o600/0o700 permissions, leaves no .tmp files, and recovers from corrupted JSON safely", () => {
    const dir = createTempDir("portal-v1-storage-");
    const portalDir = join(dir, "portal");
    const configPath = join(portalDir, "config.json");
    const storage = new FilePortalStorage(configPath);

    storage.save({
      version: 1,
      hostId: "portal_test123",
      sharingEnabled: true,
      autoPairingToken: "ptok_super_secret_value_1234567890",
    });

    const files = readdirSync(portalDir);
    expect(files).toEqual(["config.json"]);
    if (process.platform !== "win32") {
      expect(statSync(portalDir).mode & 0o777).toBe(0o700);
      expect(statSync(configPath).mode & 0o777).toBe(0o600);
    }

    const loaded = storage.load();
    expect(loaded.hostId).toBe("portal_test123");
    expect(loaded.sharingEnabled).toBe(true);
    expect(loaded.autoPairingToken).toBe("ptok_super_secret_value_1234567890");

    // Corrupt config containing secret-looking text -> safe default, no throw, no secret leaked in logs
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const leakedSecret = "ptok_SHOULD_NEVER_APPEAR_IN_LOGS_999999";
    writeFileSync(configPath, `{"autoPairingToken":"${leakedSecret}", broken`, "utf8");
    chmodSync(configPath, 0o600);

    const recovered = storage.load();
    expect(recovered).toEqual({ version: 1 });
    const logged = warnSpy.mock.calls.flat().join(" ");
    expect(logged).not.toContain(leakedSecret);
    expect(logged).toContain("safe default");
  });

  it("normalizes Linux thread comm names and detects VS Code Web / code-server accurately", () => {
    expect(normalizeProcessName("node-MainThread")).toBe("node");
    expect(normalizeProcessName("python3-WorkerThread")).toBe("python3");
    expect(normalizeProcessName("deno-IOThread")).toBe("deno");
    expect(normalizeProcessName("python3.12")).toBe("python3.12");
    expect(normalizeProcessName("MainThread")).toBe("MainThread");

    expect(
      classifyService({
        port: 8000,
        pid: 123,
        processName: "node-MainThread",
        commandLine: "/usr/bin/node /usr/local/vscode/out/node/entry --port 8000",
        cwd: "/home/user",
      }),
    ).toEqual({
      label: "VS Code Web",
      defaultPath: "/",
      framework: "vscode-web",
    });

    expect(
      classifyService({
        port: 8080,
        pid: 124,
        processName: "node",
        commandLine: "code-server --bind-addr 127.0.0.1:8080",
        cwd: "/workspace",
      }).label,
    ).toBe("VS Code Web");

    expect(
      classifyService({
        port: 8081,
        pid: 125,
        processName: "node",
        commandLine: "code serve-web --host 127.0.0.1 --port 8081",
        cwd: "/workspace",
      }).label,
    ).toBe("VS Code Web");

    expect(
      classifyService({
        port: 3000,
        pid: 126,
        processName: "node",
        commandLine: "/opt/openvscode-server/bin/openvscode-server --port 3000",
        cwd: "/workspace",
      }).label,
    ).toBe("VS Code Web");

    // Normalized fallback label uses "node", not "node-MainThread"
    expect(
      classifyService({
        port: 4000,
        pid: 127,
        processName: "node-MainThread",
        commandLine: "node server.js",
        cwd: "/srv/my-app",
      }),
    ).toEqual({
      label: "node (my-app)",
      defaultPath: "/",
    });

    // Directory name alone must not trigger VS Code Web classification
    expect(
      classifyService({
        port: 4001,
        pid: 128,
        processName: "python3.12",
        commandLine: "python3.12 app.py",
        cwd: "/srv/serve-web-demo",
      }),
    ).toEqual({
      label: "python3.12 (serve-web-demo)",
      defaultPath: "/",
    });
  });
});
