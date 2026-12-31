#!/bin/bash
# Reconcile the n8n container from Secrets Manager.
# User data does not re-run. This script must not replace the instance.
# /n8n-data holds SQLite, workflow state, and encrypted credentials across image
# changes. A failed image update health check is not retried until the pin changes.
set -euo pipefail
image_secret_id=n8n/images
runtime_secret_id=n8n/runtime
region=us-east-1
key_id_file=/etc/n8n/reader-access-key-id
secret_file=/etc/n8n/reader-secret-access-key
data_dir=/n8n-data
env_file=/etc/n8n/n8n.env
stamp=/var/lib/n8n-config.sha
failed=/var/lib/n8n-image-failed

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "n8n reader credentials are not on disk yet"
  exit 0
fi

install -d -m 700 /etc/n8n
install -d -m 700 -o 1000 -g 1000 "$data_dir"
chown 1000:1000 "$data_dir"
chmod 700 "$data_dir"

wait_ready() {
  local attempt code
  for attempt in $(seq 1 45); do
    code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
      http://127.0.0.1:5678/healthz || true)
    if [ "$code" = "200" ]; then
      rm -f "$failed"
      echo "n8n answered /healthz on 127.0.0.1:5678"
      return 0
    fi
    echo "n8n is not ready (attempt ${attempt}, status ${code:-none})" >&2
    sleep 5
  done
  return 1
}

export AWS_DEFAULT_REGION="$region"
export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")

pins=$(aws secretsmanager get-secret-value \
  --secret-id "$image_secret_id" \
  --region "$region" \
  --query SecretString \
  --output text)
runtime=$(aws secretsmanager get-secret-value \
  --secret-id "$runtime_secret_id" \
  --region "$region" \
  --query SecretString \
  --output text)
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

pin_hash=$(printf '%s' "$pins" | sha256sum | awk '{print $1}')
export PINS="$pins"
image=$(python3 - <<'PY'
import json, os, re, sys
pins = json.loads(os.environ["PINS"])
image = str(pins.get("n8n", "")).strip()
if not image or any(ch.isspace() for ch in image):
    print("n8n/images n8n is missing", file=sys.stderr)
    sys.exit(1)
if "n8nio/n8n" not in image:
    print("n8n/images is not the official n8n image", file=sys.stderr)
    sys.exit(1)
ref_part, _, digest = image.partition("@")
last_segment = ref_part.rsplit("/", 1)[-1]
tag = last_segment.rsplit(":", 1)[-1].lower() if ":" in last_segment else ""
has_digest = bool(re.fullmatch(r"sha256:[0-9a-f]{64}", digest))
if tag == "latest" and has_digest:
    print(image)
    sys.exit(0)
if tag in {"", "stable", "latest", "next", "beta", "dev", "rc", "alpha"} or any(
    part in tag for part in ("beta", "next", "dev", "alpha", ".rc", "-rc")
):
    print(f"refusing non-stable n8n tag {tag}", file=sys.stderr)
    sys.exit(1)
print(image)
PY
)
unset PINS

export RUNTIME_JSON="$runtime"
tmp_env=$(mktemp /etc/n8n/n8n.env.XXXXXX)
trap 'rm -f "$tmp_env"' EXIT
python3 - "$tmp_env" <<'PY'
import json, os, sys
from pathlib import Path

runtime = json.loads(os.environ["RUNTIME_JSON"])
encryption_key = str(runtime.get("encryptionKey", "")).strip()
if not encryption_key or encryption_key == "REPLACE_ME" or len(encryption_key) < 32:
    print("n8n/runtime encryptionKey is missing or too short", file=sys.stderr)
    sys.exit(1)
if any(ch in encryption_key for ch in ("\n", "\r")):
    print("n8n/runtime encryptionKey contains invalid characters", file=sys.stderr)
    sys.exit(1)

lines = [
    "N8N_HOST=n8n.thonbecker.biz",
    "N8N_PROTOCOL=https",
    "N8N_PORT=5678",
    "N8N_LISTEN_ADDRESS=0.0.0.0",
    "WEBHOOK_URL=https://n8n.thonbecker.biz/",
    "N8N_PROXY_HOPS=1",
    "GENERIC_TIMEZONE=America/Chicago",
    "TZ=America/Chicago",
    "DB_TYPE=sqlite",
    "DB_SQLITE_VACUUM_ON_STARTUP=true",
    "EXECUTIONS_DATA_PRUNE=true",
    "EXECUTIONS_DATA_MAX_AGE=168",
    "EXECUTIONS_DATA_PRUNE_MAX_COUNT=2000",
    "N8N_BLOCK_ENV_ACCESS_IN_NODE=true",
    "N8N_DIAGNOSTICS_ENABLED=false",
    "N8N_PERSONALIZATION_ENABLED=false",
    "N8N_ENFORCE_SETTINGS_FILE_PERMISSIONS=true",
    f"N8N_ENCRYPTION_KEY={encryption_key}",
]
target = Path(sys.argv[1])
target.write_text("\n".join(lines) + "\n", encoding="utf-8")
os.chmod(target, 0o600)
PY
unset RUNTIME_JSON runtime
mv -f "$tmp_env" "$env_file"
trap - EXIT
chmod 600 "$env_file"

desired_hash=$(printf '%s\n' "$image" "$(sha256sum "$env_file" | awk '{print $1}')" | sha256sum | awk '{print $1}')
if [ -f "$failed" ] && [ "$(cat "$failed")" = "$pin_hash" ]; then
  echo "n8n image pin failed its health check and will not be retried." >&2
  exit 1
fi

old_hash=""
[ -f "$stamp" ] && old_hash=$(tr -d '[:space:]' < "$stamp")

run_container() {
  local target_image="$1"
  docker run -d \
    --name n8n \
    --restart unless-stopped \
    --log-opt max-size=20m \
    --log-opt max-file=3 \
    -p 127.0.0.1:5678:5678 \
    --env-file "$env_file" \
    -v "${data_dir}:/home/node/.n8n" \
    "$target_image" >/dev/null
}

replaced_running=0
previous_image=""
if docker inspect n8n >/dev/null 2>&1; then
  state=$(docker inspect --format '{{.State.Running}}' n8n)
  current=$(docker inspect --format '{{.Config.Image}}' n8n)
  if [ "$state" = "true" ] && [ "$current" = "$image" ] && [ "$desired_hash" = "$old_hash" ]; then
    exit 0
  fi
  if [ "$state" = "true" ]; then
    replaced_running=1
    previous_image="$current"
  fi
fi

# Pull before removing the running container so transient registry errors
# never leave n8n stopped.
docker pull "$image" >/dev/null

if docker inspect n8n >/dev/null 2>&1; then
  docker rm -f n8n >/dev/null
fi

run_container "$image"

if wait_ready; then
  printf '%s\n' "$desired_hash" > "$stamp"
  chmod 600 "$stamp"
  if [ -n "$previous_image" ] && [ "$previous_image" != "$image" ]; then
    docker image rm "$previous_image" >/dev/null 2>&1 || true
  fi
  exit 0
fi

if [ "$replaced_running" -eq 1 ]; then
  printf '%s\n' "$pin_hash" > "$failed"
  echo "n8n image update failed the health check. This pin will not be retried." >&2
  if [ -n "$previous_image" ] && [ "$previous_image" != "$image" ]; then
    echo "Rolling back n8n to previous image ${previous_image}" >&2
    docker rm -f n8n >/dev/null 2>&1 || true
    run_container "$previous_image"
    wait_ready || true
  fi
else
  echo "n8n did not answer /healthz yet. The timer will try again." >&2
fi
exit 1
