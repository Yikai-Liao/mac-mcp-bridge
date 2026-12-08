#!/bin/zsh
set -euo pipefail

umask 077

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_DIR="${MAC_MCP_CONFIG_DIR:-$HOME/.config/mac-mcp}"
STATE_DIR="${MAC_MCP_STATE_DIR:-$HOME/.local/state/mac-mcp}"

mkdir -p "$STATE_DIR/logs"
chmod 700 "$STATE_DIR" "$STATE_DIR/logs" 2>/dev/null || true

# Safe key=value parser (never executes config files with `source`)
read_kv_file() {
  local file="$1"
  [[ -f "$file" ]] || return 0
  local line key val
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    [[ "$line" == *"="* ]] || continue
    key="${line%%=*}"
    val="${line#*=}"
    # Strip optional matching single/double quotes
    if [[ "$val" == \"*\" && "$val" == *\" ]]; then
      val="${val#\"}"
      val="${val%\"}"
    elif [[ "$val" == \'*\' && "$val" == *\' ]]; then
      val="${val#\'}"
      val="${val%\'}"
    fi
    case "$key" in
      MCP_HOST|MCP_PORT|MCP_PUBLIC_HOST|MCP_ALLOW_ORIGINS|NODE_BIN|MCP_TMP_RETENTION_HOURS|MCP_SHIM_DEBUG|MCP_PROXY_AUTH_TOKEN)
        typeset -g "$key=$val"
        ;;
    esac
  done < "$file"
}

MCP_HOST="127.0.0.1"
MCP_PORT="8765"
MCP_PUBLIC_HOST=""
MCP_ALLOW_ORIGINS=""
NODE_BIN=""
MCP_TMP_RETENTION_HOURS="24"
MCP_SHIM_DEBUG="0"
MCP_PROXY_AUTH_TOKEN=""

read_kv_file "$CONFIG_DIR/config.env"
read_kv_file "$CONFIG_DIR/auth.env"

if [[ -z "$MCP_PROXY_AUTH_TOKEN" ]]; then
  echo "ERROR: MCP_PROXY_AUTH_TOKEN is missing in $CONFIG_DIR/auth.env" >&2
  exit 1
fi

if [[ ! -f "$CONFIG_DIR/servers.json" ]]; then
  echo "ERROR: $CONFIG_DIR/servers.json not found. Run scripts/setup.sh first." >&2
  exit 1
fi

# Build a clean PATH covering Apple Silicon, Intel, and detected Node bin
NODE_DIR=""
if [[ -n "$NODE_BIN" && -x "$NODE_BIN" ]]; then
  NODE_DIR="$(dirname "$NODE_BIN")"
fi
CLEAN_PATH="${NODE_DIR:+${NODE_DIR}:}$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# Sweep orphaned temp shell output files older than MCP_TMP_RETENTION_HOURS
TMP_SHELL_ROOT="/tmp/mcp-shell-files"
if [[ -d "$TMP_SHELL_ROOT" && -O "$TMP_SHELL_ROOT" ]]; then
  chmod 700 "$TMP_SHELL_ROOT" 2>/dev/null || true
  if [[ -d "$TMP_SHELL_ROOT/output" && "$MCP_TMP_RETENTION_HOURS" =~ ^[0-9]+$ && "$MCP_TMP_RETENTION_HOURS" -gt 0 ]]; then
    find "$TMP_SHELL_ROOT/output" -maxdepth 1 -type f -mmin "+$((MCP_TMP_RETENTION_HOURS * 60))" -delete 2>/dev/null || true
  fi
fi

# Export only a clean allowlisted environment for mcp-proxy & child servers.
# mcp-proxy itself strips MCP_PROXY_AUTH_TOKEN before spawning stdio children.
export HOME
export USER="${USER:-$(id -un)}"
export LOGNAME="${LOGNAME:-$USER}"
export SHELL="${SHELL:-/bin/zsh}"
export LANG="${LANG:-en_US.UTF-8}"
export PATH="$CLEAN_PATH"
export MCP_PROXY_AUTH_TOKEN
export MCP_SHIM_DEBUG
export MCP_TMP_RETENTION_HOURS

ARGS=(
  --host "$MCP_HOST"
  --port "$MCP_PORT"
  --stateless
  --initialization-timeout 30
  --cwd "$STATE_DIR"
  --pass-environment
  --named-server-config "$CONFIG_DIR/servers.json"
)

if [[ -n "$MCP_PUBLIC_HOST" ]]; then
  ARGS+=(--allowed-host "$MCP_PUBLIC_HOST")
fi

if [[ -n "$MCP_ALLOW_ORIGINS" ]]; then
  IFS=',' read -rA ORIGINS <<< "$MCP_ALLOW_ORIGINS"
  for origin in "${ORIGINS[@]}"; do
    origin="${origin## }"
    origin="${origin%% }"
    [[ -n "$origin" ]] && ARGS+=(--allow-origin "$origin")
  done
fi

exec "$REPO_DIR/.venv/bin/mcp-proxy" "${ARGS[@]}"
