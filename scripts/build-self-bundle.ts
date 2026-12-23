import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build, type Plugin } from "esbuild";

const root = resolve(import.meta.dirname, "..");

const BARE_NODE_BUILTINS = new Set(
  builtinModules.filter((m) => !m.startsWith("node:")),
);

const OPTIONAL_NATIVE_ADDONS = new Set(["bufferutil", "utf-8-validate"]);

function createSelfBundleServerPlugin(): Plugin {
  return {
    name: "paseo-portal-self-bundle-server",
    setup(pluginBuild) {
      // Stub ws optional native addons so zero node_modules are required at runtime.
      pluginBuild.onResolve({ filter: /^(?:bufferutil|utf-8-validate)$/ }, (args) => {
        if (OPTIONAL_NATIVE_ADDONS.has(args.path)) {
          return { path: args.path, namespace: "optional-native-stub" };
        }
        return null;
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: "optional-native-stub" }, () => ({
        contents: "export default null;\n",
        loader: "js",
      }));

      // Normalize bare Node built-in specifiers (e.g. "http", "crypto") to "node:*" externals.
      pluginBuild.onResolve({ filter: /^[a-z][a-z0-9/_-]*$/i }, (args) => {
        if (BARE_NODE_BUILTINS.has(args.path)) {
          return { path: `node:${args.path}`, external: true };
        }
        return null;
      });
    },
  };
}

export async function buildSelfInstallBundle(): Promise<{ outPath: string; byteLength: number }> {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
    name: string;
    version: string;
    license?: string;
  };
  const manifest = JSON.parse(readFileSync(join(root, "paseo-plugin.json"), "utf8")) as Record<
    string,
    unknown
  >;

  const stagingDir = mkdtempSync(join(tmpdir(), "paseo-portal-self-"));
  const assetsDir = join(root, "assets");
  const outPath = join(assetsDir, "self-install.tar.gz");

  try {
    mkdirSync(join(stagingDir, "assets"), { recursive: true });

    // Pre-bundled dependencies eliminate npm/git/internet requirements on target hosts.
    // Omit `build` completely because Paseo's PluginManifestSchema rejects an empty array (`min(1)`).
    const { build: _omitBuild, ...selfBundleManifest } = manifest;
    writeFileSync(
      join(stagingDir, "paseo-plugin.json"),
      JSON.stringify(selfBundleManifest, null, 2) + "\n",
      "utf8",
    );
    writeFileSync(
      join(stagingDir, "package.json"),
      JSON.stringify(
        {
          name: pkg.name,
          version: pkg.version,
          type: "module",
          license: pkg.license ?? "Apache-2.0",
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const [clientOut, serverOut] = await Promise.all([
      build({
        entryPoints: [join(root, "index.client.tsx")],
        bundle: true,
        format: "esm",
        platform: "neutral",
        target: "es2020",
        minifyWhitespace: true,
        minifySyntax: true,
        keepNames: true,
        write: false,
        logLevel: "silent",
        external: [
          "react",
          "react/jsx-runtime",
          "react-native",
          "@tanstack/react-query",
          "zod",
          "@getpaseo/plugin",
          "@getpaseo/plugin/*",
        ],
      }),
      build({
        entryPoints: [join(root, "index.server.ts")],
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node20",
        minifyWhitespace: true,
        minifySyntax: true,
        keepNames: true,
        write: false,
        logLevel: "silent",
        external: [
          "node:*",
          "@getpaseo/plugin",
          "@getpaseo/plugin/*",
          "zod",
        ],
        plugins: [createSelfBundleServerPlugin()],
      }),
    ]);

    writeFileSync(join(stagingDir, "index.client.tsx"), clientOut.outputFiles[0].text, "utf8");
    writeFileSync(join(stagingDir, "index.server.ts"), serverOut.outputFiles[0].text, "utf8");

    const iconSrc = join(root, "assets", "icon.png");
    if (existsSync(iconSrc)) {
      cpSync(iconSrc, join(stagingDir, "assets", "icon.png"));
    }
    for (const docFile of ["OVERVIEW.md", "OVERVIEW.zh-CN.md", "LICENSE", "NOTICE"]) {
      const src = join(root, docFile);
      if (existsSync(src)) {
        cpSync(src, join(stagingDir, docFile));
      }
    }

    mkdirSync(assetsDir, { recursive: true });
    execFileSync("tar", ["-czf", outPath, "-C", stagingDir, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const byteLength = statSync(outPath).size;
    return { outPath, byteLength };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(import.meta.filename);

if (isDirectRun) {
  buildSelfInstallBundle()
    .then(({ outPath, byteLength }) => {
      console.log(`Self-install bundle built: ${outPath} (${(byteLength / 1024).toFixed(1)} KB)`);
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
