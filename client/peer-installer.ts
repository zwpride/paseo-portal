import { getPaseoClient } from "@getpaseo/plugin/client";
import type { SelfInstallBundle } from "../shared/types.js";

export type PeerInstallStage =
  | "bundling"
  | "connecting"
  | "transferring"
  | "activating"
  | "done";

export type ClientPlatform = "macos" | "windows" | "linux" | "unknown";

export interface PeerHostCandidate {
  readonly serverId: string;
  readonly label: string;
  readonly samplePaths?: readonly string[];
}

export class PeerInstallError extends Error {
  readonly logs: string[];

  constructor(message: string, logs: string[] = []) {
    super(message);
    this.name = "PeerInstallError";
    this.logs = logs;
  }
}

export function detectClientPlatform(userAgent?: string): ClientPlatform {
  const ua =
    userAgent ??
    (typeof navigator !== "undefined" && typeof navigator.userAgent === "string"
      ? navigator.userAgent
      : "");
  if (/Macintosh|Mac OS X|macOS|Darwin/i.test(ua)) return "macos";
  if (/Windows|Win32|Win64/i.test(ua)) return "windows";
  if (/Linux|X11|CrOS/i.test(ua) && !/Android/i.test(ua)) return "linux";
  return "unknown";
}

function inferPlatformFromPaths(paths: readonly string[]): ClientPlatform {
  let sawMac = false;
  let sawWin = false;
  let sawLinux = false;
  for (const raw of paths) {
    const p = raw.trim();
    if (!p) continue;
    if (/^\/Users\//.test(p)) {
      sawMac = true;
    } else if (/^[A-Za-z]:[\\/]/.test(p)) {
      sawWin = true;
    } else if (/^\/(?:home|mnt|root|data|workspace|opt|srv)\//.test(p)) {
      sawLinux = true;
    }
  }
  if (sawMac && !sawLinux && !sawWin) return "macos";
  if (sawWin && !sawMac && !sawLinux) return "windows";
  if (sawLinux && !sawMac && !sawWin) return "linux";
  if (sawMac) return "macos";
  if (sawWin) return "windows";
  if (sawLinux) return "linux";
  return "unknown";
}

function inferPlatformFromLabel(label: string): ClientPlatform {
  if (/\b(?:macbook|imac|macos|darwin|mac\s*(?:mini|studio|pro|air))\b/i.test(label)) {
    return "macos";
  }
  if (/\b(?:windows|win11|win10|win32|surface)\b/i.test(label)) {
    return "windows";
  }
  return "unknown";
}

export function classifyLocalClientCandidates(input: {
  clientPlatform: ClientPlatform;
  peers: readonly PeerHostCandidate[];
}): {
  primary: PeerHostCandidate[];
  others: PeerHostCandidate[];
} {
  const { clientPlatform, peers } = input;
  if (peers.length === 0) {
    return { primary: [], others: [] };
  }

  const scored = peers.map((peer) => {
    const pathOs = inferPlatformFromPaths(peer.samplePaths ?? []);
    const labelOs = inferPlatformFromLabel(peer.label);
    const hasLocalHint = /\b(?:local|localhost)\b|本机|laptop|macbook/i.test(peer.label);

    let score = 0;
    let conflicts = false;

    if (clientPlatform !== "unknown") {
      if (pathOs === clientPlatform) score += 10;
      if (labelOs === clientPlatform) score += 6;
      if (pathOs !== "unknown" && pathOs !== clientPlatform) conflicts = true;
      if (labelOs !== "unknown" && labelOs !== clientPlatform) conflicts = true;
    } else {
      // Unknown client OS: prefer clear desktop/local hints without excluding valid peers.
      if (labelOs === "macos" || pathOs === "macos") score += 6;
      if (labelOs === "windows" || pathOs === "windows") score += 4;
    }

    if (hasLocalHint) score += 3;
    return { peer, score, conflicts };
  });

  const matched = scored
    .filter((item) => !item.conflicts && item.score > 0)
    .sort((a, b) => b.score - a.score);

  if (matched.length > 0) {
    const primary = matched.map((m) => m.peer);
    const primaryIds = new Set(primary.map((p) => p.serverId));
    const others = peers.filter((p) => !primaryIds.has(p.serverId));
    return { primary, others };
  }

  const nonConflicting = scored.filter((item) => !item.conflicts);
  if (clientPlatform === "unknown" && nonConflicting.length > 0) {
    return {
      primary: nonConflicting.map((m) => m.peer),
      others: [],
    };
  }

  // If every peer either conflicts with client OS or has zero signals, avoid falsely labeling
  // remote Linux servers as the user's local browser host.
  return {
    primary: [],
    others: [...peers],
  };
}

