#!/bin/zsh
set -euo pipefail

CONFIG_DIR="${MAC_MCP_CONFIG_DIR:-$HOME/.config/mac-mcp}"
STATE_DIR="${MAC_MCP_STATE_DIR:-$HOME/.local/state/mac-mcp}"
LOG_DIR="${MAC_MCP_LOG_DIR:-$HOME/Library/Logs/mac-mcp}"
LAUNCHAGENTS_DIR="$HOME/Library/LaunchAgents"
LABEL_PREFIX="local.mac-mcp"
PURGE=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --label-prefix) LABEL_PREFIX="$2"; shift 2 ;;
    --purge) PURGE=1; shift ;;
    -h|--help)
      echo "Usage: scripts/uninstall.sh [--label-prefix local.mac-mcp] [--purge]"
      exit 0
      ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

UID_NUM="$(id -u)"
for lbl in "$LABEL_PREFIX" "${LABEL_PREFIX}-tunnel"; do
  launchctl bootout "gui/$UID_NUM/$lbl" 2>/dev/null || true
  rm -f "$LAUNCHAGENTS_DIR/${lbl}.plist"
  echo "Removed LaunchAgent: $lbl"
done

if [[ "$PURGE" -eq 1 ]]; then
  rm -rf "$CONFIG_DIR" "$STATE_DIR" "$LOG_DIR"
  echo "Purged $CONFIG_DIR, $STATE_DIR, and $LOG_DIR"
else
  echo "Kept config ($CONFIG_DIR) and logs ($LOG_DIR). Pass --purge to delete them."
fi
