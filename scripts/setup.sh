#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_DIR="${MAC_MCP_CONFIG_DIR:-$HOME/.config/mac-mcp}"
STATE_DIR="${MAC_MCP_STATE_DIR:-$HOME/.local/state/mac-mcp}"
LOG_DIR="${MAC_MCP_LOG_DIR:-$HOME/Library/Logs/mac-mcp}"
LAUNCHAGENTS_DIR="$HOME/Library/LaunchAgents"

MODE="local"
ROOT_DIR="$HOME/mcp-workspace"
FS_ONLY=0
MCP_HOST="127.0.0.1"
MCP_PORT="8765"
MCP_PUBLIC_HOST=""
MCP_ALLOW_ORIGINS=""
TUNNEL_TOKEN_FILE=""
TUNNEL_PROTOCOL="http2"
TUNNEL_LOGLEVEL="warn"
LABEL_PREFIX="local.mac-mcp"
ROTATE_TOKEN=0
SKIP_LAUNCHD=0
JSON_OUT=0

usage() {
  cat <<'EOF'
Usage: scripts/setup.sh [options]

Options:
  --mode local|cloudflare      Deployment mode (default: local)
  --root <dir>                 Allowed filesystem & default shell root (default: ~/mcp-workspace)
  --fs-only                    Only enable filesystem MCP server (disable shell execution)
  --port <port>                Local bind port on 127.0.0.1 (default: 8765)
  --public-host <hostname>     Public hostname routed via Cloudflare Tunnel (e.g. mac-mcp.example.com)
  --allow-origins <csv>        Optional comma-separated CORS origins (default: empty)
  --tunnel-token-file <path>   Path to Cloudflare Tunnel connector token (copied to ~/.config/mac-mcp/)
  --tunnel-protocol http2|quic Tunnel transport protocol (default: http2 — recommended over VPN/TUN)
  --tunnel-loglevel <level>    cloudflared log level: warn|info|error (default: warn)
  --label-prefix <prefix>      LaunchAgent label prefix (default: local.mac-mcp)
  --rotate-token               Regenerate MCP_PROXY_AUTH_TOKEN even if one already exists
  --skip-launchd               Install dependencies and render configs without loading LaunchAgents
  --json                       Print machine-readable JSON summary (never includes secrets)
  -h, --help                   Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --root) ROOT_DIR="$2"; shift 2 ;;
    --fs-only) FS_ONLY=1; shift ;;
    --port) MCP_PORT="$2"; shift 2 ;;
    --public-host) MCP_PUBLIC_HOST="$2"; shift 2 ;;
    --allow-origins) MCP_ALLOW_ORIGINS="$2"; shift 2 ;;
    --tunnel-token-file) TUNNEL_TOKEN_FILE="$2"; shift 2 ;;
    --tunnel-protocol) TUNNEL_PROTOCOL="$2"; shift 2 ;;
    --tunnel-loglevel) TUNNEL_LOGLEVEL="$2"; shift 2 ;;
    --label-prefix) LABEL_PREFIX="$2"; shift 2 ;;
    --rotate-token) ROTATE_TOKEN=1; shift ;;
    --skip-launchd) SKIP_LAUNCHD=1; shift ;;
    --json) JSON_OUT=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() {
  if [[ "$JSON_OUT" -eq 0 ]]; then
    echo "$@"
  else
    echo "$@" >&2
  fi
}

if [[ "$MODE" != "local" && "$MODE" != "cloudflare" ]]; then
  echo "ERROR: --mode must be 'local' or 'cloudflare'" >&2
  exit 2
fi

if [[ "$MODE" == "cloudflare" && -z "$MCP_PUBLIC_HOST" ]]; then
  echo "ERROR: --public-host is required when --mode cloudflare" >&2
  exit 2
fi

if ! [[ "$MCP_PORT" =~ ^[0-9]+$ ]] || (( MCP_PORT < 1 || MCP_PORT > 65535 )); then
  echo "ERROR: invalid --port: $MCP_PORT" >&2
  exit 2
fi

# 1. Detect a stable Node.js >= 20 binary (launchd does NOT load shell rc files)
detect_node() {
  local candidates=(
    "$HOME/.local/share/fnm/aliases/default/bin/node"
    "$HOME/.volta/bin/node"
    "/opt/homebrew/bin/node"
    "/usr/local/bin/node"
  )
  local cmd_node
  cmd_node="$(command -v node 2>/dev/null || true)"
  if [[ -n "$cmd_node" ]]; then
    candidates+=("$cmd_node")
  fi
  local c ver major
  for c in "${candidates[@]}"; do
    if [[ -x "$c" ]]; then
      ver="$("$c" -v 2>/dev/null || true)"
      major="${ver#v}"
      major="${major%%.*}"
      if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 20 )); then
        echo "$c"
        return 0
      fi
    fi
  done
  return 1
}