export async function probePeerHostPaths(
  serverId: string,
  getClient: typeof getPaseoClient = getPaseoClient,
): Promise<string[]> {
  const paths: string[] = [];
  const push = (val: unknown) => {
    if (typeof val === "string" && val.trim().length > 0) {
      paths.push(val.trim());
    }
  };
  try {
    const client = getClient(serverId);
    const [wsRes, projRes] = await Promise.allSettled([
      client.workspaces.list(),
      client.projects.list(),
    ]);
    if (wsRes.status === "fulfilled") {
      for (const entry of wsRes.value.entries) {
        const rec = entry as { workspaceDirectory?: unknown; projectRootPath?: unknown };
        push(rec.workspaceDirectory);
        push(rec.projectRootPath);
        if (paths.length >= 12) break;
      }
    }
    if (projRes.status === "fulfilled") {
      for (const proj of projRes.value.projects ?? []) {
        push((proj as { projectRootPath?: unknown }).projectRootPath);
        if (paths.length >= 16) break;
      }
    }
  } catch {
    // Peer metadata unavailable; fall back to label heuristics.
  }
  return paths;
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function encodeUtf8Base64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? bytes[i + 1] : 0;
    const b2 = hasB2 ? bytes[i + 2] : 0;
    out += BASE64_ALPHABET[b0 >> 2];
    out += BASE64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += hasB1 ? BASE64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : "=";
    out += hasB2 ? BASE64_ALPHABET[b2 & 0x3f] : "=";
  }
  return out;
}

export function chunkBase64Args(b64: string, chunkSize = 16_384): string[] {
  const clean = b64.replace(/\s+/g, "");
  if (!clean) return [];
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += chunkSize) {
    chunks.push(clean.slice(i, i + chunkSize));
  }
  return chunks;
}

