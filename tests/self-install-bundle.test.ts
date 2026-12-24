import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import {
  PeerInstallError,
  buildPosixInstallScript,
  chunkBase64AckChunks,
  chunkBase64Args,
  chunkBase64Lines,
  classifyLocalClientCandidates,
  detectClientPlatform,
  encodeUtf8Base64,
  installPortalToPeerHost,
} from "../client/peer-installer.js";
import { buildSelfInstallBundle } from "../scripts/build-self-bundle.js";

const root = resolve(import.meta.dirname, "..");

function createFakeOwnerSocketServer(socketPath: string): Promise<{
  close: () => Promise<void>;
  getInstalledPath: () => string | null;
}> {
  let installedPath: string | null = null;
  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const encodeServerTextFrame = (text: string): Buffer => {
    const payload = Buffer.from(text, "utf8");
    if (payload.length < 126) {
      return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
    }
    const hdr = Buffer.alloc(4);
    hdr[0] = 0x81;
    hdr[1] = 126;
    hdr.writeUInt16BE(payload.length, 2);
    return Buffer.concat([hdr, payload]);
  };

  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = createHash("sha1")
      .update(`${String(key)}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const data = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);
        if (mask) {
          for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
        }
        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode !== 0x1) continue;
        const msg = JSON.parse(data.toString("utf8")) as {
          type?: string;
          message?: { type?: string; requestId?: string; path?: string; id?: string };
        };
        if (msg.type === "hello") {
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                type: "session",
                message: { type: "status", payload: { serverId: "srv_test_mac" } },
              }),
            ),
          );
        } else if (
          msg.type === "session" &&
          msg.message?.type === "daemon.config.reload.request"
        ) {
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                type: "session",
                message: {
                  type: "daemon.config.reload.response",
                  payload: { requestId: msg.message.requestId, appliedPaths: ["pluginsEnabled"] },
                },
              }),
            ),
          );
        } else if (
          msg.type === "session" &&
          msg.message?.type === "plugin.directory.install.request"
        ) {
          installedPath = msg.message.path ?? null;
          socket.write(
            encodeServerTextFrame(
              JSON.stringify({
                type: "session",
                message: {
                  type: "plugin.directory.install.response",
                  payload: {
                    requestId: msg.message.requestId,
                    plugin: { id: msg.message.id ?? "paseo-portal", status: "running" },
                  },
                },
              }),
            ),
          );
        }
      }
    });
  });

  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(socketPath, () => {
      resolvePromise({
        getInstalledPath: () => installedPath,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

describe("self-install bundle & bidirectional peer installer (v0.4.1)", () => {
  it("builds an unminified zero-node_modules assets/self-install.tar.gz under 260 KB that compiles under Paseo rules", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "paseo-portal-build-"));
    const extracted = mkdtempSync(join(tmpdir(), "paseo-portal-extract-"));
    const extractedCommitted = mkdtempSync(join(tmpdir(), "paseo-portal-committed-"));
    try {
      const outPath = join(workDir, "self-install.tar.gz");
      const outPath2 = join(workDir, "self-install-2.tar.gz");
      const { byteLength } = await buildSelfInstallBundle({ outPath });
      const second = await buildSelfInstallBundle({ outPath: outPath2 });
      expect(existsSync(outPath)).toBe(true);
      expect(byteLength).toBeGreaterThan(10_000);
      expect(byteLength).toBeLessThan(260 * 1024);
      // Determinism: consecutive builds must emit identical bytes.
      expect(createHash("sha256").update(readFileSync(outPath)).digest("hex")).toBe(
        createHash("sha256").update(readFileSync(outPath2)).digest("hex"),
      );
      expect(second.byteLength).toBe(byteLength);

      const assertValidExtracted = (dir: string) => {
        expect(existsSync(join(dir, "node_modules"))).toBe(false);
        expect(existsSync(join(dir, "README.md"))).toBe(false);
        expect(existsSync(join(dir, "index.client.tsx"))).toBe(true);
        expect(existsSync(join(dir, "index.server.ts"))).toBe(true);
        expect(existsSync(join(dir, "assets", "icon.png"))).toBe(true);

        const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
          version: string;
        };
        expect(pkg.version).toBe("0.4.1");

        const manifest = JSON.parse(readFileSync(join(dir, "paseo-plugin.json"), "utf8")) as {
          id?: string;
          icon?: string;
          media?: string[];
          translations?: Record<string, { media?: string[] }>;
          requirements?: { paseo?: string };
          build?: unknown[];
        };
        // Paseo's PluginManifestSchema rejects `build: []` (`min(1)`), so pre-bundled manifests must omit `build`.
        expect("build" in manifest).toBe(false);
        expect(manifest.build).toBeUndefined();
        expect(manifest.id).toBe("paseo-portal");
        expect(manifest.icon).toMatch(/\.png$/i);
        expect(manifest.requirements?.paseo).toBe(">=0.22.0");

        // Self-install archives omit screenshots, so no dangling `media` entries may remain.
        expect("media" in manifest).toBe(false);
        for (const [locale, entry] of Object.entries(manifest.translations ?? {})) {
          expect("media" in entry, `self-bundle translations.${locale} must omit media`).toBe(false);
        }
        for (const mediaPath of [
          ...(manifest.media ?? []),
          ...Object.values(manifest.translations ?? {}).flatMap((entry) => entry.media ?? []),
        ]) {
          expect(existsSync(join(dir, mediaPath)), `missing media asset ${mediaPath}`).toBe(true);
        }
      };

      execFileSync("tar", ["-xzf", outPath, "-C", extracted]);
      assertValidExtracted(extracted);

      // Verify committed assets/self-install.tar.gz exists, fits limit, and has no dangling media.
      const committedPath = join(root, "assets", "self-install.tar.gz");
      expect(existsSync(committedPath)).toBe(true);
      expect(statSync(committedPath).size).toBeLessThan(260 * 1024);
      execFileSync("tar", ["-xzf", committedPath, "-C", extractedCommitted]);
      assertValidExtracted(extractedCommitted);

      // Compile extracted self-contained files exactly like Paseo's compiler-build.js (format: cjs)
      const [clientCompile, serverCompile] = await Promise.all([
        build({
          entryPoints: [join(extracted, "index.client.tsx")],
          bundle: true,
          format: "cjs",
          platform: "neutral",
          target: "es2020",
          write: false,
          external: [
            "@getpaseo/plugin",
            "@getpaseo/plugin/*",
            "@tanstack/react-query",
            "react",
            "react/jsx-runtime",
            "react-native",
            "zod",
          ],
        }),
        build({
          entryPoints: [join(extracted, "index.server.ts")],
          bundle: true,
          format: "cjs",
          platform: "node",
          target: "node20",
          write: false,
          external: [
            "node:*",
            "@getpaseo/plugin",
            "@getpaseo/plugin/*",
            "zod",
          ],
        }),
      ]);
      expect(clientCompile.outputFiles[0].contents.byteLength).toBeGreaterThan(30_000);
      expect(serverCompile.outputFiles[0].contents.byteLength).toBeGreaterThan(30_000);
      expect(serverCompile.outputFiles[0].text).not.toContain('require("bufferutil")');
      expect(serverCompile.outputFiles[0].text).not.toContain('require("utf-8-validate")');
      expect(serverCompile.outputFiles[0].text).not.toContain("bufferUtil.mask");
      expect(serverCompile.outputFiles[0].text).not.toContain("bufferUtil.unmask");
      expect(serverCompile.outputFiles[0].text).not.toContain("optional-native-stub");
    } finally {
      rmSync(workDir, { recursive: true, force: true });
      rmSync(extracted, { recursive: true, force: true });
      rmSync(extractedCommitted, { recursive: true, force: true });
    }
  });

  it("completes Noise NK handshake and HTTP forwarding when compiled CJS runs without node:http.websocketMask", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "paseo-portal-nomask-"));
    try {
      const committedPath = join(root, "assets", "self-install.tar.gz");
      const outPath = join(workDir, "self-install.tar.gz");
      await buildSelfInstallBundle({ outPath });
      expect(existsSync(committedPath)).toBe(true);

      const extracted = join(workDir, "extracted");
      mkdirSync(extracted, { recursive: true });
      execFileSync("tar", ["-xzf", outPath, "-C", extracted]);

      const serverCompile = await build({
        entryPoints: [join(extracted, "index.server.ts")],
        bundle: true,
        format: "cjs",
        platform: "node",
        target: "node20",
        write: false,
        external: [
          "node:*",
          "@getpaseo/plugin",
          "@getpaseo/plugin/*",
          "zod",
        ],
      });
      const cjsPath = join(workDir, "server.cjs");
      writeFileSync(cjsPath, serverCompile.outputFiles[0].text, "utf8");

      const { PortalService } = await import("../server/portal-service.js");
      const { MemoryPortalStorage } = await import("../server/storage.js");
      const { SafeLogger } = await import("../server/redact.js");

      const payloadBody = JSON.stringify({
        ok: true,
        marker: "nomask-noise-handshake-verified",
        pad: "x".repeat(320),
      });
      const upstream = createServer((_req, res) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(payloadBody);
      });
      await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
      const upstreamAddr = upstream.address();
      const upstreamPort = typeof upstreamAddr === "object" && upstreamAddr ? upstreamAddr.port : 0;

      const remoteService = new PortalService({
        storage: new MemoryPortalStorage(),
        logger: new SafeLogger({ debug: false }),
        hostLabel: "remote-nomask-test",
        paseoServerId: "srv_remote_nomask",
        enableRelay: false,
        enableDirect: true,
        directBindHost: "127.0.0.1",
        enableLocalController: false,
        portScanIntervalMs: 0,
      });

      const childHome = join(workDir, "paseo-home");
      mkdirSync(childHome, { recursive: true });
      try {
        await remoteService.start();
        const remoteBundle = {
          ...remoteService.getAutoConnectBundle(),
          directEndpoints: [`127.0.0.1:${remoteService.directPort}`],
          sshTarget: null,
        };

        const childScript = `
          const http = require("node:http");
          const buf = require("node:buffer");
          delete http.websocketMask;
          delete http.websocketUnmask;
          delete buf.isUtf8;

          const bundle = JSON.parse(process.env.TEST_REMOTE_BUNDLE);
          const remotePort = Number(process.env.TEST_UPSTREAM_PORT);
          const mod = require(process.env.TEST_SERVER_CJS);
          const contribute = mod.default || mod;
          const handlers = new Map();
          const cleanup = contribute({
            handle: (def, fn) => handlers.set(def.name, fn),
            addHook: () => () => {},
          });

          (async () => {
            try {
              const getState = handlers.get("portal.state.get");
              const st = await getState({}, { paseo: {} });
              const openRes = await fetch("http://127.0.0.1:" + st.localControllerPort + "/portal-local/v1/forwards/open", {
                method: "POST",
                headers: { "Content-Type": "application/json", "X-Paseo-Portal-Local": "1" },
                body: JSON.stringify({
                  bundle,
                  remotePort,
                  path: "/",
                  name: "NoMask Test",
                  preferredLocalPort: 0,
                  visibility: "private",
                }),
              });
              const opened = await openRes.json();
              if (!openRes.ok || opened.forward?.status !== "active") {
                throw new Error("Forward failed: " + JSON.stringify(opened));
              }
              const authRes = await fetch(opened.launchUrl, { redirect: "manual" });
              const cookie = (authRes.headers.get("set-cookie") || "").split(";")[0];
              const pageRes = await fetch("http://127.0.0.1:" + opened.forward.actualLocalPort + "/", {
                headers: cookie ? { Cookie: cookie } : {},
              });
              const text = await pageRes.text();
              if (pageRes.status !== 200 || !text.includes("nomask-noise-handshake-verified")) {
                throw new Error("Unexpected response: status=" + pageRes.status + " body=" + text.slice(0, 200));
              }
              console.log("NOMASK_OK:" + opened.forward.activeTransport);
            } finally {
              if (typeof cleanup === "function") await cleanup();
            }
          })().catch((err) => {
            console.error(err);
            process.exit(1);
          });
        `;

        const childOutput = await new Promise<string>((resolve, reject) => {
          const child = spawn(process.execPath, ["-e", childScript], {
            env: {
              ...process.env,
              PASEO_HOME: childHome,
              NODE_PATH: join(root, "node_modules"),
              TEST_SERVER_CJS: cjsPath,
              TEST_REMOTE_BUNDLE: JSON.stringify(remoteBundle),
              TEST_UPSTREAM_PORT: String(upstreamPort),
            },
            stdio: ["ignore", "pipe", "pipe"],
          });
          let stdout = "";
          let stderr = "";
          const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`Timed out waiting for child process: stdout=${stdout} stderr=${stderr}`));
          }, 15_000);
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve(stdout);
            else reject(new Error(`Child exited ${code}: stdout=${stdout} stderr=${stderr}`));
          });
        });

        expect(childOutput).toContain("NOMASK_OK:direct");
      } finally {
        await remoteService.stop();
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it("executes argv install script against real /bin/sh + fake paseo CLI cleanly", () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "paseo-argv-cli-"));
    try {
      const fakeBin = join(tmpHome, "bin");
      mkdirSync(fakeBin, { recursive: true });
      const logFile = join(tmpHome, "paseo-calls.log");
      const fakePaseo = join(fakeBin, "paseo");
      const stateFile = join(tmpHome, "plugins-enabled.txt");
      writeFileSync(stateFile, "false", "utf8");
      writeFileSync(
        fakePaseo,
        `#!/bin/sh
echo "$@" >> "${logFile}"
if [ "$1" = "plugin" ] && [ "$2" = "rm" ]; then
  echo "error: unknown command 'rm'" >&2
  exit 1
fi
if [ "$1" = "daemon" ] && [ "$2" = "config" ] && [ "$3" = "get" ] && [ "$4" = "pluginsEnabled" ]; then
  val="$(cat "${stateFile}")"
  printf '{"source":"configured","path":"pluginsEnabled","set":true,"value":%s}\\n' "$val"
  exit 0
fi
if [ "$1" = "daemon" ] && [ "$2" = "config" ] && [ "$3" = "set" ] && [ "$4" = "pluginsEnabled" ]; then
  printf '%s' "$5" > "${stateFile}"
  echo "Updated pluginsEnabled=$5"
  exit 0
fi
if [ "$1" = "plugin" ] && [ "$2" = "ls" ]; then
  if [ "$3" = "paseo-portal" ]; then
    echo '[{"id":"paseo-portal","status":"running","enabled":true}]'
  else
    echo "[]"
  fi
  exit 0
fi
echo "FAKE_PASEO_OK $@"
`,
        "utf8",
      );
      chmodSync(fakePaseo, 0o755);

      const archivePath = join(root, "assets", "self-install.tar.gz");
      const archiveBytes = readFileSync(archivePath);
      const args = chunkBase64Args(archiveBytes.toString("base64"), 16_384);

      const stdout = execFileSync(
        "/bin/sh",
        ["-c", buildPosixInstallScript("argv"), "portal-setup", String(archiveBytes.byteLength), ...args],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: tmpHome,
            PASEO_HOME: join(tmpHome, ".paseo"),
            PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            PORTAL_EXIT_HOLD_SEC: "0",
          },
        },
      );

      expect(stdout).toContain("__PORTAL_INSTALL_OK__");
      expect(stdout).toContain("Enabling Paseo plugin runtime (pluginsEnabled=true)");
      expect(stdout).toContain(`Decoded archive: ${archiveBytes.byteLength} bytes`);
      expect(stdout).toContain("FAKE_PASEO_OK plugin install");
      const calls = readFileSync(logFile, "utf8");
      expect(calls).not.toContain("plugin rm");
      expect(calls).toContain("daemon config get pluginsEnabled");
      expect(calls).toContain("daemon config set pluginsEnabled true");
      expect(calls).toContain("reload");
      expect(calls).toContain(`plugin install ${join(tmpHome, ".paseo", "portal-pkg", "paseo-portal")}`);
      expect(calls).toContain("plugin ls paseo-portal --json");
      expect(
        existsSync(join(tmpHome, ".paseo", "portal-pkg", "paseo-portal", "index.server.ts")),
      ).toBe(true);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("falls back to python3 ownerEndpoint Unix socket when paseo CLI is absent", async () => {
    const tmpHome = mkdtempSync(join(tmpdir(), "paseo-sock-fallback-"));
    const paseoHome = join(tmpHome, ".paseo");
    mkdirSync(paseoHome, { recursive: true });
    const sockPath = join(tmpHome, "owner.sock");
    const fakeDaemon = await createFakeOwnerSocketServer(sockPath);
    try {
      writeFileSync(
        join(paseoHome, "paseo.pid"),
        JSON.stringify({ pid: process.pid, ownerEndpoint: sockPath }),
        "utf8",
      );

      const archivePath = join(root, "assets", "self-install.tar.gz");
      const archiveBytes = readFileSync(archivePath);
      const args = chunkBase64Args(archiveBytes.toString("base64"), 16_384);

      const stdout = await new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn(
          "/bin/sh",
          ["-c", buildPosixInstallScript("argv"), "portal-setup", String(archiveBytes.byteLength), ...args],
          {
            env: {
              HOME: tmpHome,
              PASEO_HOME: paseoHome,
              PATH: "/usr/bin:/bin",
              PORTAL_EXIT_HOLD_SEC: "0",
            },
          },
        );
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += String(d)));
        child.stderr.on("data", (d) => (err += String(d)));
        child.on("close", (code) => {
          if (code !== 0) {
            rejectPromise(new Error(`exit ${code}: ${out}\n${err}`));
          } else {
            resolvePromise(out);
          }
        });
      });

      expect(stdout).toContain("Daemon socket installed plugin status=running");
      expect(stdout).toContain("__PORTAL_INSTALL_OK__");
      expect(fakeDaemon.getInstalledPath()).toBe(
        join(paseoHome, "portal-pkg", "paseo-portal"),
      );
    } finally {
      await fakeDaemon.close();
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("executes ACKed stdin fallback script against real /bin/sh preserving base64 lines ending in 'r'", async () => {
    // Construct bytes whose base64 explicitly contains lines ending in 'r'
    let raw = Buffer.from("portal-r-test-payload-0123456789");
    for (let i = 0; i < 64; i++) {
      const candidate = Buffer.concat([raw, Buffer.from([i])]);
      const b64 = candidate.toString("base64");
      if (b64.includes("r")) {
        raw = candidate;
      }
    }
    // Wrap into a real tiny tar.gz archive in tmp so extraction succeeds end-to-end
    const tmpHome = mkdtempSync(join(tmpdir(), "paseo-stdin-ack-"));
    try {
      const srcDir = join(tmpHome, "src");
      const fakeBin = join(tmpHome, "bin");
      mkdirSync(srcDir, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      // Include content that yields 'r' in base64
      writeFileSync(join(srcDir, "payload.bin"), Buffer.concat([raw, Buffer.alloc(1200, 0x72)]));
      const tarPath = join(tmpHome, "tiny.tar.gz");
      execFileSync("tar", ["-czf", tarPath, "-C", srcDir, "."]);
      const tarBytes = readFileSync(tarPath);
      const b64 = tarBytes.toString("base64");
      expect(b64).toContain("r");

      writeFileSync(
        join(fakeBin, "paseo"),
        `#!/bin/sh\nif [ "$1" = "plugin" ] && [ "$2" = "ls" ]; then echo "[]"; fi\nexit 0\n`,
        "utf8",
      );
      chmodSync(join(fakeBin, "paseo"), 0o755);

      const chunks = chunkBase64AckChunks(b64, 384);
      const script = buildPosixInstallScript("stdin");
      expect(script).not.toContain("${line%\\r}");
      expect(script).toContain("tr -d");

      const inputLines = [
        ...chunks.map((c, idx) => `__PORTAL_CHUNK_${idx}__:${c}\r\n`),
        "__PORTAL_EOF__\r\n",
      ].join("");

      const stdout = execFileSync(
        "/bin/sh",
        ["-c", script, "portal-setup", String(tarBytes.byteLength)],
        {
          input: inputLines,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: tmpHome,
            PASEO_HOME: join(tmpHome, ".paseo"),
            PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            PORTAL_EXIT_HOLD_SEC: "0",
          },
        },
      );

      expect(stdout).toContain("__PORTAL_READY__");
      expect(stdout).toContain(`__PORTAL_ACK_${chunks.length - 1}__`);
      expect(stdout).toContain(`Decoded archive: ${tarBytes.byteLength} bytes`);
      expect(stdout).toContain("__PORTAL_INSTALL_OK__");
      expect(
        readFileSync(join(tmpHome, ".paseo", "portal-pkg", "paseo-portal", "payload.bin")).equals(
          Buffer.concat([raw, Buffer.alloc(1200, 0x72)]),
        ),
      ).toBe(true);
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("chunks base64 cleanly and classifies local MacBook vs remote Linux servers accurately", () => {
    const raw = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) & 0xff));
    const b64 = raw.toString("base64");
    const chunks = chunkBase64Lines(b64, 64, 8);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      for (const line of chunk.split("\n")) {
        expect(line.length).toBeLessThanOrEqual(64);
      }
    }
    expect(Buffer.from(chunks.join("").replace(/\s+/g, ""), "base64").equals(raw)).toBe(true);

    expect(
      detectClientPlatform("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36"),
    ).toBe("macos");
    expect(detectClientPlatform("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("windows");

    const classified = classifyLocalClientCandidates({
      clientPlatform: "macos",
      peers: [
        { serverId: "srv_cl0", label: "cl-0", samplePaths: ["/mnt/shared-storage/work"] },
        { serverId: "srv_pjlab", label: "PJLab", samplePaths: ["/home/user/projects"] },
        {
          serverId: "srv_mac",
          label: "zwpride's MacBook Pro",
          samplePaths: ["/Users/zwpride/code"],
        },
      ],
    });
    expect(classified.primary.map((p) => p.serverId)).toEqual(["srv_mac"]);
    expect(classified.others.map((p) => p.serverId)).toEqual(["srv_cl0", "srv_pjlab"]);
  });

  it("uses argv mode by default, falls back to ACKed stdin, and preserves full PeerInstallError logs", async () => {
    const sampleBundle = {
      version: "0.4.1",
      tarGzBase64: Buffer.from("fake-tar-gz-content").toString("base64"),
      byteLength: 19,
    };

    // Case 1: argv mode (no stdin writes)
    let killed1 = false;
    let capturedArgs1: string[] = [];
    const mockClient1 = {
      workspaces: {
        list: async () => ({ entries: [{ id: "ws_1", archivingAt: null }] }),
        open: async () => ({ id: "ws_tmp" }),
        archive: async () => undefined,
      },
      projects: { list: async () => ({ projects: [] }) },
      terminals: {
        create: async (opts: { args?: string[] }) => {
          capturedArgs1 = opts.args ?? [];
          return {
            write: () => {
              throw new Error("should not write stdin in argv mode");
            },
            capture: async () => ({
              lines: ["[PORTAL_LOG] Found paseo CLI: /opt/homebrew/bin/paseo", "__PORTAL_INSTALL_OK__"],
              totalLines: 2,
            }),
            kill: async () => {
              killed1 = true;
            },
          };
        },
      },
    };
    const logs1: string[][] = [];
    const result1 = await installPortalToPeerHost({
      targetServerId: "srv_mac",
      fetchBundle: async () => sampleBundle,
      onLog: (lines) => logs1.push(lines),
      getClient: () => mockClient1 as never,
      pollIntervalMs: 1,
    });
    expect(capturedArgs1[3]).toBe("19");
    expect(capturedArgs1[4]).toBe(sampleBundle.tarGzBase64);
    expect(killed1).toBe(true);
    expect(result1.logs.some((l) => l.includes("/opt/homebrew/bin/paseo"))).toBe(true);
    expect(logs1.length).toBeGreaterThan(0);

    // Case 2: argv rejected -> falls back to ACKed stdin & archives temp /tmp workspace
    let createCalls = 0;
    let openedPath = "";
    let archivedId = "";
    const written2: string[] = [];
    let captureCount2 = 0;
    const mockClient2 = {
      workspaces: {
        list: async () => ({ entries: [] }),
        open: async (cwd: string) => {
          openedPath = cwd;
          return { id: "ws_temp_tmp" };
        },
        archive: async (id: string) => {
          archivedId = id;
        },
      },
      projects: { list: async () => ({ projects: [] }) },
      terminals: {
        create: async () => {
          createCalls += 1;
          if (createCalls === 1) throw new Error("ARG_MAX exceeded");
          return {
            write: (data: string) => {
              written2.push(data);
              return data.length;
            },
            capture: async () => {
              captureCount2 += 1;
              if (captureCount2 === 1) return { lines: ["__PORTAL_READY__"], totalLines: 1 };
              if (captureCount2 === 2) return { lines: ["__PORTAL_ACK_0__"], totalLines: 1 };
              return { lines: ["__PORTAL_INSTALL_OK__"], totalLines: 1 };
            },
            kill: async () => undefined,
          };
        },
      },
    };
    await installPortalToPeerHost({
      targetServerId: "srv_remote",
      fetchBundle: async () => sampleBundle,
      getClient: () => mockClient2 as never,
      pollIntervalMs: 1,
    });
    expect(createCalls).toBe(2);
    expect(openedPath).toBe("/tmp");
    expect(archivedId).toBe("ws_temp_tmp");
    expect(written2.join("")).toContain("__PORTAL_CHUNK_0__:");
    expect(written2.join("")).toContain("__PORTAL_EOF__");

    // Case 3: failure throws PeerInstallError carrying full terminal logs
    const mockClient3 = {
      workspaces: {
        list: async () => ({ entries: [{ id: "ws_1", archivingAt: null }] }),
        open: async () => ({ id: "ws_tmp" }),
        archive: async () => undefined,
      },
      projects: { list: async () => ({ projects: [] }) },
      terminals: {
        create: async () => ({
          write: () => 0,
          capture: async () => ({
            lines: [
              "[PORTAL_LOG] Starting Paseo Portal setup (Darwin arm64)",
              "[PORTAL_LOG] ERROR: mock failure detail",
              "__PORTAL_ERR__:mock failure detail",
            ],
            totalLines: 3,
          }),
          kill: async () => undefined,
        }),
      },
    };
    let caught: unknown = null;
    try {
      await installPortalToPeerHost({
        targetServerId: "srv_fail",
        fetchBundle: async () => sampleBundle,
        getClient: () => mockClient3 as never,
        pollIntervalMs: 1,
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PeerInstallError);
    expect((caught as PeerInstallError).message).toBe("mock failure detail");
    expect((caught as PeerInstallError).logs.join("\n")).toContain("Darwin arm64");
    expect((caught as PeerInstallError).logs.join("\n")).toContain("mock failure detail");
  });

  it("encodeUtf8Base64 matches Buffer and peer installer runs without globalThis.Buffer (browser WebView)", async () => {
    const samples = [
      "",
      "a",
      "ab",
      "abc",
      "hello world\nline2",
      "你好，Paseo Portal 🚀 — éàü",
    ];
    for (const s of samples) {
      expect(encodeUtf8Base64(s)).toBe(Buffer.from(s, "utf8").toString("base64"));
    }

    const sampleBundle = {
      version: "0.4.1",
      tarGzBase64: encodeUtf8Base64("browser-safe-tar-gz"),
      byteLength: 19,
    };
    const savedBuffer = (globalThis as { Buffer?: unknown }).Buffer;
    delete (globalThis as { Buffer?: unknown }).Buffer;
    try {
      const argvScript = buildPosixInstallScript("argv");
      const stdinScript = buildPosixInstallScript("stdin");
      expect(argvScript).toContain("__PORTAL_INSTALL_OK__");
      expect(stdinScript).toContain("__PORTAL_READY__");

      const mockClient = {
        workspaces: {
          list: async () => ({ entries: [{ id: "ws_browser", archivingAt: null }] }),
          open: async () => ({ id: "ws_tmp" }),
          archive: async () => undefined,
        },
        projects: { list: async () => ({ projects: [] }) },
        terminals: {
          create: async () => ({
            write: () => 0,
            capture: async () => ({
              lines: ["__PORTAL_INSTALL_OK__"],
              totalLines: 1,
            }),
            kill: async () => undefined,
          }),
        },
      };
      const seenLogs: string[] = [];
      const result = await installPortalToPeerHost({
        targetServerId: "srv_mac_webview",
        fetchBundle: async () => sampleBundle,
        onLog: (lines) => seenLogs.push(...lines),
        getClient: () => mockClient as never,
        pollIntervalMs: 1,
      });
      expect(seenLogs.some((l) => l.includes("Bundle ready"))).toBe(true);
      expect(result.logs.some((l) => l.includes("__PORTAL_INSTALL_OK__"))).toBe(true);
    } finally {
      (globalThis as { Buffer?: unknown }).Buffer = savedBuffer;
    }
  });

  it("keeps OVERVIEW.md and OVERVIEW.zh-CN.md compliant with Paseo Marketplace rules", () => {
    const forbiddenStrings = [
      "paseo plugin add",
      "paseo plugin install",
      "npm install",
      "npm i",
      "npm run",
      "v1.",
      "—",
    ];
    for (const fileName of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
      const content = readFileSync(join(root, fileName), "utf8");
      const lower = content.toLowerCase();
      for (const forbidden of forbiddenStrings) {
        expect(lower, `${fileName} must not contain "${forbidden}"`).not.toContain(
          forbidden.toLowerCase(),
        );
      }
    }

    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
      version: string;
      files?: string[];
    };
    expect(pkg.version).toBe("0.4.1");
    expect(pkg.files).toContain("assets/");

    const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8")) as {
      media?: string[];
      translations?: { "zh-CN"?: { media?: string[] } };
      requirements?: { paseo?: string };
    };
    expect(manifest.requirements?.paseo).toBe(">=0.22.0");
    expect(manifest.media?.length).toBeGreaterThan(0);
    for (const mediaPath of [
      ...(manifest.media ?? []),
      ...(manifest.translations?.["zh-CN"]?.media ?? []),
    ]) {
      expect(existsSync(join(root, mediaPath)), `missing media asset ${mediaPath}`).toBe(true);
    }
  });
});
