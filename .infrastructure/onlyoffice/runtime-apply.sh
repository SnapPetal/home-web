#!/bin/bash
# Fetch onlyoffice/runtime and start Euro Office when cutover is ready.
# JWT_SECRET is the same value OpenCloud stores as COLLABORATION_WOPI_SECRET.
# WOPI_ENABLED matches opencloud-compose weboffice/euro-office.yml.
set -euo pipefail
# Runtime and image apply must never rewrite compose/env concurrently.
exec 9>/run/lock/onlyoffice-apply.lock
flock -n 9 || exit 0
if [ -f /var/lib/onlyoffice-release/transaction.json ]; then
  echo "An image release needs recovery; runtime apply is blocked." >&2
  exit 1
fi

runtime_secret_id="__RUNTIME_SECRET_ID__"
region="__AWS_REGION__"
key_id_file=/etc/onlyoffice/reader-access-key-id
secret_file=/etc/onlyoffice/reader-secret-access-key

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "OnlyOffice reader credentials are not on disk yet" >&2
  exit 1
fi

export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_DEFAULT_REGION="$region"

read_secret() {
  local secret_id="$1"
  local attempt payload=""
  for attempt in 1 2 3 4 5; do
    if payload=$(aws secretsmanager get-secret-value \
      --secret-id "$secret_id" \
      --region "$region" \
      --query SecretString \
      --output text); then
      printf '%s' "$payload"
      return 0
    fi
    echo "Secrets Manager read of ${secret_id} failed (attempt ${attempt})" >&2
    sleep 15
  done
  return 1
}

runtime_json=$(read_secret "$runtime_secret_id")
export RUNTIME_JSON="$runtime_json"
unset runtime_json

python3 - <<'PY'
import json
import os
import sys
from pathlib import Path

try:
    runtime = json.loads(os.environ["RUNTIME_JSON"])
except json.JSONDecodeError:
    print("onlyoffice/runtime is not JSON", file=sys.stderr)
    sys.exit(1)

for key in ("jwtSecret", "originCert", "originKey", "cutoverReady"):
    value = str(runtime.get(key, "")).strip()
    if value == "":
        print(f"onlyoffice/runtime is missing {key}", file=sys.stderr)
        sys.exit(1)
    if key != "cutoverReady" and value == "REPLACE_ME":
        print(f"onlyoffice/runtime {key} is still REPLACE_ME", file=sys.stderr)
        sys.exit(1)

if str(runtime.get("cutoverReady", "")).strip() != "yes":
    print(
        "onlyoffice/runtime cutoverReady is not yes. "
        "Put the Cloudflare Origin CA PEM in originCert and originKey, then set cutoverReady to yes.",
        file=sys.stderr,
    )
    sys.exit(1)

cert = str(runtime["originCert"]).strip() + "\n"
key = str(runtime["originKey"]).strip() + "\n"
if "BEGIN CERTIFICATE" not in cert or "PRIVATE KEY" not in key:
    print("originCert and originKey must be PEM", file=sys.stderr)
    sys.exit(1)

jwt = str(runtime["jwtSecret"]).strip()

def env_line(name, value):
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'{name}="{escaped}"'

# Same variables as opencloud-compose weboffice/euro-office.yml, plus
# JWT_ENABLED so the document server signs WOPI traffic with jwtSecret.
env_text = "\n".join(
    [
        env_line("WOPI_ENABLED", "true"),
        env_line("USE_UNAUTHORIZED_STORAGE", "false"),
        env_line("JWT_ENABLED", "true"),
        env_line("JWT_SECRET", jwt),
        "",
    ]
)
Path("/etc/onlyoffice/env").write_text(env_text, encoding="utf-8")
Path("/etc/onlyoffice/env").chmod(0o600)
Path("/etc/ssl/onlyoffice/origin.pem").write_text(cert, encoding="utf-8")
Path("/etc/ssl/onlyoffice/origin.key").write_text(key, encoding="utf-8")
Path("/etc/ssl/onlyoffice/origin.pem").chmod(0o644)
Path("/etc/ssl/onlyoffice/origin.key").chmod(0o600)
PY
unset RUNTIME_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

stamp=/var/lib/onlyoffice-applied.sha
current=$(sha256sum /etc/onlyoffice/env /etc/ssl/onlyoffice/origin.pem /etc/ssl/onlyoffice/origin.key | sha256sum | awk '{print $1}')
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] \
  && systemctl is-active --quiet nginx \
  && docker compose -f /etc/onlyoffice/compose.yml ps --status running -q onlyoffice | grep -q .; then
  exit 0
fi

nginx -t
systemctl restart nginx
docker compose -f /etc/onlyoffice/compose.yml up -d
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24; do
  if curl -fsS http://127.0.0.1:8080/hosting/discovery >/dev/null; then
    printf '%s\n' "$current" > "$stamp"
    exit 0
  fi
  echo "OnlyOffice /hosting/discovery not ready (attempt ${attempt})" >&2
  sleep 5
done
exit 1
