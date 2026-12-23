import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import {
  buildPosixInstallScript,
  chunkBase64Lines,
  installPortalToPeerHost,
} from "../client/peer-installer.js";
import { buildSelfInstallBundle } from "../scripts/build-self-bundle.js";

const root = resolve(import.meta.dirname, "..");

describe("self-install bundle & bidirectional peer installer (v1.3.0)", () => {
  it("builds a zero-node_modules assets/self-install.tar.gz under 350 KB that compiles under Paseo rules", async () => {
    const { outPath, byteLength } = await buildSelfInstallBundle();
    expect(existsSync(outPath)).toBe(true);
    expect(byteLength).toBeGreaterThan(10_000);
    expect(byteLength).toBeLessThan(350 * 1024);

    const extracted = mkdtempSync(join(tmpdir(), "paseo-portal-extract-"));
    try {
      execFileSync("tar", ["-xzf", outPath, "-C", extracted]);
      expect(existsSync(join(extracted, "node_modules"))).toBe(false);
      expect(existsSync(join(extracted, "index.client.tsx"))).toBe(true);
      expect(existsSync(join(extracted, "index.server.ts"))).toBe(true);
      expect(existsSync(join(extracted, "assets", "icon.png"))).toBe(true);

      const manifest = JSON.parse(readFileSync(join(extracted, "paseo-plugin.json"), "utf8")) as {
        build?: unknown[];
      };
      expect(manifest.build).toEqual([]);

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
      expect(clientCompile.outputFiles[0].contents.byteLength).toBeGreaterThan(50_000);
      expect(serverCompile.outputFiles[0].contents.byteLength).toBeGreaterThan(50_000);
      expect(serverCompile.outputFiles[0].text).not.toContain('require("bufferutil")');
      expect(serverCompile.outputFiles[0].text).not.toContain('require("utf-8-validate")');

      const archiveBytes = readFileSync(outPath);
      expect(statSync(join(root, "assets", "self-install.tar.gz")).size).toBe(archiveBytes.byteLength);
    } finally {
      rmSync(extracted, { recursive: true, force: true });
    }
  });

  it("chunks base64 within macOS PTY line limits and round-trips byte-for-byte", () => {
    const raw = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) & 0xff));
    const b64 = raw.toString("base64");
    const chunks = chunkBase64Lines(b64, 64, 28);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      for (const line of chunk.split("\n")) {
        expect(line.length).toBeLessThanOrEqual(64);
      }
    }
    const rejoined = chunks.join("").replace(/\s+/g, "");
    expect(Buffer.from(rejoined, "base64").equals(raw)).toBe(true);

    const script = buildPosixInstallScript();
    expect(script).toContain("/Applications/Paseo.app/Contents/Resources/bin/paseo");
    expect(script).toContain("base64 -d");
    expect(script).toContain("base64 -D");
    expect(script).toContain("__PORTAL_INSTALL_OK__");
  });

  it("installs into existing workspace and falls back cleanly to temporary /tmp workspace when empty", async () => {
    const sampleBundle = {
      version: "1.3.0",
      tarGzBase64: Buffer.from("fake-tar-gz-content").toString("base64"),
      byteLength: 19,
    };

    // Case 1: existing workspace
    let killed1 = false;
    let archived1 = false;
    const written1: string[] = [];
    let captureCount1 = 0;
    const mockClient1 = {
      workspaces: {
        list: async () => ({ entries: [{ id: "ws_1", archivingAt: null }] }),
        open: async () => ({ id: "ws_tmp" }),
        archive: async () => {
          archived1 = true;
        },
      },
      projects: { list: async () => ({ projects: [] }) },
      terminals: {
        create: async () => ({
          write: (data: string) => {
            written1.push(data);
            return data.length;
          },
          capture: async () => {
            captureCount1 += 1;
            return { output: captureCount1 === 1 ? "__PORTAL_READY__" : "__PORTAL_INSTALL_OK__" };
          },
          kill: async () => {
            killed1 = true;
          },
        }),
      },
    };
    const stages1: string[] = [];
    await installPortalToPeerHost({
      targetServerId: "srv_mac",
      fetchBundle: async () => sampleBundle,
      onStage: (s) => stages1.push(s),
      getClient: () => mockClient1 as never,
      chunkDelayMs: 0,
      pollIntervalMs: 1,
    });
    expect(stages1).toEqual(["bundling", "connecting", "transferring", "activating", "done"]);
    expect(killed1).toBe(true);
    expect(archived1).toBe(false);
    expect(written1.join("")).toContain("__PORTAL_EOF__");

    // Case 2: 0 workspaces -> opens /tmp and archives it in finally
    let openedPath = "";
    let archivedId = "";
    let killed2 = false;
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
        create: async () => ({
          write: (data: string) => data.length,
          capture: async () => {
            captureCount2 += 1;
            return { output: captureCount2 === 1 ? "__PORTAL_READY__" : "__PORTAL_INSTALL_OK__" };
          },
          kill: async () => {
            killed2 = true;
          },
        }),
      },
    };
    await installPortalToPeerHost({
      targetServerId: "srv_remote",
      fetchBundle: async () => sampleBundle,
      getClient: () => mockClient2 as never,
      chunkDelayMs: 0,
      pollIntervalMs: 1,
    });
    expect(openedPath).toBe("/tmp");
    expect(archivedId).toBe("ws_temp_tmp");
    expect(killed2).toBe(true);
  });
});
