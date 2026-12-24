import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  chmodSync,
  writeFileSync,
} from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build, type Plugin } from "esbuild";

const root = resolve(import.meta.dirname, "..");

const BARE_NODE_BUILTINS = new Set(
  builtinModules.filter((m) => !m.startsWith("node:")),
);

const OPTIONAL_NATIVE_ADDONS = new Set(["bufferutil", "utf-8-validate"]);

function stripOptionalWsAddonBlock(source: string, envGuard: string): string {
  const marker = `} else if (!process.env.${envGuard}) {`;
  const idx = source.indexOf(marker);
  if (idx === -1) return source;
  let depth = 1;
  let pos = idx + marker.length;
  while (pos < source.length && depth > 0) {
    const ch = source[pos++];
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
  }
  if (depth !== 0) {
    throw new Error(`Unbalanced braces while stripping ${envGuard} block in ws`);
  }
  return `${source.slice(0, idx + 1)}${source.slice(pos)}`;
}

function createSelfBundleServerPlugin(): Plugin {
  return {
    name: "paseo-portal-self-bundle-server",
    setup(pluginBuild) {
      // Stub ws optional native addons so zero node_modules are required at runtime
      // and Node's optional require try/catch falls back cleanly instead of receiving null.
      pluginBuild.onResolve({ filter: /^(?:bufferutil|utf-8-validate)$/ }, (args) => {
        if (OPTIONAL_NATIVE_ADDONS.has(args.path)) {
          return { path: args.path, namespace: "optional-native-stub" };
        }
        return null;
      });
      pluginBuild.onLoad({ filter: /.*/, namespace: "optional-native-stub" }, (args) => ({
        contents: `const err = new Error("Cannot find module '${args.path}'"); err.code = "MODULE_NOT_FOUND"; throw err;\n`,
        loader: "js",
      }));

      // Remove ws's optional native addon fallback branches directly because
      // minifySyntax: false keeps dead `else if (false)` AST nodes in unminified output.
      pluginBuild.onLoad({ filter: /ws[\\/]lib[\\/](?:buffer-util|validation)\.js$/ }, (args) => {
        const raw = readFileSync(args.path, "utf8");
        const contents = args.path.endsWith("buffer-util.js")
          ? stripOptionalWsAddonBlock(raw, "WS_NO_BUFFER_UTIL")
          : stripOptionalWsAddonBlock(raw, "WS_NO_UTF_8_VALIDATE");
        return { contents, loader: "js" };
      });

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

function normalizeTree(dir: string): void {
  const epoch = new Date(0);
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      normalizeTree(fullPath);
      chmodSync(fullPath, 0o755);
      utimesSync(fullPath, epoch, epoch);
    } else if (entry.isFile()) {
      chmodSync(fullPath, 0o644);
      utimesSync(fullPath, epoch, epoch);
    }
  }
  chmodSync(dir, 0o755);
  utimesSync(dir, epoch, epoch);
}

function stripManifestMedia(manifest: Record<string, unknown>): Record<string, unknown> {
  const { build: _omitBuild, media: _omitMedia, translations, ...rest } = manifest;
  if (translations && typeof translations === "object" && !Array.isArray(translations)) {
    const cleanTranslations: Record<string, unknown> = {};
    for (const [locale, entry] of Object.entries(translations as Record<string, unknown>)) {
      if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const { media: _omitLocaleMedia, ...cleanEntry } = entry as Record<string, unknown>;
        cleanTranslations[locale] = cleanEntry;
      } else {
        cleanTranslations[locale] = entry;
      }
    }
    return { ...rest, translations: cleanTranslations };
  }
  return rest;
}

function createDeterministicTarGz(stagingDir: string, outPath: string): void {
  normalizeTree(stagingDir);
  const tarDir = mkdtempSync(join(tmpdir(), "paseo-portal-tar-"));
  const tarPath = join(tarDir, "bundle.tar");
  try {
    const env = { ...process.env, COPYFILE_DISABLE: "1", TZ: "UTC", LC_ALL: "C" };
    try {
      execFileSync(
        "tar",
        [
          "--format=ustar",
          "--sort=name",
          "--mtime=UTC 1970-01-01",
          "--owner=0",
          "--group=0",
          "--numeric-owner",
          "-cf",
          tarPath,
          "-C",
          stagingDir,
          ".",
        ],
        { env, stdio: "pipe" },
      );
    } catch {
      execFileSync("tar", ["-cf", tarPath, "-C", stagingDir, "."], { env });
    }
    const gz = gzipSync(readFileSync(tarPath), { level: 9 });
    // Zero gzip mtime (bytes 4..7) and normalize OS byte (byte 9) for reproducible archives.
    if (gz.length >= 10) {
      gz[4] = 0;
      gz[5] = 0;
      gz[6] = 0;
      gz[7] = 0;
      gz[9] = 0xff;
    }
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, gz);
  } finally {
    rmSync(tarDir, { recursive: true, force: true });
  }
}

export async function buildSelfInstallBundle(options?: {
  outPath?: string;
}): Promise<{ outPath: string; byteLength: number }> {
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
  const outPath = options?.outPath ?? join(assetsDir, "self-install.tar.gz");

  try {
    mkdirSync(join(stagingDir, "assets"), { recursive: true });

    // Pre-bundled dependencies eliminate npm/git/internet requirements on target hosts.
    // Omit `build` (Paseo's PluginManifestSchema rejects `[]` via `min(1)`) and `media`
    // (screenshots are not included inside the self-install archive).
    const selfBundleManifest = stripManifestMedia(manifest);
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
        minifyWhitespace: false,
        minifySyntax: false,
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
        define: {
          "process.env.WS_NO_BUFFER_UTIL": '"1"',
          "process.env.WS_NO_UTF_8_VALIDATE": '"1"',
        },
        minifyWhitespace: false,
        minifySyntax: false,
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

    createDeterministicTarGz(stagingDir, outPath);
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
