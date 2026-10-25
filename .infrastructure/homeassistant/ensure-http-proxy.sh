#!/bin/bash
# One paste for the homeassistant host that is already running.
#
# User data does not re-run, and this host is not an SSM managed node, so
# the copy of homeassistant-apply on disk is still the first-boot script.
# homeassistant-apply.timer runs that script every 60 seconds. This paste:
#   1. Installs homeassistant-http-proxy.py.
#   2. Teaches the on-disk apply script to run it, and to restart the
#      container once when the proxy config changes.
#   3. Stops Home Assistant, writes the http config, and starts it once.
#
# Does not replace the instance. Does not open a port. Does not enable ufw.
# The container uses host networking. cloudflared is a host process pointed
# at 127.0.0.1:8123. The proxy list is loopback, the IPv4-mapped loopback
# address, and the default Docker bridge 172.17.0.0/16.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash ensure-http-proxy.sh" >&2
  exit 1
fi

install -d -m 755 /usr/local/sbin /ha/config
cat >/usr/local/sbin/homeassistant-http-proxy.py <<'HTTP_PROXY_PY_EOF'
#!/usr/bin/env python3
"""Keep Home Assistant's reverse-proxy HTTP settings in force.

The container uses --network host. cloudflared runs on the host and connects
to 127.0.0.1:8123, so the peer is loopback, including the IPv4-mapped
address ::ffff:127.0.0.1. 172.17.0.0/16 is the host's default Docker bridge.
cloudflared does not use that bridge; the range is trusted so a connection
sourced from it is not rejected with HTTP 400.

Home Assistant 2026.10 migrates an http: block in configuration.yaml into
.storage/http one time, as a pending trial, then ignores the YAML. Nothing
confirms that trial, so five minutes later it reverts to a stable config
with no trusted proxies and the public tunnel returns 400. This script
writes the proxy list into the stable slot and marks the migration done.
"""

from __future__ import annotations

import copy
import ipaddress
import json
import os
import sys
from pathlib import Path

# ::ffff:127.0.0.1 is the IPv4-mapped peer host networking can report.
# ipaddress stores that host as ::ffff:7f00:1/128; both strings are the
# same network, and Home Assistant matches the peer against the network.
REQUIRED_PROXIES = (
    "127.0.0.1",
    "::1",
    "::ffff:127.0.0.1",
    "172.17.0.0/16",
)
SERVER_HOST = ["127.0.0.1", "::1"]
HTTP_BLOCK = """\
http:
  server_host:
    - 127.0.0.1
    - "::1"
  use_x_forwarded_for: true
  trusted_proxies:
    - 127.0.0.1
    - "::1"
    - "::ffff:127.0.0.1"
    - 172.17.0.0/16
"""
SEED = """\
homeassistant:
  name: Home
  time_zone: America/Chicago
  unit_system: us_customary

default_config:

""" + HTTP_BLOCK
STORAGE_DEFAULTS = {
    "server_port": 8123,
    "cors_allowed_origins": ["https://cast.home-assistant.io"],
    "login_attempts_threshold": -1,
    "ip_ban_enabled": True,
    "ssl_profile": "modern",
    "use_x_frame_options": True,
    "created_at": "2026-10-25T00:00:00+00:00",
    "error": None,
    "error_message": None,
}


def normalize_proxy(value: object) -> str | None:
    try:
        return str(ipaddress.ip_network(str(value).strip(), strict=False))
    except ValueError:
        return None


def merge_proxies(existing: object) -> list[str]:
    seen: list[str] = []
    present: set[str] = set()
    items = existing if isinstance(existing, list) else []
    for item in list(items) + list(REQUIRED_PROXIES):
        network = normalize_proxy(item)
        if network is None or network in present:
            continue
        present.add(network)
        seen.append(network)
    return seen


def http_block_ok(text: str) -> bool:
    for needle in (
        "use_x_forwarded_for: true",
        "server_host:",
        "127.0.0.1",
        '"::1"',
        "::ffff:127.0.0.1",
        "172.17.0.0/16",
        "default_config:",
    ):
        if needle not in text:
            return False
    return True


def find_http_block(text: str) -> tuple[int, int] | None:
    lines = text.splitlines(keepends=True)
    start = None
    for index, line in enumerate(lines):
        stripped = line.strip()
        if start is None:
            if stripped == "http:" or stripped.startswith("http:#"):
                start = index
            continue
        if stripped == "":
            continue
        if line[0] in " \t":
            continue
        return start, index
    if start is None:
        return None
    return start, len(lines)


def ensure_yaml(text: str) -> str:
    if not text.strip():
        return SEED if SEED.endswith("\n") else SEED + "\n"
    if http_block_ok(text):
        return text
    block = HTTP_BLOCK if HTTP_BLOCK.endswith("\n") else HTTP_BLOCK + "\n"
    found = find_http_block(text)
    if found is None:
        base = text if text.endswith("\n") else text + "\n"
        if "default_config:" not in base:
            base += "\ndefault_config:\n\n"
        elif not base.endswith("\n\n"):
            base += "\n"
        return base + block
    lines = text.splitlines(keepends=True)
    start, end = found
    head = "".join(lines[:start])
    tail = "".join(lines[end:])
    if head and not head.endswith("\n"):
        head += "\n"
    if head and not head.endswith("\n\n"):
        head += "\n"
    if "default_config:" not in head and "default_config:" not in tail:
        head += "default_config:\n\n"
    if tail and not block.endswith("\n\n"):
        block += "\n"
    return head + block + tail


