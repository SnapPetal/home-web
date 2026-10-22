#!/bin/bash
# Reconcile the Euro Office image pin from Secrets Manager.
# User data does not re-run, and this script must not replace the instance.
# The container is recreated only when its image id differs from the pin.
# A failed health check is not retried until the pin changes.
set -euo pipefail
secret_id=__IMAGE_SECRET_ID__
region=__AWS_REGION__
key_id_file=/etc/onlyoffice/reader-access-key-id
secret_file=/etc/onlyoffice/reader-secret-access-key
compose=/etc/onlyoffice/compose.yml
failed=/var/lib/onlyoffice-image-failed
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ] || [ ! -f "$compose" ]; then
  echo "OnlyOffice image apply is waiting for reader keys and compose.yml"
  exit 0
fi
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
pin_hash=$(printf '%s' "$pins" | sha256sum | awk '{print $1}')
export PINS="$pins"
python3 - <<'PY'
import json, os, re, sys
from pathlib import Path

pins = json.loads(os.environ["PINS"])
image = str(pins.get("onlyoffice", "")).strip()
if not image or any(ch.isspace() for ch in image):
    print("onlyoffice/images onlyoffice is missing", file=sys.stderr)
    sys.exit(1)
compose_path = Path("/etc/onlyoffice/compose.yml")
text = compose_path.read_text()
current = None
out = []
seen = False
for line in text.splitlines(True):
    service = re.match(r"^  ([A-Za-z0-9_]+):\s*$", line)
    if service and service.group(1) == "onlyoffice":
        current = "onlyoffice"
    elif current and re.match(r"^    image:\s*", line):
        newline = "\n" if line.endswith("\n") else ""
        out.append(f"    image: {image}{newline}")
        seen = True
        current = None
        continue
    out.append(line)
if not seen:
    print("compose.yml is missing the onlyoffice image", file=sys.stderr)
    sys.exit(1)
new_text = "".join(out)
Path("/var/lib/onlyoffice-image-pins-changed").write_text(
    "1\n" if new_text != text else "0\n"
)
if new_text != text:
    compose_path.write_text(new_text)
PY
changed=$(cat /var/lib/onlyoffice-image-pins-changed)
rm -f /var/lib/onlyoffice-image-pins-changed
unset PINS AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
if [ -f "$failed" ] && [ "$(cat "$failed")" = "$pin_hash" ]; then
  echo "OnlyOffice image pin failed its health check and will not be retried." >&2
  exit 1
fi
if [ "$changed" != 1 ]; then
  exit 0
fi
if ! docker compose -f "$compose" ps --status running -q onlyoffice | grep -q .; then
  echo "Image pin was written. OnlyOffice is not running, so the container was left stopped."
  exit 0
fi
ref=$(awk '
  $0 ~ "^  onlyoffice:$" { found = 1; next }
  found && $1 == "image:" { print $2; exit }
' "$compose")
cid=$(docker compose -f "$compose" ps -aq onlyoffice || true)
image_id=$(docker inspect --format '{{.Image}}' "$cid")
same=0
if [[ "$ref" == *@sha256:* ]]; then
  digest=${ref##*@}
  digests=$(docker image inspect --format '{{json .RepoDigests}}' "$image_id" 2>/dev/null || printf '[]')
  if printf '%s' "$digests" | grep -q -F "$digest"; then
    same=1
  fi
fi
if [ "$same" != 1 ]; then
  docker pull "$ref" >/dev/null
  desired=$(docker image inspect --format '{{.Id}}' "$ref")
  if [ "$desired" = "$image_id" ]; then
    same=1
  fi
fi
if [ "$same" = 1 ]; then
  echo "Pinned image id already matches the running container."
  exit 0
fi
docker compose -f "$compose" pull
docker compose -f "$compose" up -d
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:8080/hosting/discovery >/dev/null; then
    rm -f "$failed"
    exit 0
  fi
  echo "OnlyOffice /hosting/discovery not ready after the image update (attempt ${attempt})" >&2
  sleep 3
done
printf '%s\n' "$pin_hash" > "$failed"
echo "OnlyOffice image update failed the health check. This pin will not be retried." >&2
exit 1
