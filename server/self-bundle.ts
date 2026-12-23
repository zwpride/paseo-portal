import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SelfInstallBundle } from "../shared/types.js";

let cachedBundle: SelfInstallBundle | null = null;

function readPaseoHome(): string {
  const fromEnv = process.env.PASEO_HOME?.trim();
  if (fromEnv) return fromEnv;
  return join(homedir(), ".paseo");
}

export function resolveInstalledPluginDir(): string | null {
  const home = readPaseoHome();
  const configPath = join(home, "config.json");
  try {
    if (existsSync(configPath)) {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as {
        plugins?: Record<string, { path?: string }>;
      };
      const configuredPath = parsed.plugins?.["paseo-portal"]?.path?.trim();
      if (configuredPath && existsSync(join(configuredPath, "assets", "self-install.tar.gz"))) {
        return configuredPath;
      }
    }
  } catch {
    // Fall through to cwd-based candidates.
  }

  const candidates = [
    process.cwd(),
    join(process.cwd(), "paseo-portal"),
    join(home, "portal-pkg", "paseo-portal"),
  ];
  for (const dir of candidates) {
    if (existsSync(join(dir, "assets", "self-install.tar.gz"))) {
      return dir;
    }
  }
  return null;
}

export function loadSelfInstallBundle(version: string): SelfInstallBundle {
  if (cachedBundle && cachedBundle.version === version) {
    return cachedBundle;
  }
  const pluginDir = resolveInstalledPluginDir();
  if (!pluginDir) {
    throw new Error(
      "Self-install bundle (assets/self-install.tar.gz) not found. Run `npm run build:self-bundle` in the plugin directory.",
    );
  }
  const tarPath = join(pluginDir, "assets", "self-install.tar.gz");
  const bytes = readFileSync(tarPath);
  const bundle: SelfInstallBundle = {
    version,
    tarGzBase64: bytes.toString("base64"),
    byteLength: bytes.byteLength,
  };
  cachedBundle = bundle;
  return bundle;
}

export function clearSelfInstallBundleCacheForTesting(): void {
  cachedBundle = null;
}
