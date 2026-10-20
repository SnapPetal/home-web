#!/bin/bash
# Reconcile the OpenCloud and Radicale image pins from Secrets Manager.
# User data does not re-run, and this script must not replace the instance.
# Containers are recreated only when an image id differs from the pin.
set -euo pipefail
secret_id=__IMAGE_SECRET_ID__
region=__AWS_REGION__
key_id_file=/etc/opencloud/reader-access-key-id
secret_file=/etc/opencloud/reader-secret-access-key
compose=/etc/opencloud/compose.yml
failed=/var/lib/opencloud-image-failed
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ] || [ ! -f "$compose" ]; then
  echo "OpenCloud image apply is waiting for reader keys and compose.yml"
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
wanted = {}
for name in ("opencloud", "radicale"):
    image = str(pins.get(name, "")).strip()
    if not image or any(ch.isspace() for ch in image):
        print(f"opencloud/images {name} is missing", file=sys.stderr)
        sys.exit(1)
    wanted[name] = image
text = Path("/etc/opencloud/compose.yml").read_text()
current = None
out = []
seen = set()
for line in text.splitlines(True):
    service = re.match(r"^  ([A-Za-z0-9_]+):\s*$", line)
    if service:
        current = service.group(1)
    elif current in wanted and re.match(r"^    image:\s*", line):
        newline = "\n" if line.endswith("\n") else ""
        out.append(f"    image: {wanted[current]}{newline}")
        seen.add(current)
        current = None
        continue
    out.append(line)
if seen != set(wanted):
    print("compose.yml is missing an image line", file=sys.stderr)
    sys.exit(1)
new_text = "".join(out)
Path("/var/lib/opencloud-image-pins-changed").write_text(
    "1\n" if new_text != text else "0\n"
)
if new_text != text:
    Path("/etc/opencloud/compose.yml").write_text(new_text)
PY
changed=$(cat /var/lib/opencloud-image-pins-changed)
rm -f /var/lib/opencloud-image-pins-changed
unset PINS AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
if [ -f "$failed" ] && [ "$(cat "$failed")" = "$pin_hash" ]; then
  echo "OpenCloud image pin failed its health check and will not be retried." >&2
  exit 1
fi
if [ "$changed" != 1 ]; then
  exit 0
fi
if ! docker compose -f "$compose" ps --status running -q opencloud | grep -q .; then
  echo "Image pin was written. OpenCloud is not running, so containers were left stopped."
  exit 0
fi
docker compose -f "$compose" up -d
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:9200/status.php >/dev/null; then
    rm -f "$failed"
    exit 0
  fi
  echo "OpenCloud /status.php not ready after image apply (attempt ${attempt})" >&2
  sleep 3
done
printf '%s\n' "$pin_hash" > "$failed"
exit 1
