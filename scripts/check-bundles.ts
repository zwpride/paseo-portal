import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSelfInstallBundle } from "./build-self-bundle.js";

const root = resolve(import.meta.dirname, "..");

const CLIENT_FORBIDDEN = [
  /^node:/,
  /^ws$/,
  /^@getpaseo\/relay/,
  /(^|\/)server(\/|$)/,
];

const SERVER_FORBIDDEN = [
  /^react$/,
  /^react-dom$/,
  /^react-native$/,
  /^@tanstack\/react-query$/,
  /^@getpaseo\/plugin\/client/,
  /(^|\/)client(\/|$)/,
];

function createBoundaryGuard(name: string, forbidden: RegExp[]) {
  return {
    name: `boundary-guard-${name}`,
    setup(pluginBuild: import("esbuild").PluginBuild) {
      pluginBuild.onResolve({ filter: /.*/ }, (args) => {
        if (args.kind === "entry-point") return null;
        for (const pattern of forbidden) {
          if (pattern.test(args.path)) {
            return {
              errors: [
                {
                  text: `[${name}] forbidden import "${args.path}" from "${args.importer}"`,
                },
              ],
            };
          }
        }
        return null;
      });
    },
  };
}

async function main() {
  const clientResult = await build({
    entryPoints: [resolve(root, "index.client.tsx")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
    metafile: true,
    external: [
      "react",
      "react/jsx-runtime",
      "react-native",
      "@tanstack/react-query",
      "zod",
      "@getpaseo/plugin",
      "@getpaseo/plugin/*",
    ],
    plugins: [createBoundaryGuard("client", CLIENT_FORBIDDEN)],
  });

  const serverResult = await build({
    entryPoints: [resolve(root, "index.server.ts")],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    write: false,
    metafile: true,
    external: [
      "@getpaseo/plugin",
      "@getpaseo/plugin/*",
      "@getpaseo/relay",
      "@getpaseo/relay/*",
      "ws",
      "zod",
    ],
    plugins: [createBoundaryGuard("server", SERVER_FORBIDDEN)],
  });

  const clientCode = clientResult.outputFiles[0].text;
  const forbiddenGlobals = [
    { name: "Buffer.", pattern: /\bBuffer\./ },
    { name: "process.env", pattern: /\bprocess\.env\b/ },
  ];
  for (const check of forbiddenGlobals) {
    if (check.pattern.test(clientCode)) {
      throw new Error(
        `[client] forbidden Node-only global "${check.name}" found in client bundle output`,
      );
    }
  }

  console.log(
    `Bundle check passed: client=${clientResult.outputFiles[0].contents.byteLength}B, server=${serverResult.outputFiles[0].contents.byteLength}B`,
  );

  const tmpDir = mkdtempSync(join(tmpdir(), "paseo-portal-check-"));
  try {
    const tempOut = join(tmpDir, "self-install.tar.gz");
    const selfBundle = await buildSelfInstallBundle({ outPath: tempOut });
    if (selfBundle.byteLength >= 260 * 1024) {
      throw new Error(
        `[self-bundle] rebuilt bundle exceeds 260 KB limit: ${selfBundle.byteLength}B`,
      );
    }
    const committedPath = resolve(root, "assets", "self-install.tar.gz");
    if (!existsSync(committedPath)) {
      throw new Error(`[self-bundle] missing committed archive: ${committedPath}`);
    }
    const committedSize = statSync(committedPath).size;
    if (committedSize >= 260 * 1024) {
      throw new Error(
        `[self-bundle] committed archive exceeds 260 KB limit: ${committedSize}B`,
      );
    }
    const bundledServerCode = execFileSync(
      "tar",
      ["-xOzf", tempOut, "./index.server.ts"],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
    );
    const forbiddenServerPatterns = [
      { name: "bufferUtil.mask", pattern: /\bbufferUtil\.mask\b/ },
      { name: "bufferUtil.unmask", pattern: /\bbufferUtil\.unmask\b/ },
      { name: "optional-native-stub", pattern: /optional-native-stub/ },
    ];
    for (const check of forbiddenServerPatterns) {
      if (check.pattern.test(bundledServerCode)) {
        throw new Error(
          `[self-bundle] forbidden ws optional addon pattern "${check.name}" found in bundled index.server.ts`,
        );
      }
    }
    console.log(
      `Self-install bundle check passed: ${(selfBundle.byteLength / 1024).toFixed(1)} KB (committed: ${(committedSize / 1024).toFixed(1)} KB, ${committedPath})`,
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