NODE_BIN="$(detect_node || true)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: Node.js >= 20 not found. Install via Homebrew (brew install node) or fnm/volta." >&2
  exit 1
fi
if [[ "$NODE_BIN" == *"fnm_multishells"* ]]; then
  echo "WARN: Detected ephemeral fnm_multishells node path ($NODE_BIN). Prefer ~/.local/share/fnm/aliases/default/bin/node or Homebrew node." >&2
fi
NODE_DIR="$(dirname "$NODE_BIN")"
export PATH="$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:$PATH"

# 2. Detect Python / uv and install mcp-proxy into .venv
log "[1/5] Installing Python gateway (mcp-proxy)..."
if command -v uv >/dev/null 2>&1; then
  (cd "$REPO_DIR" && uv sync --python 3.12 --quiet 2>/dev/null || uv sync --quiet)
else
  PY_BIN=""
  for py in /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12 /opt/homebrew/bin/python3.13 /usr/local/bin/python3.13 /opt/homebrew/bin/python3 /usr/local/bin/python3 "$(command -v python3 2>/dev/null || true)"; do
    if [[ -n "$py" && -x "$py" ]]; then
      if "$py" -c 'import sys; raise SystemExit(0 if (3, 12) <= sys.version_info < (3, 14) else 1)' 2>/dev/null; then
        PY_BIN="$py"
        break
      fi
    fi
  done
  if [[ -z "$PY_BIN" ]]; then
    echo "ERROR: uv or Python >= 3.12 is required (brew install uv)." >&2
    exit 1
  fi
  if [[ ! -x "$REPO_DIR/.venv/bin/mcp-proxy" ]]; then
    "$PY_BIN" -m venv "$REPO_DIR/.venv"
    "$REPO_DIR/.venv/bin/pip" install --quiet --upgrade pip
    "$REPO_DIR/.venv/bin/pip" install --quiet "mcp-proxy==0.15.2"
  fi
fi

# 3. Install Node MCP servers (automatically runs scripts/patch-shell.mjs via postinstall)
log "[2/5] Installing Node MCP servers and applying postinstall patch..."
(cd "$REPO_DIR" && npm install --no-audit --no-fund --silent)

# 4. Prepare secure config & state directories outside the repo
log "[3/5] Writing secure config into $CONFIG_DIR..."
mkdir -p "$CONFIG_DIR" "$STATE_DIR/logs" "$LOG_DIR" "$ROOT_DIR"
chmod 700 "$CONFIG_DIR" "$STATE_DIR" "$STATE_DIR/logs"
ROOT_DIR="$(cd "$ROOT_DIR" && pwd)"

AUTH_FILE="$CONFIG_DIR/auth.env"
TOKEN_ROTATED=0
if [[ "$ROTATE_TOKEN" -eq 1 || ! -f "$AUTH_FILE" ]]; then
  NEW_TOKEN="$(openssl rand -base64 36 | tr '+/' '-_' | tr -d '=')"
  umask 077
  printf 'MCP_PROXY_AUTH_TOKEN=%s\n' "$NEW_TOKEN" > "$AUTH_FILE"
  chmod 600 "$AUTH_FILE"
  TOKEN_ROTATED=1
fi

CONFIG_FILE="$CONFIG_DIR/config.env"
umask 077
cat > "$CONFIG_FILE" <<EOF
MCP_HOST=$MCP_HOST
MCP_PORT=$MCP_PORT
MCP_PUBLIC_HOST=$MCP_PUBLIC_HOST
MCP_ALLOW_ORIGINS=$MCP_ALLOW_ORIGINS
MCP_ROOT_DIR=$ROOT_DIR
NODE_BIN=$NODE_BIN
MCP_TMP_RETENTION_HOURS=24
MCP_SHIM_DEBUG=0
EOF
chmod 600 "$CONFIG_FILE"

# Render servers.json safely via Python (handles any special chars in paths and --fs-only)
"$REPO_DIR/.venv/bin/python3" - "$REPO_DIR/templates/servers.json.tmpl" "$CONFIG_DIR/servers.json" "$NODE_BIN" "$REPO_DIR" "$ROOT_DIR" "$FS_ONLY" <<'PYEOF'
import json, sys

