import { getPaseoClient } from "@getpaseo/plugin/client";
import type { SelfInstallBundle } from "../shared/types.js";

export type PeerInstallStage =
  | "bundling"
  | "connecting"
  | "transferring"
  | "activating"
  | "done";

export function chunkBase64Lines(
  b64: string,
  lineWidth = 64,
  linesPerWrite = 28,
): string[] {
  const clean = b64.replace(/\s+/g, "");
  if (!clean) return [];
  const lines: string[] = [];
  for (let i = 0; i < clean.length; i += lineWidth) {
    lines.push(clean.slice(i, i + lineWidth));
  }
  const chunks: string[] = [];
  for (let i = 0; i < lines.length; i += linesPerWrite) {
    chunks.push(`${lines.slice(i, i + linesPerWrite).join("\n")}\n`);
  }
  return chunks;
}

export function buildPosixInstallScript(): string {
  // Executed via `/bin/sh -c`. Reads base64 lines from stdin until __PORTAL_EOF__,
  // extracts pre-bundled zero-npm plugin, and installs/reloads via Paseo CLI.
  return `
set -e
stty -echo 2>/dev/null || true
TMP_B64="/tmp/paseo-portal-$$.b64"
TMP_TAR="/tmp/paseo-portal-$$.tar.gz"
DEST="\${PASEO_HOME:-$HOME/.paseo}/portal-pkg/paseo-portal"

cleanup() {
  rm -f "$TMP_B64" "$TMP_TAR"
}
trap cleanup EXIT

fail() {
  printf '\\n__PORTAL_ERR__:%s\\n' "$1"
  exit 1
}

: > "$TMP_B64" || fail "Cannot create temp file in /tmp"
printf '\\n__PORTAL_READY__\\n'

while IFS= read -r line; do
  line=\${line%\\r}
  case "$line" in
    __PORTAL_EOF__*) break ;;
    "") continue ;;
    *) printf '%s\\n' "$line" >> "$TMP_B64" ;;
  esac
done

(base64 -d < "$TMP_B64" > "$TMP_TAR" 2>/dev/null) || \\
  (base64 -D < "$TMP_B64" > "$TMP_TAR" 2>/dev/null) || \\
  (base64 --decode < "$TMP_B64" > "$TMP_TAR" 2>/dev/null) || \\
  fail "Failed to decode install archive with base64"

rm -rf "$DEST" || fail "Failed to clean previous plugin dir"
mkdir -p "$DEST/assets" || fail "Failed to create plugin directory"
tar -xzf "$TMP_TAR" -C "$DEST" || fail "Failed to extract plugin archive"
cp "$TMP_TAR" "$DEST/assets/self-install.tar.gz" || true

find_paseo() {
  if command -v paseo >/dev/null 2>&1; then
    command -v paseo
    return 0
  fi
  for cand in \\
    "/Applications/Paseo.app/Contents/Resources/bin/paseo" \\
    "$HOME/Applications/Paseo.app/Contents/Resources/bin/paseo" \\
    "/opt/homebrew/bin/paseo" \\
    "/usr/local/bin/paseo" \\
    "$HOME/.paseo/bin/paseo" \\
    "$HOME/.local/bin/paseo" \\
    "$HOME"/.nvm/versions/node/*/bin/paseo \\
    "$HOME"/.volta/bin/paseo \\
    "$HOME"/.fnm/aliases/default/bin/paseo \\
    "$HOME"/.cache/*/bin/paseo \\
    "/Applications/Paseo.app/Contents/Resources"/*/bin/paseo; do
    if [ -x "$cand" ]; then
      printf '%s\\n' "$cand"
      return 0
    fi
  done
  return 1
}

PASEO_BIN="$(find_paseo)" || fail "Could not locate paseo CLI binary"

if "$PASEO_BIN" plugin ls --json 2>/dev/null | grep -q "$DEST"; then
  "$PASEO_BIN" plugin reload paseo-portal >/dev/null 2>&1 || \\
    { "$PASEO_BIN" plugin rm paseo-portal >/dev/null 2>&1 || true; "$PASEO_BIN" plugin install "$DEST" >/dev/null 2>&1 || fail "paseo plugin install failed"; }
else
  "$PASEO_BIN" plugin rm paseo-portal >/dev/null 2>&1 || true
  "$PASEO_BIN" plugin install "$DEST" >/dev/null 2>&1 || fail "paseo plugin install failed"
fi

printf '\\n__PORTAL_INSTALL_OK__\\n'
`.trim();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractCapturedText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object") {
    const obj = raw as { output?: unknown; text?: unknown; content?: unknown; lines?: unknown };
    if (typeof obj.output === "string") return obj.output;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.content === "string") return obj.content;
    if (Array.isArray(obj.lines)) return obj.lines.map(String).join("\n");
  }
  return "";
}