def ensure_slot(slot: dict) -> None:
    for key, value in STORAGE_DEFAULTS.items():
        slot.setdefault(key, value)
    slot["use_x_forwarded_for"] = True
    slot["trusted_proxies"] = merge_proxies(slot.get("trusted_proxies"))
    if "server_host" not in slot:
        slot["server_host"] = list(SERVER_HOST)


def ensure_storage(document: dict | None) -> dict:
    body = copy.deepcopy(document) if isinstance(document, dict) else {}
    version = body.get("version")
    minor = body.get("minor_version")
    try:
        version_n = int(version) if version is not None else 0
    except (TypeError, ValueError):
        version_n = 0
    try:
        minor_n = int(minor) if minor is not None else 0
    except (TypeError, ValueError):
        minor_n = 0
    if version_n < 2:
        version_n = 2
        minor_n = 2
    elif version_n == 2 and minor_n < 2:
        minor_n = 2
    data = body.get("data")
    if not isinstance(data, dict):
        data = {}
    stable = data.get("stable")
    if not isinstance(stable, dict):
        stable = {}
    ensure_slot(stable)
    pending = data.get("pending")
    if isinstance(pending, dict) and pending.get("error") is None:
        ensure_slot(pending)
    data["stable"] = stable
    data["pending"] = pending if isinstance(pending, dict) else None
    data["yaml_migration_done"] = True
    body["version"] = version_n
    body["minor_version"] = minor_n
    body["key"] = "http"
    body["data"] = data
    return body


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(text)
    os.chmod(temporary, 0o644)
    os.replace(temporary, path)


def ensure(config_dir: str) -> str:
    root = Path(config_dir)
    yaml_path = root / "configuration.yaml"
    storage_path = root / ".storage" / "http"
    original_yaml = yaml_path.read_text(encoding="utf-8") if yaml_path.is_file() else ""
    updated_yaml = ensure_yaml(original_yaml)
    if storage_path.is_file():
        try:
            original_storage = json.loads(storage_path.read_text(encoding="utf-8"))
        except json.JSONDecodeError:
            original_storage = None
    else:
        original_storage = None
    updated_storage = ensure_storage(
        original_storage if isinstance(original_storage, dict) else None
    )
    changed = updated_yaml != original_yaml or updated_storage != original_storage
    if updated_yaml != original_yaml:
        _write(yaml_path, updated_yaml)
    if updated_storage != original_storage:
        _write(
            storage_path,
            json.dumps(updated_storage, indent=2) + "\n",
        )
    return "changed" if changed else "unchanged"


def main(argv: list[str]) -> int:
    # Called with sys.argv[1:]. The config directory is the only argument.
    if len(argv) != 1:
        raise SystemExit("usage: homeassistant-http-proxy.py /ha/config")
    sys.stdout.write(ensure(argv[0]) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
HTTP_PROXY_PY_EOF
chmod 755 /usr/local/sbin/homeassistant-http-proxy.py

python3 - <<'PY'
from pathlib import Path
path = Path("/usr/local/sbin/homeassistant-apply")
text = path.read_text(encoding="utf-8") if path.is_file() else ""
if "homeassistant-http-proxy.py" in text:
    print("homeassistant-apply already runs the proxy script")
    raise SystemExit(0)
needle = """  if [ "$state" = "true" ] && [ "$current" = "$image" ]; then
    exit 0
  fi"""
insert = """  if [ "$state" = "true" ] && [ "$current" = "$image" ]; then
    proxy_status=$(python3 /usr/local/sbin/homeassistant-http-proxy.py /ha/config)
    if [ "$proxy_status" = "changed" ] && [ ! -f /var/lib/homeassistant-http-proxy.restarted ]; then
      echo "Restarting Home Assistant once so the proxy config is loaded"
      touch /var/lib/homeassistant-http-proxy.restarted
      docker stop -t 30 homeassistant
      python3 /usr/local/sbin/homeassistant-http-proxy.py /ha/config >/dev/null
      docker start homeassistant
    fi
    exit 0
  fi"""
if needle not in text:
    raise SystemExit(
        "homeassistant-apply does not have the image early-exit this paste knows"
    )
path.write_text(text.replace(needle, insert, 1), encoding="utf-8")
print("homeassistant-apply will keep the proxy config")
PY

running=0
if docker inspect homeassistant >/dev/null 2>&1; then
  state=$(docker inspect --format '{{.State.Running}}' homeassistant)
  if [ "$state" = "true" ]; then
    running=1
    docker stop -t 30 homeassistant
  fi
fi
python3 /usr/local/sbin/homeassistant-http-proxy.py /ha/config
if [ "$running" -eq 1 ]; then
  docker start homeassistant
  for attempt in $(seq 1 45); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
      -H 'X-Forwarded-For: 203.0.113.8' \
      -H 'X-Forwarded-Proto: https' \
      http://127.0.0.1:8123/ || true)
    case "$code" in
      200|301|302)
        echo "Home Assistant accepted a forwarded request on 127.0.0.1:8123"
        exit 0
        ;;
      400)
        echo "Home Assistant rejected a forwarded request from loopback" >&2
        exit 1
        ;;
    esac
    echo "Home Assistant is not ready (attempt ${attempt}, status ${code:-none})" >&2
    sleep 5
  done
  echo "Home Assistant did not answer yet. The apply timer will try again." >&2
  exit 1
fi
echo "Wrote the proxy config. Home Assistant was not running."
