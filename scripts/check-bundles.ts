import { build } from "esbuild";
import { resolve } from "node:path";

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

  console.log(
    `Bundle check passed: client=${clientResult.outputFiles[0].contents.byteLength}B, server=${serverResult.outputFiles[0].contents.byteLength}B`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