export async function installPortalToPeerHost(input: {
  targetServerId: string;
  fetchBundle: () => Promise<SelfInstallBundle>;
  onStage?: (stage: PeerInstallStage) => void;
  getClient?: typeof getPaseoClient;
  chunkDelayMs?: number;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
  installTimeoutMs?: number;
}): Promise<void> {
  const chunkDelayMs = input.chunkDelayMs ?? 15;
  const pollIntervalMs = input.pollIntervalMs ?? 350;
  const readyTimeoutMs = input.readyTimeoutMs ?? 6_000;
  const installTimeoutMs = input.installTimeoutMs ?? 45_000;

  input.onStage?.("bundling");
  const bundle = await input.fetchBundle();

  input.onStage?.("connecting");
  const client = (input.getClient ?? getPaseoClient)(input.targetServerId);

  let workspaceId: string | null = null;
  let createdTempWorkspaceId: string | null = null;
  let term: {
    write: (data: string) => number;
    capture: (opts?: { stripAnsi?: boolean }) => Promise<unknown>;
    kill: () => Promise<void>;
  } | null = null;

  try {
    const wsList = await client.workspaces.list();
    const activeWs = wsList.entries.find((w) => !w.archivingAt);
    if (activeWs) {
      workspaceId = activeWs.id;
    } else {
      let openPath = "/tmp";
      try {
        const projList = await client.projects.list();
        const firstProj = projList.projects?.[0];
        if (firstProj?.projectRootPath) {
          openPath = firstProj.projectRootPath;
        }
      } catch {
        // Fallback to /tmp.
      }
      const opened = await client.workspaces.open(openPath);
      workspaceId = opened.id;
      if (openPath === "/tmp") {
        createdTempWorkspaceId = opened.id;
      }
    }

    term = await client.terminals.create({
      workspaceId,
      name: "Paseo Portal Setup",
      command: "/bin/sh",
      args: ["-c", buildPosixInstallScript()],
    });

    // Wait for shell script readiness sentinel before streaming base64 payload.
    const readyDeadline = Date.now() + readyTimeoutMs;
    let readySeen = false;
    while (Date.now() < readyDeadline) {
      const text = extractCapturedText(await term.capture({ stripAnsi: true }));
      if (text.includes("__PORTAL_READY__")) {
        readySeen = true;
        break;
      }
      if (text.includes("__PORTAL_ERR__:")) {
        const errLine = text.split("__PORTAL_ERR__:")[1]?.split("\n")[0]?.trim();
        throw new Error(errLine || "Remote setup script failed to initialize");
      }
      await delay(pollIntervalMs);
    }
    if (!readySeen) {
      throw new Error("Timed out waiting for remote setup terminal");
    }

    input.onStage?.("transferring");
    const chunks = chunkBase64Lines(bundle.tarGzBase64, 64, 28);
    for (const chunk of chunks) {
      term.write(chunk);
      if (chunkDelayMs > 0) await delay(chunkDelayMs);
    }
    term.write("__PORTAL_EOF__\n");

    input.onStage?.("activating");
    const installDeadline = Date.now() + installTimeoutMs;
    while (Date.now() < installDeadline) {
      const text = extractCapturedText(await term.capture({ stripAnsi: true }));
      if (text.includes("__PORTAL_INSTALL_OK__")) {
        input.onStage?.("done");
        return;
      }
      if (text.includes("__PORTAL_ERR__:")) {
        const errLine = text.split("__PORTAL_ERR__:")[1]?.split("\n")[0]?.trim();
        throw new Error(errLine || "Plugin installation failed on target host");
      }
      await delay(pollIntervalMs);
    }
    throw new Error("Timed out waiting for plugin activation on target host");
  } finally {
    if (term) {
      await term.kill().catch(() => undefined);
    }
    if (createdTempWorkspaceId) {
      await client.workspaces
        .archive(createdTempWorkspaceId, { force: true })
        .catch(() => undefined);
    }
  }
}
