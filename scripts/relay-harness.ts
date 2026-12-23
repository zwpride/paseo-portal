import { build } from "esbuild";
import { Log, LogLevel, Miniflare } from "miniflare";
import { resolve } from "node:path";

export interface RelayHarness {
  origin: string;
  endpoint: string;
  stop(): Promise<void>;
}

// Runs the real @getpaseo/relay Cloudflare Durable Object locally inside workerd.
export async function createLocalRelayHarness(): Promise<RelayHarness> {
  const entry = resolve(
    import.meta.dirname,
    "..",
    "node_modules/@getpaseo/relay/dist/cloudflare-adapter.js",
  );
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "neutral",
    write: false,
  });

  const mf = new Miniflare({
    modules: true,
    script: built.outputFiles[0].text,
    compatibilityDate: "2025-01-01",
    durableObjects: {
      RELAY: { className: "RelayDurableObject", useSQLite: true },
    },
    host: "127.0.0.1",
    port: 0,
    log: new Log(LogLevel.ERROR),
  });
  const url = await mf.ready;
  return {
    origin: url.origin,
    endpoint: url.host,
    stop: async () => {
      await mf.dispose();
    },
  };
}