export function chunkBase64Lines(
  b64: string,
  lineWidth = 64,
  linesPerWrite = 8,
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

export function chunkBase64AckChunks(b64: string, chunkSize = 384): string[] {
  const clean = b64.replace(/\s+/g, "");
  if (!clean) return [];
  const chunks: string[] = [];
  for (let i = 0; i < clean.length; i += chunkSize) {
    chunks.push(clean.slice(i, i + chunkSize));
  }
  return chunks;
}

const PYTHON_OWNER_SOCKET_INSTALLER = `
import base64, json, os, socket, struct, sys

paseo_home = sys.argv[1]
dest = sys.argv[2]

def read_json(path):
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return None

def write_json_atomic(path, data):
    tmp = f"{path}.portal-tmp-{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
        f.write("\\n")
    os.replace(tmp, path)

config_path = os.path.join(paseo_home, "config.json")
cfg = read_json(config_path)
if not isinstance(cfg, dict):
    cfg = {}
need_cfg_reload = False
if cfg.get("pluginsEnabled") is not True:
    print("[PORTAL_LOG] Enabling pluginsEnabled in config.json...")
    cfg["pluginsEnabled"] = True
    os.makedirs(paseo_home, exist_ok=True)
    write_json_atomic(config_path, cfg)
    need_cfg_reload = True

existing_plugin = (cfg.get("plugins") or {}).get("paseo-portal") if isinstance(cfg.get("plugins"), dict) else None
existing_path = existing_plugin.get("path") if isinstance(existing_plugin, dict) else None

pid_info = read_json(os.path.join(paseo_home, "paseo.pid")) or {}
endpoint = pid_info.get("ownerEndpoint")
if not endpoint:
    worker_info = read_json(os.path.join(paseo_home, "worker-owner-endpoint.json")) or {}
    endpoint = worker_info.get("ownerEndpoint")
if not endpoint:
    print("No ownerEndpoint found in paseo.pid or worker-owner-endpoint.json")
    sys.exit(2)

if endpoint.startswith("unix://"):
    endpoint = endpoint[len("unix://"):]
if not os.path.exists(endpoint):
    print(f"ownerEndpoint socket does not exist: {endpoint}")
    sys.exit(2)

sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
sock.settimeout(25.0)
sock.connect(endpoint)

key = base64.b64encode(os.urandom(16)).decode("ascii")
upgrade = (
    "GET /ws HTTP/1.1\\r\\n"
    "Host: localhost\\r\\n"
    "Upgrade: websocket\\r\\n"
    "Connection: Upgrade\\r\\n"
    f"Sec-WebSocket-Key: {key}\\r\\n"
    "Sec-WebSocket-Version: 13\\r\\n\\r\\n"
).encode("ascii")
sock.sendall(upgrade)

buf = b""
while b"\\r\\n\\r\\n" not in buf:
    chunk = sock.recv(4096)
    if not chunk:
        print("Closed during WebSocket upgrade")
        sys.exit(3)
    buf += chunk

head, buf = buf.split(b"\\r\\n\\r\\n", 1)
status_line = head.split(b"\\r\\n", 1)[0].decode("latin1", "replace")
if " 101 " not in status_line:
    print(f"Unexpected WebSocket upgrade status: {status_line}")
    sys.exit(3)

def read_exact(n):
    global buf
    while len(buf) < n:
        chunk = sock.recv(65536)
        if not chunk:
            raise EOFError("Socket closed while reading frame")
        buf += chunk
    out, buf = buf[:n], buf[n:]
    return out

def send_frame(opcode, payload):
    mask = os.urandom(4)
    length = len(payload)
    header = bytearray([0x80 | opcode])
    if length < 126:
        header.append(0x80 | length)
    elif length < 65536:
        header.append(0x80 | 126)
        header.extend(struct.pack("!H", length))
    else:
        header.append(0x80 | 127)
        header.extend(struct.pack("!Q", length))
    header.extend(mask)
    masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
    sock.sendall(bytes(header) + masked)

def send_json(obj):
    send_frame(0x1, json.dumps(obj).encode("utf-8"))

def recv_json():
    frag_opcode = None
    frag_parts = []
    while True:
        b1, b2 = read_exact(2)
        fin = (b1 & 0x80) != 0
        opcode = b1 & 0x0F
        masked = (b2 & 0x80) != 0
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", read_exact(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", read_exact(8))[0]
        mask_key = read_exact(4) if masked else None
        data = read_exact(length)
        if mask_key:
            data = bytes(b ^ mask_key[i & 3] for i, b in enumerate(data))
        if opcode == 0x8:
            raise EOFError("WebSocket closed by daemon")
        if opcode == 0x9:
            send_frame(0xA, data)
            continue
        if opcode == 0xA:
            continue
        if opcode == 0x0:
            frag_parts.append(data)
            if fin:
                full = b"".join(frag_parts)
                frag_parts = []
                if frag_opcode == 0x1:
                    return json.loads(full.decode("utf-8"))
            continue
        if opcode in (0x1, 0x2):
            if fin:
                if opcode == 0x1:
                    return json.loads(data.decode("utf-8"))
            else:
                frag_opcode = opcode
                frag_parts = [data]

send_json({
    "type": "hello",
    "clientId": "cid_portal_installer",
    "clientType": "cli",
    "protocolVersion": 1,
    "capabilities": {},
})

def unwrap(msg):
    if isinstance(msg, dict) and msg.get("type") == "session" and isinstance(msg.get("message"), dict):
        return msg["message"]
    return msg

def wait_for_response(req_id, resp_type, max_msgs=80):
    for _ in range(max_msgs):
        m = unwrap(recv_json())
        t = m.get("type")
        payload = m.get("payload") if isinstance(m.get("payload"), dict) else {}
        if t == resp_type and payload.get("requestId") == req_id:
            return payload, None
        if t == "rpc_error" and payload.get("requestId") == req_id:
            return None, payload.get("error") or payload
    return None, f"Timed out waiting for {resp_type}"

status_ok = False
for _ in range(40):
    m = unwrap(recv_json())
    t = m.get("type")
    if t == "status":
        status_ok = True
        break
    if t == "hello.rejected":
        print(f"Daemon rejected hello: {m}")
        sys.exit(4)
if not status_ok:
    print("Did not receive daemon status after hello")
    sys.exit(4)

if need_cfg_reload:
    send_json({
        "type": "session",
        "message": {
            "type": "daemon.config.reload.request",
            "requestId": "portal_reload_cfg",
        },
    })
    wait_for_response("portal_reload_cfg", "daemon.config.reload.response", 40)

if existing_plugin is not None and existing_path == dest:
    send_json({
        "type": "session",
        "message": {
            "type": "plugin.reload.request",
            "requestId": "portal_reload_1",
            "pluginId": "paseo-portal",
        },
    })
    payload, rpc_err = wait_for_response("portal_reload_1", "plugin.reload.response")
    if rpc_err is not None:
        print(f"Daemon reload rpc_error: {rpc_err}")
        sys.exit(5)
    plugin = (payload or {}).get("plugin") or {}
else:
    if existing_plugin is not None:
        send_json({
            "type": "session",
            "message": {
                "type": "plugin.remove.request",
                "requestId": "portal_rm_1",
                "pluginId": "paseo-portal",
            },
        })
        wait_for_response("portal_rm_1", "plugin.remove.response", 40)
    send_json({
        "type": "session",
        "message": {
            "type": "plugin.directory.install.request",
            "requestId": "portal_install_1",
            "path": dest,
            "id": "paseo-portal",
        },
    })
    payload, rpc_err = wait_for_response("portal_install_1", "plugin.directory.install.response")
    if rpc_err is not None:
        print(f"Daemon rpc_error: {rpc_err}")
        sys.exit(5)
    plugin = (payload or {}).get("plugin") or {}

err = plugin.get("error")
if err:
    print(f"Daemon plugin error: {err}")
    sys.exit(5)
print(f"[PORTAL_LOG] Daemon socket installed plugin status={plugin.get('status')}")
send_frame(0x8, b"")
sock.close()
sys.exit(0)
`.trim();

export function buildPosixInstallScript(mode: "argv" | "stdin" = "argv"): string {
  const receivePayload =
    mode === "argv"
      ? `
EXPECTED_BYTES="\${1:-0}"
if [ "$#" -gt 0 ]; then shift; fi
: > "$TMP_B64" || fail "Cannot create temp file in /tmp"
if [ "$#" -eq 0 ]; then
  fail "Missing install archive arguments"
fi
log "Receiving archive via argv ($# chunks, expected \${EXPECTED_BYTES} bytes)..."
for part in "$@"; do
  printf '%s' "$part" >> "$TMP_B64" || fail "Failed writing archive chunk"
done
`.trim()
      : `
EXPECTED_BYTES="\${1:-0}"
stty -echo 2>/dev/null || true
: > "$TMP_B64" || fail "Cannot create temp file in /tmp"
log "Ready for ACKed stdin transfer (expected \${EXPECTED_BYTES} bytes)"
printf '\\n__PORTAL_READY__\\n'
while IFS= read -r raw_line; do
  clean_line="$(printf '%s' "$raw_line" | tr -d ' \\t\\r\\n')"
  case "$clean_line" in
    "") continue ;;
    __PORTAL_EOF__) break ;;
    __PORTAL_CHUNK_*__:*)
      idx="\${clean_line#__PORTAL_CHUNK_}"
      idx="\${idx%%__:*}"
      payload="\${clean_line#__PORTAL_CHUNK_\${idx}__:}"
      printf '%s' "$payload" >> "$TMP_B64" || fail "Failed writing stdin chunk $idx"
      printf '\\n__PORTAL_ACK_%s__\\n' "$idx"
      ;;
    *)
      printf '%s' "$clean_line" >> "$TMP_B64" || fail "Failed writing stdin line"
      ;;
  esac
done
`.trim();

  const encodedPython = encodeUtf8Base64(PYTHON_OWNER_SOCKET_INSTALLER);

  return `
set -e
TMP_B64="/tmp/paseo-portal-$$.b64"
TMP_TAR="/tmp/paseo-portal-$$.tar.gz"
TMP_PY="/tmp/paseo-portal-$$.py"
PASEO_DIR="\${PASEO_HOME:-$HOME/.paseo}"
DEST="$PASEO_DIR/portal-pkg/paseo-portal"
HOLD_SEC="\${PORTAL_EXIT_HOLD_SEC:-8}"

cleanup() {
  rm -f "$TMP_B64" "$TMP_TAR" "$TMP_PY"
}
trap cleanup EXIT

log() {
  printf '[PORTAL_LOG] %s\\n' "$1"
}

fail() {
  printf '[PORTAL_LOG] ERROR: %s\\n' "$1"
  printf '\\n__PORTAL_ERR__:%s\\n' "$1"
  if [ "$HOLD_SEC" -gt 0 ] 2>/dev/null; then sleep "$HOLD_SEC"; fi
  exit 1
}

log "Starting Paseo Portal setup ($(uname -sm 2>/dev/null || echo unknown))"
log "PASEO_HOME=$PASEO_DIR"

${receivePayload}

if base64 -d < "$TMP_B64" > "$TMP_TAR" 2>/dev/null; then
  :
elif base64 -D < "$TMP_B64" > "$TMP_TAR" 2>/dev/null; then
  :
elif base64 --decode < "$TMP_B64" > "$TMP_TAR" 2>/dev/null; then
  :
elif command -v python3 >/dev/null 2>&1 && python3 -m base64 -d < "$TMP_B64" > "$TMP_TAR" 2>/dev/null; then
  :
elif [ -x /usr/bin/python3 ] && /usr/bin/python3 -m base64 -d < "$TMP_B64" > "$TMP_TAR" 2>/dev/null; then
  :
else
  fail "Failed to decode install archive with base64"
fi

ACTUAL_BYTES="$(wc -c < "$TMP_TAR" | tr -d '[:space:]')"
log "Decoded archive: \${ACTUAL_BYTES} bytes (expected \${EXPECTED_BYTES})"
case "$EXPECTED_BYTES" in
  ''|*[!0-9]*) ;;
  *)
    if [ "$EXPECTED_BYTES" -gt 0 ] && [ "$ACTUAL_BYTES" != "$EXPECTED_BYTES" ]; then
      fail "Archive byte mismatch: expected \${EXPECTED_BYTES}, got \${ACTUAL_BYTES}"
    fi
    ;;
esac

rm -rf "$DEST" || fail "Failed to clean previous plugin dir: $DEST"
mkdir -p "$DEST/assets" || fail "Failed to create plugin directory: $DEST"
tar -xzf "$TMP_TAR" -C "$DEST" 2>&1 || fail "Failed to extract plugin archive into $DEST"
cp "$TMP_TAR" "$DEST/assets/self-install.tar.gz" || true
log "Extracted bundle to $DEST"

find_paseo() {
  if command -v paseo >/dev/null 2>&1; then
    command -v paseo
    return 0
  fi
  for cand in \\
    "/Applications/Paseo.app/Contents/Resources/bin/paseo" \\
    "$HOME/Applications/Paseo.app/Contents/Resources/bin/paseo" \\
    "/Applications/Paseo.app/Contents/MacOS/paseo" \\
    "/opt/homebrew/bin/paseo" \\
    "/usr/local/bin/paseo" \\
    "$HOME/.paseo/bin/paseo" \\
    "$HOME/.local/bin/paseo" \\
    "$HOME/.bun/bin/paseo" \\
    "$HOME/.volta/bin/paseo" \\
    "$HOME/.fnm/aliases/default/bin/paseo" \\
    "$HOME/.asdf/shims/paseo" \\
    "$HOME/.local/share/mise/shims/paseo" \\
    "$HOME"/.nvm/versions/node/*/bin/paseo \\
    "$HOME"/.cache/*/bin/paseo \\
    "/Applications/Paseo.app/Contents/Resources"/*/bin/paseo; do
    if [ -f "$cand" ] && [ -x "$cand" ]; then
      printf '%s\\n' "$cand"
      return 0
    fi
  done
  for sh_bin in /bin/zsh /bin/bash; do
    if [ -x "$sh_bin" ]; then
      found="$("$sh_bin" -lc 'command -v paseo 2>/dev/null || true' 2>/dev/null | tail -n 1)"
      case "$found" in
        /*)
          if [ -f "$found" ] && [ -x "$found" ]; then
            printf '%s\\n' "$found"
            return 0
          fi
          ;;
      esac
    fi
  done
  return 1
}

install_via_owner_socket() {
  PY_BIN=""
  if command -v python3 >/dev/null 2>&1; then
    PY_BIN="$(command -v python3)"
  elif [ -x /usr/bin/python3 ]; then
    PY_BIN="/usr/bin/python3"
  else
    return 1
  fi
  log "paseo CLI not found; activating via ownerEndpoint Unix socket using $PY_BIN..."
  printf '%s' '${encodedPython}' > "$TMP_B64"
  if base64 -d < "$TMP_B64" > "$TMP_PY" 2>/dev/null; then
    :
  elif base64 -D < "$TMP_B64" > "$TMP_PY" 2>/dev/null; then
    :
  elif base64 --decode < "$TMP_B64" > "$TMP_PY" 2>/dev/null; then
    :
  else
    "$PY_BIN" -m base64 -d < "$TMP_B64" > "$TMP_PY" 2>/dev/null || return 1
  fi
  "$PY_BIN" "$TMP_PY" "$PASEO_DIR" "$DEST" 2>&1
}

PASEO_BIN="$(find_paseo || true)"
if [ -n "$PASEO_BIN" ]; then
  log "Found paseo CLI: $PASEO_BIN"
  PLUGINS_ENABLED_OUT="$("$PASEO_BIN" daemon config get pluginsEnabled 2>/dev/null || true)"
  if ! printf '%s' "$PLUGINS_ENABLED_OUT" | tr -d ' \\t\\r\\n' | grep -qF '"value":true'; then
    log "Enabling Paseo plugin runtime (pluginsEnabled=true)..."
    "$PASEO_BIN" daemon config set pluginsEnabled true 2>&1 || true
    "$PASEO_BIN" reload 2>&1 || true
  fi

  PLUGIN_LS_JSON="$("$PASEO_BIN" plugin ls --json 2>/dev/null || true)"
  if printf '%s' "$PLUGIN_LS_JSON" | grep -qF "$DEST"; then
    log "Reloading existing paseo-portal..."
    "$PASEO_BIN" plugin enable paseo-portal 2>&1 || true
    if ! "$PASEO_BIN" plugin reload paseo-portal 2>&1; then
      log "Reload failed; reinstalling from $DEST..."
      "$PASEO_BIN" plugin remove paseo-portal 2>&1 || true
      "$PASEO_BIN" plugin install "$DEST" 2>&1 || fail "paseo plugin install failed"
    fi
  elif printf '%s' "$PLUGIN_LS_JSON" | tr -d ' \\t\\r\\n' | grep -qF '"id":"paseo-portal"'; then
    log "Replacing existing paseo-portal with $DEST..."
    "$PASEO_BIN" plugin remove paseo-portal 2>&1 || true
    "$PASEO_BIN" plugin install "$DEST" 2>&1 || fail "paseo plugin install failed"
  else
    log "Installing paseo-portal from $DEST..."
    "$PASEO_BIN" plugin install "$DEST" 2>&1 || fail "paseo plugin install failed"
  fi

  PLUGIN_STATUS_JSON="$("$PASEO_BIN" plugin ls paseo-portal --json 2>/dev/null || true)"
  if printf '%s' "$PLUGIN_STATUS_JSON" | tr -d ' \\t\\r\\n' | grep -qF '"status":"disabled"'; then
    log "Plugin installed as disabled; enabling plugin runtime and retrying..."
    "$PASEO_BIN" daemon config set pluginsEnabled true 2>&1 || true
    "$PASEO_BIN" reload 2>&1 || true
    "$PASEO_BIN" plugin enable paseo-portal 2>&1 || true
    PLUGIN_STATUS_JSON="$("$PASEO_BIN" plugin ls paseo-portal --json 2>/dev/null || true)"
  fi
  if printf '%s' "$PLUGIN_STATUS_JSON" | tr -d ' \\t\\r\\n' | grep -qF '"status":"failed"'; then
    log "Plugin failed to start; printing recent logs:"
    "$PASEO_BIN" plugin logs paseo-portal 2>&1 || true
    fail "paseo-portal failed to start on target host"
  fi
else
  log "paseo CLI not found in PATH or standard locations; trying daemon socket fallback..."
  install_via_owner_socket || fail "Could not locate paseo CLI binary and daemon socket fallback failed"
fi

log "Activation succeeded"
printf '\\n__PORTAL_INSTALL_OK__\\n'
if [ "$HOLD_SEC" -gt 0 ] 2>/dev/null; then sleep "$HOLD_SEC"; fi
`.trim();
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractCapturedLines(raw: unknown): string[] {
  if (typeof raw === "string") {
    return raw.split(/\r?\n/);
  }
  if (raw && typeof raw === "object") {
    const obj = raw as {
      output?: unknown;
      text?: unknown;
      content?: unknown;
      lines?: unknown;
      payload?: { lines?: unknown };
    };
    if (Array.isArray(obj.lines)) return obj.lines.map(String);
    if (Array.isArray(obj.payload?.lines)) return obj.payload.lines.map(String);
    if (typeof obj.output === "string") return obj.output.split(/\r?\n/);
    if (typeof obj.text === "string") return obj.text.split(/\r?\n/);
    if (typeof obj.content === "string") return obj.content.split(/\r?\n/);
  }
  return [];
}

function parseErrorSentinel(text: string): string | null {
  const marker = "__PORTAL_ERR__:";
  const idx = text.indexOf(marker);
  if (idx === -1) return null;
  const line = text.slice(idx + marker.length).split(/\r?\n/)[0]?.trim();
  return line || "Plugin installation failed on target host";
}

function formatReadableLogs(rawLines: readonly string[]): string[] {
  return rawLines
    .map((line) => line.replace(/\r/g, "").trimEnd())
    .filter((line) => line.length > 0)
    .filter(
      (line) =>
        !line.includes("__PORTAL_CHUNK_") &&
        !line.includes("__PORTAL_ACK_") &&
        line.trim() !== "__PORTAL_READY__" &&
        line.trim() !== "__PORTAL_EOF__",
    );
}

export async function installPortalToPeerHost(input: {
  targetServerId: string;
  fetchBundle: () => Promise<SelfInstallBundle>;
  onStage?: (stage: PeerInstallStage) => void;
  onLog?: (lines: string[]) => void;
  getClient?: typeof getPaseoClient;
  pollIntervalMs?: number;
  readyTimeoutMs?: number;
  ackTimeoutMs?: number;
  installTimeoutMs?: number;
}): Promise<{ logs: string[] }> {
  const pollIntervalMs = input.pollIntervalMs ?? 300;
  const readyTimeoutMs = input.readyTimeoutMs ?? 8_000;
  const ackTimeoutMs = input.ackTimeoutMs ?? 8_000;
  const installTimeoutMs = input.installTimeoutMs ?? 45_000;

  let collectedLogs: string[] = [];
  let lastDigest = "";

  const emitSyntheticLog = (line: string) => {
    collectedLogs = [...collectedLogs, line];
    lastDigest = collectedLogs.join("\n");
    input.onLog?.(collectedLogs);
  };

  const updateCapturedLogs = (rawLines: readonly string[]): string => {
    const joinedRaw = rawLines.join("\n");
    const readable = formatReadableLogs(rawLines);
    const digest = readable.join("\n");
    if (digest && digest !== lastDigest) {
      collectedLogs = readable;
      lastDigest = digest;
      input.onLog?.(collectedLogs);
    }
    return joinedRaw;
  };

  input.onStage?.("bundling");
  const bundle = await input.fetchBundle();
  emitSyntheticLog(
    `[PORTAL_LOG] Bundle ready: v${bundle.version} (${(bundle.byteLength / 1024).toFixed(1)} KB)`,
  );

  input.onStage?.("connecting");
  const client = (input.getClient ?? getPaseoClient)(input.targetServerId);

  let workspaceId: string | null = null;
  let createdTempWorkspaceId: string | null = null;
  let term: {
    write: (data: string) => number;
    capture: (opts?: { start?: number; end?: number; stripAnsi?: boolean }) => Promise<unknown>;
    kill: () => Promise<void>;
  } | null = null;

  const captureNow = async (): Promise<string> => {
    if (!term) return "";
    const raw = await term.capture({ start: 0, stripAnsi: true });
    const lines = extractCapturedLines(raw);
    return updateCapturedLogs(lines);
  };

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

    const argChunks = chunkBase64Args(bundle.tarGzBase64, 16_384);
    const argvScript = buildPosixInstallScript("argv");
    let transferMode: "argv" | "stdin" = "argv";

    input.onStage?.("transferring");
    try {
      term = await client.terminals.create({
        workspaceId,
        name: "Paseo Portal Setup",
        command: "/bin/sh",
        args: [
          "-c",
          argvScript,
          "portal-setup",
          String(bundle.byteLength),
          ...argChunks,
        ],
      });
    } catch (createErr) {
      transferMode = "stdin";
      emitSyntheticLog(
        `[PORTAL_LOG] argv transport rejected (${createErr instanceof Error ? createErr.message : String(createErr)}); falling back to ACKed stdin transfer...`,
      );
      const stdinScript = buildPosixInstallScript("stdin");
      term = await client.terminals.create({
        workspaceId,
        name: "Paseo Portal Setup",
        command: "/bin/sh",
        args: ["-c", stdinScript, "portal-setup", String(bundle.byteLength)],
      });
    }

    if (transferMode === "stdin") {
      const readyDeadline = Date.now() + readyTimeoutMs;
      let readySeen = false;
      while (Date.now() < readyDeadline) {
        const text = await captureNow();
        const errMsg = parseErrorSentinel(text);
        if (errMsg) throw new PeerInstallError(errMsg, collectedLogs);
        if (text.includes("__PORTAL_READY__")) {
          readySeen = true;
          break;
        }
        await delay(pollIntervalMs);
      }
      if (!readySeen) {
        throw new PeerInstallError("Timed out waiting for remote setup terminal", collectedLogs);
      }

      const chunks = chunkBase64AckChunks(bundle.tarGzBase64, 384);
      for (let idx = 0; idx < chunks.length; idx++) {
        const ackToken = `__PORTAL_ACK_${idx}__`;
        term.write(`__PORTAL_CHUNK_${idx}__:${chunks[idx]}\n`);
        const ackDeadline = Date.now() + ackTimeoutMs;
        let ackSeen = false;
        while (Date.now() < ackDeadline) {
          const text = await captureNow();
          const errMsg = parseErrorSentinel(text);
          if (errMsg) throw new PeerInstallError(errMsg, collectedLogs);
          if (text.includes(ackToken)) {
            ackSeen = true;
            break;
          }
          await delay(Math.min(pollIntervalMs, 150));
        }
        if (!ackSeen) {
          throw new PeerInstallError(
            `Timed out waiting for transfer ACK ${idx + 1}/${chunks.length}`,
            collectedLogs,
          );
        }
      }
      term.write("__PORTAL_EOF__\n");
    }

    input.onStage?.("activating");
    const installDeadline = Date.now() + installTimeoutMs;
    while (Date.now() < installDeadline) {
      const text = await captureNow();
      if (text.includes("__PORTAL_INSTALL_OK__")) {
        input.onStage?.("done");
        return { logs: collectedLogs };
      }
      const errMsg = parseErrorSentinel(text);
      if (errMsg) {
        throw new PeerInstallError(errMsg, collectedLogs);
      }
      await delay(pollIntervalMs);
    }

    await captureNow().catch(() => undefined);
    throw new PeerInstallError(
      "Timed out waiting for plugin activation on target host",
      collectedLogs,
    );
  } catch (err) {
    await captureNow().catch(() => undefined);
    if (err instanceof PeerInstallError) {
      throw new PeerInstallError(err.message, collectedLogs);
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new PeerInstallError(msg, collectedLogs);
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