tmpl_path, out_path, node_bin, repo_dir, root_dir, fs_only = sys.argv[1:7]
with open(tmpl_path, "r", encoding="utf-8") as f:
    raw = f.read()

data = json.loads(raw)

def subst(obj):
    if isinstance(obj, str):
        return (
            obj.replace("__NODE_BIN__", node_bin)
               .replace("__REPO_DIR__", repo_dir)
               .replace("__ROOT_DIR__", root_dir)
        )
    if isinstance(obj, list):
        return [subst(x) for x in obj]
    if isinstance(obj, dict):
        return {k: subst(v) for k, v in obj.items()}
    return obj

rendered = subst(data)
if fs_only == "1":
    rendered["mcpServers"].pop("shell", None)

with open(out_path, "w", encoding="utf-8") as f:
    json.dump(rendered, f, indent=2)
    f.write("\n")
PYEOF
chmod 600 "$CONFIG_DIR/servers.json"

chmod 755 "$REPO_DIR/scripts/start-mcp.sh" "$REPO_DIR/scripts/setup.sh" "$REPO_DIR/scripts/doctor.sh" "$REPO_DIR/scripts/uninstall.sh" "$REPO_DIR/scripts/patch-shell.mjs" "$REPO_DIR/src/filter-stdio.mjs" "$REPO_DIR/bin/mac-mcp"

# 5. Optional Cloudflare Tunnel token & binary check
TUNNEL_TOKEN_DEST="$CONFIG_DIR/cloudflared.token"
CLOUDFLARED_BIN=""
TUNNEL_CONFIGURED=0
if [[ "$MODE" == "cloudflare" ]]; then
  for cf in /opt/homebrew/bin/cloudflared /usr/local/bin/cloudflared "$(command -v cloudflared 2>/dev/null || true)"; do
    if [[ -n "$cf" && -x "$cf" ]]; then
      CLOUDFLARED_BIN="$cf"
      break
    fi
  done
  if [[ -z "$CLOUDFLARED_BIN" ]]; then
    echo "ERROR: cloudflared not found. Install with: brew install cloudflared" >&2
    exit 1
  fi
  if [[ -n "$TUNNEL_TOKEN_FILE" ]]; then
    if [[ ! -f "$TUNNEL_TOKEN_FILE" ]]; then
      echo "ERROR: --tunnel-token-file not found: $TUNNEL_TOKEN_FILE" >&2
      exit 1
    fi
    umask 077
    tr -d '\r\n' < "$TUNNEL_TOKEN_FILE" > "$TUNNEL_TOKEN_DEST"
    chmod 600 "$TUNNEL_TOKEN_DEST"
  fi
  if [[ -f "$TUNNEL_TOKEN_DEST" ]]; then
    TUNNEL_CONFIGURED=1
  else
    log "WARN: $TUNNEL_TOKEN_DEST not found yet. Save your Cloudflare Tunnel token there (chmod 600) and re-run setup.sh."
  fi
fi

# 6. Render & bootstrap macOS LaunchAgents
UID_NUM="$(id -u)"
MCP_LABEL="$LABEL_PREFIX"
TUNNEL_LABEL="${LABEL_PREFIX}-tunnel"
MCP_PLIST="$LAUNCHAGENTS_DIR/${MCP_LABEL}.plist"
TUNNEL_PLIST="$LAUNCHAGENTS_DIR/${TUNNEL_LABEL}.plist"

if [[ "$SKIP_LAUNCHD" -eq 0 ]]; then
  log "[4/5] Rendering LaunchAgent plist(s)..."
  mkdir -p "$LAUNCHAGENTS_DIR"

  "$REPO_DIR/.venv/bin/python3" - "$REPO_DIR/templates/local.mac-mcp.plist.tmpl" "$MCP_PLIST" \
    "$MCP_LABEL" "$REPO_DIR" "$STATE_DIR" "$LOG_DIR" <<'PYEOF'
