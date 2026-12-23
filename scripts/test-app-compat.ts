import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { PortalService } from "../server/portal-service.js";
import { MemoryPortalStorage } from "../server/storage.js";
import { SafeLogger } from "../server/redact.js";

const RELAY_ENDPOINT = process.env.PASEO_PORTAL_RELAY_ENDPOINT ?? "relay.paseo.sh:443";
const RELAY_USE_TLS = process.env.PASEO_PORTAL_RELAY_TLS !== "0";
const VENV_DIR = process.env.PORTAL_COMPAT_VENV ?? "/tmp/paseo-portal-compat-venv";

interface AppCompatResult {
  app: string;
  version: string;
  status: "PASS" | "FAIL" | "SKIPPED";
  checks: string[];
  limitations: string[];
  error?: string;
}

async function getFreePort(): Promise<number> {
  const s = createServer();
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  const addr = s.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((r) => s.close(() => r()));
  return port;
}

async function waitHttp(url: string, timeoutMs = 25_000): Promise<Response> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return res;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Timed out waiting for ${url}`);
}

async function waitFor(fn: () => boolean, timeoutMs = 20_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("Timed out waiting for Relay ready");
}

function killProc(proc: ChildProcess | null): Promise<void> {
  if (!proc || proc.killed || proc.exitCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { proc.kill("SIGKILL"); } catch {}
      resolve();
    }, 3_000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try { proc.kill("SIGTERM"); } catch { resolve(); }
  });
}

async function execVersion(bin: string, args: string[]): Promise<string> {
  return await new Promise((resolve) => {
    const p = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.on("data", (c) => (out += c.toString()));
    p.stderr.on("data", (c) => (out += c.toString()));
    p.on("close", () => {
      const lines = out.trim().split("\n").map((l) => l.trim()).filter(Boolean);
      resolve(lines[lines.length - 1] || "unknown");
    });
    p.on("error", () => resolve("unavailable"));
  });
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "paseo-portal-compat-"));
  const results: AppCompatResult[] = [];
  const logger = new SafeLogger({ sink: () => {} });
  const remote = new PortalService({
    storage: new MemoryPortalStorage(),
    logger,
    hostLabel: "compat-linux",
    defaultRelayEndpoint: RELAY_ENDPOINT,
    defaultRelayUseTls: RELAY_USE_TLS,
  });
  const client = new PortalService({
    storage: new MemoryPortalStorage(),
    logger,
    hostLabel: "compat-client",
    defaultRelayEndpoint: RELAY_ENDPOINT,
    defaultRelayUseTls: RELAY_USE_TLS,
  });

  try {
    await remote.start();
    await client.start();
    const offer = remote.createPairingOffer({ label: "Compat Client" });
    await waitFor(() => remote.getState().sharing.relayStatus === "ready");
    const paired = await client.addPairedHost(offer.pairingCode);
    await waitFor(() => client.getState().pairedHosts[0]?.status === "connected");

    const openViaRelay = async (port: number, label: string, path = "/") => {
      remote.authorizeService({ port, label, defaultPath: path });
      const fwd = await client.openForward({ hostRefId: paired.host.id, remotePort: port, path, name: label });
      const token = client.getForwardAccessTokenForTesting(fwd.forward.id)!;
      return {
        id: fwd.forward.id,
        localPort: fwd.forward.actualLocalPort!,
        baseUrl: `http://127.0.0.1:${fwd.forward.actualLocalPort}`,
        token,
        headers: { "X-Paseo-Portal-Token": token },
      };
    };

    // 1. JupyterLab
    {
      const version = await execVersion("jupyter-lab", ["--version"]);
      let proc: ChildProcess | null = null;
      let fwdId: string | null = null;
      try {
        const port = await getFreePort();
        const jToken = "portalcompat1234";
        const jCfgDir = join(tmpRoot, "jcfg");
        mkdirSync(jCfgDir, { recursive: true });
        proc = spawn(
          "jupyter-lab",
          [
            "--no-browser",
            "--ip=127.0.0.1",
            `--port=${port}`,
            `--ServerApp.token=${jToken}`,
            "--ServerApp.base_url=/",
            "--ServerApp.disable_check_xsrf=False",
            `--ServerApp.root_dir=${tmpRoot}`,
            `--ServerApp.preferred_dir=${tmpRoot}`,
          ],
          {
            stdio: "ignore",
            env: { ...process.env, JUPYTER_CONFIG_DIR: jCfgDir },
          },
        );
        await waitHttp(`http://127.0.0.1:${port}/api/status?token=${jToken}`);
        const tun = await openViaRelay(port, "JupyterLab", `/lab?token=${jToken}`);
        fwdId = tun.id;
        const checks: string[] = [];

        const htmlRes = await fetch(`${tun.baseUrl}/lab?token=${jToken}`, { headers: tun.headers });
        if (htmlRes.status !== 200) throw new Error(`HTML status ${htmlRes.status}`);
        const html = await htmlRes.text();
        if (!html.includes("jupyter") && !html.includes("JupyterLab")) throw new Error("Unexpected Jupyter HTML");
        const setCookie = htmlRes.headers.get("set-cookie") ?? "";
        const xsrfMatch = /_xsrf=([^;]+)/.exec(setCookie);
        const cookieHdr = setCookie ? setCookie.split(",").map((c) => c.trim().split(";")[0]).join("; ") : "";
        checks.push("GET /lab HTML 200");

        const statusRes = await fetch(`${tun.baseUrl}/api/status?token=${jToken}`, { headers: tun.headers });
        if (statusRes.status !== 200) throw new Error(`api/status ${statusRes.status}`);
        checks.push("GET /api/status 200");

        const postHeaders: Record<string, string> = {
          ...tun.headers,
          "Content-Type": "application/json",
          Authorization: `token ${jToken}`,
          Origin: tun.baseUrl,
        };
        if (cookieHdr) postHeaders.Cookie = cookieHdr;
        if (xsrfMatch) postHeaders["X-XSRFToken"] = xsrfMatch[1];

        const kRes = await fetch(`${tun.baseUrl}/api/kernels`, {
          method: "POST",
          headers: postHeaders,
          body: JSON.stringify({ name: "python3" }),
        });
        if (kRes.status !== 201) throw new Error(`POST /api/kernels status ${kRes.status}`);
        const kernel = (await kRes.json()) as { id: string };
        checks.push(`POST /api/kernels created (${kernel.id.slice(0, 8)})`);

        const ws = new WebSocket(
          `ws://127.0.0.1:${tun.localPort}/api/kernels/${kernel.id}/channels?token=${jToken}`,
          { headers: { ...tun.headers, Origin: tun.baseUrl, ...(cookieHdr ? { Cookie: cookieHdr } : {}) } },
        );
        await once(ws, "open");
        const execResult = await new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Kernel execute timeout")), 15_000);
          ws.on("message", (raw) => {
            const msg = JSON.parse(raw.toString("utf8")) as {
              msg_type?: string;
              content?: { text?: string; data?: { "text/plain"?: string } };
            };
            if (msg.msg_type === "execute_result" && msg.content?.data?.["text/plain"]) {
              clearTimeout(timer);
              resolve(msg.content.data["text/plain"]);
            }
          });
          ws.send(
            JSON.stringify({
              header: { msg_id: "portal_1", username: "user", session: "sess_1", msg_type: "execute_request", version: "5.3" },
              parent_header: {},
              metadata: {},
              content: { code: "1 + 1", silent: false, store_history: true, user_expressions: {}, allow_stdin: false },
              channel: "shell",
            }),
          );
        });
        ws.close(1000, "done");
        if (execResult.trim() !== "2") throw new Error(`Unexpected kernel result: ${execResult}`);
        checks.push("WS /api/kernels/<id>/channels executed `1 + 1` -> `2`");

        results.push({
          app: "JupyterLab",
          version,
          status: "PASS",
          checks,
          limitations: ["First cold bundle load is larger over Relay; token auth query must be kept on initial open URL or entered once."],
        });
      } catch (err) {
        results.push({
          app: "JupyterLab",
          version,
          status: "FAIL",
          checks: [],
          limitations: [],
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (fwdId) await client.stopForward(fwdId);
        await killProc(proc);
      }
    }

    // 2. Vite Dev Server + HMR WebSocket
    {
      let proc: ChildProcess | null = null;
      let fwdId: string | null = null;
      const viteDir = join(tmpRoot, "vite-app");
      mkdirSync(viteDir, { recursive: true });
      writeFileSync(join(viteDir, "index.html"), '<!doctype html><html><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>');
      writeFileSync(join(viteDir, "main.js"), 'export const value = "v1"; document.getElementById("app").textContent = value;\n');
      const viteBin = join(process.cwd(), "node_modules", ".bin", "vite");
      const version = await execVersion(viteBin, ["--version"]);
      try {
        const port = await getFreePort();
        proc = spawn(viteBin, ["--host", "127.0.0.1", "--port", String(port), "--strictPort"], {
          cwd: viteDir,
          stdio: "ignore",
        });
        await waitHttp(`http://127.0.0.1:${port}/`);
        const tun = await openViaRelay(port, "Vite HMR", "/");
        fwdId = tun.id;
        const checks: string[] = [];

        const htmlRes = await fetch(`${tun.baseUrl}/`, { headers: tun.headers });
        if (htmlRes.status !== 200) throw new Error(`Vite HTML ${htmlRes.status}`);
        checks.push("GET / HTML 200");

        const modRes = await fetch(`${tun.baseUrl}/main.js`, { headers: tun.headers });
        if (modRes.status !== 200) throw new Error(`Vite main.js ${modRes.status}`);
        checks.push("GET /main.js ESM 200");

        const clientRes = await fetch(`${tun.baseUrl}/@vite/client`, { headers: tun.headers });
        const clientCode = await clientRes.text();
        const wsTokenMatch = /wsToken\s*=\s*"([^"]+)"/.exec(clientCode);
        const wsPath = wsTokenMatch ? `/?token=${encodeURIComponent(wsTokenMatch[1])}` : "/";

        const ws = new WebSocket(`ws://127.0.0.1:${tun.localPort}${wsPath}`, "vite-hmr", {
          headers: { ...tun.headers, Origin: tun.baseUrl },
        });
        await once(ws, "open");
        if (ws.protocol !== "vite-hmr") throw new Error(`Expected vite-hmr protocol, got ${ws.protocol}`);
        checks.push("WS subprotocol vite-hmr negotiated");

        const hmrPromise = new Promise<string>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("Vite HMR update timeout")), 10_000);
          ws.on("message", (raw) => {
            const text = raw.toString("utf8");
            if (text.includes("update") || text.includes("full-reload")) {
              clearTimeout(timer);
              resolve(text);
            }
          });
        });
        await new Promise((r) => setTimeout(r, 400));
        writeFileSync(join(viteDir, "main.js"), 'export const value = "v2"; document.getElementById("app").textContent = value;\n');
        const hmrMsg = await hmrPromise;
        ws.close(1000, "done");
        checks.push(`WS HMR triggered (${JSON.parse(hmrMsg).type})`);

        results.push({
          app: "Vite",
          version,
          status: "PASS",
          checks,
          limitations: ["Works cleanly when forwarded at root origin (`http://127.0.0.1:<port>/`); subpath mounting requires Vite `base` config."],
        });
      } catch (err) {
        results.push({
          app: "Vite",
          version,
          status: "FAIL",
          checks: [],
          limitations: [],
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (fwdId) await client.stopForward(fwdId);
        await killProc(proc);
      }
    }

    // 3. Streamlit (from disposable venv if installed)
    const streamlitBin = join(VENV_DIR, "bin", "streamlit");
    if (existsSync(streamlitBin)) {
      const version = await execVersion(streamlitBin, ["--version"]);
      let proc: ChildProcess | null = null;
      let fwdId: string | null = null;
      const appFile = join(tmpRoot, "st_app.py");
      writeFileSync(appFile, 'import streamlit as st\nst.title("Portal Streamlit Test")\nst.write("ok=42")\n');
      try {
        const port = await getFreePort();
        proc = spawn(
          streamlitBin,
          [
            "run",
            appFile,
            "--server.address=127.0.0.1",
            `--server.port=${port}`,
            "--server.headless=true",
            "--browser.gatherUsageStats=false",
          ],
          { stdio: "ignore" },
        );
        await waitHttp(`http://127.0.0.1:${port}/_stcore/health`);
        const tun = await openViaRelay(port, "Streamlit", "/");
        fwdId = tun.id;
        const checks: string[] = [];

        const health = await fetch(`${tun.baseUrl}/_stcore/health`, { headers: tun.headers });
        if (health.status !== 200) throw new Error(`health ${health.status}`);
        checks.push("GET /_stcore/health 200");

        const htmlRes = await fetch(`${tun.baseUrl}/`, { headers: tun.headers });
        if (htmlRes.status !== 200) throw new Error(`HTML ${htmlRes.status}`);
        checks.push("GET / SPA HTML 200");

        const ws = new WebSocket(`ws://127.0.0.1:${tun.localPort}/_stcore/stream`, {
          headers: { ...tun.headers, Origin: tun.baseUrl },
        });
        await once(ws, "open");
        checks.push("WS /_stcore/stream connected");
        ws.close(1000, "done");

        results.push({
          app: "Streamlit",
          version,
          status: "PASS",
          checks,
          limitations: ["Requires root origin mapping or matching `--server.baseUrlPath`; initial JS bundle is large over Relay."],
        });
      } catch (err) {
        results.push({
          app: "Streamlit",
          version,
          status: "FAIL",
          checks: [],
          limitations: [],
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (fwdId) await client.stopForward(fwdId);
        await killProc(proc);
      }
    } else {
      results.push({
        app: "Streamlit",
        version: "not-installed",
        status: "SKIPPED",
        checks: [],
        limitations: [`Install streamlit into ${VENV_DIR} to run this check.`],
      });
    }

    // 4. TensorBoard (from disposable venv if installed)
    const tbBin = join(VENV_DIR, "bin", "tensorboard");
    if (existsSync(tbBin)) {
      const version = await execVersion(tbBin, ["--version"]);
      const logDir = join(tmpRoot, "tb-logs");
      mkdirSync(logDir, { recursive: true });
      let proc: ChildProcess | null = null;
      let fwdId: string | null = null;
      try {
        const port = await getFreePort();
        proc = spawn(
          tbBin,
          ["--logdir", logDir, "--host", "127.0.0.1", "--port", String(port)],
          { stdio: "ignore" },
        );
        await waitHttp(`http://127.0.0.1:${port}/data/runs`, 30_000);
        const tun = await openViaRelay(port, "TensorBoard", "/");
        fwdId = tun.id;
        const checks: string[] = [];

        const htmlRes = await fetch(`${tun.baseUrl}/`, { headers: tun.headers });
        if (htmlRes.status !== 200) throw new Error(`HTML ${htmlRes.status}`);
        checks.push("GET / SPA HTML 200");

        const runsRes = await fetch(`${tun.baseUrl}/data/runs`, { headers: tun.headers });
        if (runsRes.status !== 200) throw new Error(`/data/runs ${runsRes.status}`);
        checks.push(`GET /data/runs 200 (${await runsRes.text()})`);

        const tagsRes = await fetch(`${tun.baseUrl}/data/plugin/scalars/tags`, { headers: tun.headers });
        if (tagsRes.status !== 200) throw new Error(`/data/plugin/scalars/tags ${tagsRes.status}`);
        checks.push("GET /data/plugin/scalars/tags 200");

        results.push({
          app: "TensorBoard",
          version,
          status: "PASS",
          checks,
          limitations: ["Tested with empty synthetic logdir; large scalar event files benefit from gzip & local browser cache."],
        });
      } catch (err) {
        results.push({
          app: "TensorBoard",
          version,
          status: "FAIL",
          checks: [],
          limitations: [],
          error: err instanceof Error ? err.message : String(err),
        });
      } finally {
        if (fwdId) await client.stopForward(fwdId);
        await killProc(proc);
      }
    } else {
      results.push({
        app: "TensorBoard",
        version: "not-installed",
        status: "SKIPPED",
        checks: [],
        limitations: [`Install tensorboard into ${VENV_DIR} to run this check.`],
      });
    }

    mkdirSync(join(process.cwd(), "docs", "artifacts"), { recursive: true });
    const outPath = join(process.cwd(), "docs", "artifacts", "compat-results.json");
    writeFileSync(
      outPath,
      `${JSON.stringify({ executedAt: new Date().toISOString(), relayEndpoint: RELAY_ENDPOINT, results }, null, 2)}\n`,
      "utf8",
    );
    console.log(JSON.stringify(results, null, 2));
    if (results.some((r) => r.status === "FAIL")) {
      process.exitCode = 1;
    }
  } finally {
    await client.stop();
    await remote.stop();
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
