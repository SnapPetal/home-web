#!/bin/bash
# Reconcile the Home Assistant container from Secrets Manager.
# User data does not re-run. This script must not replace the instance.
# /ha/config is kept across image changes. A failed health check is not
# retried until the image pin changes.
#
# homeassistant-http-proxy.py removes a top-level http block from
# configuration.yaml and writes trusted proxies into the stable
# .storage/http slot. Home Assistant 2026.10 ignores that YAML block,
# and 2027.2.0 will stop loading it. The first-boot seed must not contain
# one. proxy_stamp is a new path so a host that already restarted for the
# proxy list still restarts once after this cleanup.
set -euo pipefail
secret_id=homeassistant/images
region=us-east-1
key_id_file=/etc/homeassistant/reader-access-key-id
secret_file=/etc/homeassistant/reader-secret-access-key
config_dir=/ha/config
config_file=${config_dir}/configuration.yaml
proxy_py=/usr/local/sbin/homeassistant-http-proxy.py
failed=/var/lib/homeassistant-image-failed
proxy_stamp=/var/lib/homeassistant-http-yaml-cleared
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "Home Assistant reader credentials are not on disk yet"
  exit 0
fi
install -d -m 755 "$config_dir"
if [ ! -f "$config_file" ]; then
  cat >"$config_file" <<'HA_CONFIG_EOF'
__HA_CONFIG__
HA_CONFIG_EOF
  chmod 644 "$config_file"
fi
if [ ! -x "$proxy_py" ]; then
  echo "homeassistant-http-proxy.py is not on disk yet" >&2
  exit 1
fi

wait_ready() {
  local attempt code
  for attempt in $(seq 1 45); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
      -H 'X-Forwarded-For: 203.0.113.8' \
      -H 'X-Forwarded-Proto: https' \
      http://127.0.0.1:8123/ || true)
    case "$code" in
      200|301|302)
        rm -f "$failed" "$proxy_stamp"
        echo "Home Assistant accepted a forwarded request on 127.0.0.1:8123"
        return 0
        ;;
      400)
        echo "Home Assistant rejected a forwarded request from loopback" >&2
        return 2
        ;;
    esac
    echo "Home Assistant is not ready (attempt ${attempt}, status ${code:-none})" >&2
    sleep 5
  done
  return 1
}

restart_for_proxy() {
  touch "$proxy_stamp"
  docker stop -t 30 homeassistant
  python3 "$proxy_py" "$config_dir" >/dev/null
  docker start homeassistant
  set +e
  wait_ready
  ready_rc=$?
  set -e
  if [ "$ready_rc" -eq 0 ]; then
    exit 0
  fi
  exit 1
}

# Write the proxy list before Home Assistant starts. A running process can
# flush the old slot when it stops, so restart_for_proxy writes it again.
proxy_status=$(python3 "$proxy_py" "$config_dir")
export AWS_DEFAULT_REGION="$region"
export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
pins=$(aws secretsmanager get-secret-value \
  --secret-id "$secret_id" \
  --region "$region" \
  --query SecretString \
  --output text)
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
pin_hash=$(printf '%s' "$pins" | sha256sum | awk '{print $1}')
export PINS="$pins"
image=$(python3 - <<'PY'
import json, os, sys
pins = json.loads(os.environ["PINS"])
image = str(pins.get("homeassistant", "")).strip()
if not image or any(ch.isspace() for ch in image):
    print("homeassistant/images homeassistant is missing", file=sys.stderr)
    sys.exit(1)
tag = image.rsplit(":", 1)[-1].split("@", 1)[0].lower()
if tag in {"", "stable", "latest", "beta", "dev", "rc"} or any(
    part in tag for part in ("beta", "dev", ".rc")
):
    print(f"refusing non-stable Home Assistant tag {tag}", file=sys.stderr)
    sys.exit(1)
if "home-assistant" not in image:
    print("homeassistant/images is not the Home Assistant image", file=sys.stderr)
    sys.exit(1)
print(image)
PY
)
unset PINS
if [ -f "$failed" ] && [ "$(cat "$failed")" = "$pin_hash" ]; then
  echo "Home Assistant image pin failed its health check and will not be retried." >&2
  exit 1
fi

replaced_running=0
if docker inspect homeassistant >/dev/null 2>&1; then
  state=$(docker inspect --format '{{.State.Running}}' homeassistant)
  current=$(docker inspect --format '{{.Config.Image}}' homeassistant)
  if [ "$state" = "true" ] && [ "$current" = "$image" ]; then
    if [ "$proxy_status" = "changed" ] || { [ ! -f "$proxy_stamp" ] && [ "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 -H 'X-Forwarded-For: 203.0.113.8' -H 'X-Forwarded-Proto: https' http://127.0.0.1:8123/ || true)" = "400" ]; }; then
      echo "Restarting Home Assistant once so the YAML http block stays removed"
      restart_for_proxy
    fi
    exit 0
  fi
  if [ "$state" = "true" ]; then
    replaced_running=1
  fi
  docker rm -f homeassistant >/dev/null
fi
docker pull "$image" >/dev/null
docker run -d \
  --name homeassistant \
  --privileged \
  --restart unless-stopped \
  -e TZ=America/Chicago \
  -v /ha/config:/config \
  --network host \
  "$image" >/dev/null

set +e
wait_ready
ready_rc=$?
set -e
if [ "$ready_rc" -eq 0 ]; then
  exit 0
fi
if [ "$ready_rc" -eq 2 ]; then
  exit 1
fi
if [ "$replaced_running" -eq 1 ]; then
  printf '%s\n' "$pin_hash" > "$failed"
  echo "Home Assistant image update failed the health check. This pin will not be retried." >&2
else
  echo "Home Assistant did not answer yet. The timer will try again." >&2
fi
exit 1