import sys
tmpl, dest, label, repo_dir, state_dir, log_dir = sys.argv[1:7]
text = open(tmpl, encoding="utf-8").read()
text = (
    text.replace("__LAUNCHAGENT_LABEL__", label)
        .replace("__REPO_DIR__", repo_dir)
        .replace("__STATE_DIR__", state_dir)
        .replace("__LOG_DIR__", log_dir)
)
open(dest, "w", encoding="utf-8").write(text)
PYEOF
  plutil -lint "$MCP_PLIST" >/dev/null

  log "[5/5] Bootstrapping launchd service(s) under gui/$UID_NUM..."
  launchctl bootout "gui/$UID_NUM/$MCP_LABEL" 2>/dev/null || true
  sleep 1
  launchctl bootstrap "gui/$UID_NUM" "$MCP_PLIST"

  if [[ "$MODE" == "cloudflare" && "$TUNNEL_CONFIGURED" -eq 1 ]]; then
    "$REPO_DIR/.venv/bin/python3" - "$REPO_DIR/templates/local.mac-mcp-tunnel.plist.tmpl" "$TUNNEL_PLIST" \
      "$TUNNEL_LABEL" "$CLOUDFLARED_BIN" "$TUNNEL_PROTOCOL" "$TUNNEL_LOGLEVEL" "$TUNNEL_TOKEN_DEST" "$LOG_DIR" <<'PYEOF'
import sys
tmpl, dest, label, cf_bin, proto, loglevel, token_file, log_dir = sys.argv[1:9]
text = open(tmpl, encoding="utf-8").read()
text = (
    text.replace("__TUNNEL_LABEL__", label)
        .replace("__CLOUDFLARED_BIN__", cf_bin)
        .replace("__TUNNEL_PROTOCOL__", proto)
        .replace("__TUNNEL_LOGLEVEL__", loglevel)
        .replace("__TUNNEL_TOKEN_FILE__", token_file)
        .replace("__LOG_DIR__", log_dir)
)
open(dest, "w", encoding="utf-8").write(text)
PYEOF
    plutil -lint "$TUNNEL_PLIST" >/dev/null
    launchctl bootout "gui/$UID_NUM/$TUNNEL_LABEL" 2>/dev/null || true
    sleep 1
    launchctl bootstrap "gui/$UID_NUM" "$TUNNEL_PLIST"
  fi
else
  log "[4/5] Skipped LaunchAgent installation (--skip-launchd)."
fi

if [[ "$JSON_OUT" -eq 1 ]]; then
  "$REPO_DIR/.venv/bin/python3" - "$MODE" "$MCP_HOST" "$MCP_PORT" "$MCP_PUBLIC_HOST" "$ROOT_DIR" "$FS_ONLY" "$CONFIG_DIR" "$STATE_DIR" "$LOG_DIR" "$MCP_LABEL" "$TUNNEL_LABEL" "$TUNNEL_CONFIGURED" "$TOKEN_ROTATED" "$SKIP_LAUNCHD" <<'PYEOF'
import json, sys
mode, host, port, pub_host, root_dir, fs_only, cfg, state, logs, mcp_lbl, tun_lbl, tun_ok, tok_rot, skip_ld = sys.argv[1:15]
servers = ["fs"] if fs_only == "1" else ["fs", "shell"]
base_local = f"http://{host}:{port}"
out = {
    "status": "ok",
    "mode": mode,
    "root_dir": root_dir,
    "servers": servers,
    "local_endpoints": {s: f"{base_local}/servers/{s}/mcp" for s in servers},
    "public_endpoints": {s: f"https://{pub_host}/servers/{s}/mcp" for s in servers} if pub_host else {},
    "config_dir": cfg,
    "auth_file": f"{cfg}/auth.env",
    "state_dir": state,
    "log_dir": logs,
    "launchagents": [] if skip_ld == "1" else ([mcp_lbl, tun_lbl] if (mode == "cloudflare" and tun_ok == "1") else [mcp_lbl]),
    "tunnel_configured": tun_ok == "1",
    "token_created_or_rotated": tok_rot == "1",
}
print(json.dumps(out, indent=2))
PYEOF
else
  echo ""
  echo "Setup complete!"
  echo "  Config dir : $CONFIG_DIR (chmod 700)"
  echo "  Auth file  : $AUTH_FILE (chmod 600 — keep secret!)"
  echo "  Root dir   : $ROOT_DIR"
  echo "  Local FS   : http://$MCP_HOST:$MCP_PORT/servers/fs/mcp"
  if [[ "$FS_ONLY" -eq 0 ]]; then
    echo "  Local Shell: http://$MCP_HOST:$MCP_PORT/servers/shell/mcp"
  fi
  if [[ -n "$MCP_PUBLIC_HOST" ]]; then
    echo "  Public FS  : https://$MCP_PUBLIC_HOST/servers/fs/mcp"
    [[ "$FS_ONLY" -eq 0 ]] && echo "  Public Sh  : https://$MCP_PUBLIC_HOST/servers/shell/mcp"
  fi
  echo ""
  echo "Next: run ./bin/mac-mcp doctor"
fi
