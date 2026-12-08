#!/bin/zsh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_DIR="${MAC_MCP_CONFIG_DIR:-$HOME/.config/mac-mcp}"
LABEL_PREFIX="${MAC_MCP_LABEL_PREFIX:-local.mac-mcp}"

exec "$REPO_DIR/.venv/bin/python3" - "$REPO_DIR" "$CONFIG_DIR" "$LABEL_PREFIX" <<'PYEOF'
import json
import os
import stat
import subprocess
import sys
import urllib.error
import urllib.request

repo_dir, config_dir, label_prefix = sys.argv[1:4]
failures = []

def ok(msg):
    print(f"[PASS] {msg}")

def warn(msg):
    print(f"[WARN] {msg}")

def fail(msg):
    print(f"[FAIL] {msg}")
    failures.append(msg)

def parse_kv(path):
    res = {}
    if not os.path.isfile(path):
        return res
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            res[k.strip()] = v.strip().strip('"').strip("'")
    return res

cfg = parse_kv(os.path.join(config_dir, "config.env"))
auth = parse_kv(os.path.join(config_dir, "auth.env"))
token = auth.get("MCP_PROXY_AUTH_TOKEN", "")
host = cfg.get("MCP_HOST", "127.0.0.1")
port = cfg.get("MCP_PORT", "8765")
public_host = cfg.get("MCP_PUBLIC_HOST", "")
base = f"http://{host}:{port}"

# 1. File permissions
if os.path.isdir(config_dir):
    mode = stat.S_IMODE(os.stat(config_dir).st_mode)
    if mode & 0o077:
        fail(f"{config_dir} permissions too open ({oct(mode)}); expected 0700")
    else:
        ok(f"Config dir permissions OK ({oct(mode)})")
else:
    fail(f"Missing config dir: {config_dir}")

auth_path = os.path.join(config_dir, "auth.env")
if os.path.isfile(auth_path):
    mode = stat.S_IMODE(os.stat(auth_path).st_mode)
    if mode & 0o077:
        fail(f"{auth_path} permissions too open ({oct(mode)}); expected 0600")
    else:
        ok(f"auth.env permissions OK ({oct(mode)})")
else:
    fail(f"Missing auth.env: {auth_path}")

if not token:
    fail("MCP_PROXY_AUTH_TOKEN is empty")
    sys.exit(1)

# 2. LaunchAgent check
uid = os.getuid()
res = subprocess.run(
    ["launchctl", "print", f"gui/{uid}/{label_prefix}"],
    capture_output=True,
    text=True,
)
if res.returncode == 0 and "state = running" in res.stdout:
    ok(f"LaunchAgent gui/{uid}/{label_prefix} is running")
else:
    warn(f"LaunchAgent gui/{uid}/{label_prefix} not running (may be running manually or --skip-launchd)")

# 3. Unauthenticated /status must return 401
try:
    urllib.request.urlopen(urllib.request.Request(f"{base}/status"), timeout=5)
    fail("Unauthenticated /status succeeded — Bearer auth is NOT enforced!")
except urllib.error.HTTPError as e:
    if e.code == 401:
        ok("Unauthenticated /status rejected with HTTP 401")
    else:
        fail(f"Unauthenticated /status returned HTTP {e.code}, expected 401")
except Exception as e:
    fail(f"Could not reach {base}/status: {e}")
    sys.exit(1)

# 4. Authenticated /status must list configured servers
def http_json(url, payload=None, extra_headers=None):
    headers = {"Authorization": f"Bearer {token}", "User-Agent": "mac-mcp-doctor/1.0"}
    if extra_headers:
        headers.update(extra_headers)
    data = None
    method = "GET"
    if payload is not None:
        data = json.dumps(payload).encode("utf-8")
        headers["Content-Type"] = "application/json"
        headers["Accept"] = "application/json, text/event-stream"
        method = "POST"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status, json.loads(r.read().decode("utf-8"))

try:
    st, status_data = http_json(f"{base}/status")
    instances = status_data.get("server_instances", {})
    ok(f"Authenticated /status HTTP {st}: {instances}")
except Exception as e:
    fail(f"Authenticated /status failed: {e}")
    instances = {}

servers_cfg_path = os.path.join(config_dir, "servers.json")
expected_servers = []
if os.path.isfile(servers_cfg_path):
    with open(servers_cfg_path, encoding="utf-8") as f:
        expected_servers = list(json.load(f).get("mcpServers", {}).keys())

for srv in expected_servers:
    if instances.get(srv) != "configured":
        fail(f"Expected server '{srv}' to be configured, got: {instances.get(srv)}")

# 5. MCP JSON-RPC tools/list & allowlist enforcement
if "fs" in expected_servers:
    try:
        st, resp = http_json(f"{base}/servers/fs/mcp", {"jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {}})
        names = [t["name"] for t in resp["result"]["tools"]]
        expected_fs = {"read_text_file", "write_file", "append_file", "edit_file"}
        if set(names) == expected_fs:
            ok(f"/servers/fs/mcp tools/list HTTP {st}: {names}")
        else:
            fail(f"/servers/fs/mcp unexpected tools: {names}")
    except Exception as e:
        fail(f"/servers/fs/mcp tools/list failed: {e}")

if "shell" in expected_servers:
    try:
        st, resp = http_json(f"{base}/servers/shell/mcp", {"jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}})
        names = [t["name"] for t in resp["result"]["tools"]]
        expected_sh = {"shell_execute", "process_get_execution", "read_execution_output"}
        if set(names) == expected_sh:
            ok(f"/servers/shell/mcp tools/list HTTP {st}: {names}")
        else:
            fail(f"/servers/shell/mcp unexpected tools: {names}")

        # Verify timeout_seconds=10 clamping fix works cleanly
        st, call_resp = http_json(
            f"{base}/servers/shell/mcp",
            {
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": {"name": "shell_execute", "arguments": {"command": "echo doctor_ok", "timeout_seconds": 10}},
            },
        )
        text = call_resp["result"]["content"][0]["text"]
        if not call_resp["result"].get("isError") and "doctor_ok" in text:
            ok("/servers/shell/mcp shell_execute (timeout_seconds=10) succeeded")
        else:
            fail(f"/servers/shell/mcp shell_execute returned error: {text[:160]}")
    except Exception as e:
        fail(f"/servers/shell/mcp verification failed: {e}")

# 6. Optional public hostname check (Cloudflare Tunnel)
if public_host:
    try:
        st, resp = http_json(
            f"https://{public_host}/servers/fs/mcp",
            {"jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": {}},
        )
        ok(f"Public https://{public_host}/servers/fs/mcp HTTP {st} ({len(resp['result']['tools'])} tools)")
    except urllib.error.HTTPError as e:
        if e.code in (302, 403):
            warn(f"Public https://{public_host} returned HTTP {e.code} (expected if Cloudflare Access gates direct calls)")
        else:
            fail(f"Public https://{public_host} returned HTTP {e.code}")
    except Exception as e:
        fail(f"Public https://{public_host} check failed: {e}")

if failures:
    print(f"\nDoctor finished with {len(failures)} failure(s).")
    sys.exit(1)

print("\nAll doctor checks passed!")
PYEOF
