#!/bin/bash
# One-time install of the image updater on the running Lightsail instance.
# User data does not re-run, so the timer in the launch script is not on
# this disk until you run this file. A rebuilt instance installs it at first boot.
# Lightsail browser SSH logs in as ubuntu. Run: sudo bash install-image-updater.sh
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash install-image-updater.sh" >&2
  exit 1
fi
install -d /usr/local/sbin
cat > /usr/local/sbin/nextcloud-image-apply <<'APPLY'
#!/bin/bash
# Reconcile Nextcloud image pins from Secrets Manager.
# User data does not re-run, and this script must not replace the instance.
# Containers are recreated only when a running image id differs from the pin.
# A failed health check is not retried until the pin changes.
set -euo pipefail
secret_id=nextcloud/images
region=us-east-1
key_id_file=/etc/nextcloud/reader-access-key-id
secret_file=/etc/nextcloud/reader-secret-access-key
compose=/etc/nextcloud/compose.yml
failed=/var/lib/nextcloud-image-failed
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ] || [ ! -f "$compose" ]; then
  echo "Nextcloud image apply is waiting for reader keys and compose.yml"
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
for key in ("nextcloud", "valkey", "clamav", "postgres"):
    value = str(pins.get(key, "")).strip()
    if not value or any(ch.isspace() for ch in value):
        print(f"nextcloud/images {key} is missing", file=sys.stderr)
        sys.exit(1)
    pins[key] = value

services = {
    "valkey": pins["valkey"],
    "clamav": pins["clamav"],
    "app": pins["nextcloud"],
    "cron": pins["nextcloud"],
    "notify_push": pins["nextcloud"],
}
compose_path = Path("/etc/nextcloud/compose.yml")
text = compose_path.read_text()
current = None
out = []
seen = set()
for line in text.splitlines(True):
    service = re.match(r"^  ([A-Za-z0-9_]+):\s*$", line)
    if service and service.group(1) in services:
        current = service.group(1)
    elif current and re.match(r"^    image:\s*", line):
        newline = "\n" if line.endswith("\n") else ""
        out.append(f"    image: {services[current]}{newline}")
        seen.add(current)
        current = None
        continue
    out.append(line)
missing = sorted(set(services) - seen)
if missing:
    print("compose.yml is missing services: " + ", ".join(missing), file=sys.stderr)
    sys.exit(1)
new_text = "".join(out)
changed = new_text != text
if changed:
    compose_path.write_text(new_text)

postgres_path = Path("/etc/nextcloud/postgres-image")
previous = postgres_path.read_text().strip() if postgres_path.exists() else ""
if previous != pins["postgres"]:
    postgres_path.write_text(pins["postgres"] + "\n")
    postgres_path.chmod(0o644)
    changed = True

glacier = Path("/usr/local/sbin/nextcloud-glacier-backup")
needle = "postgres_image=$(cat /etc/nextcloud/postgres-image)"
if glacier.exists() and needle not in glacier.read_text():
    script = glacier.read_text()
    updated, count = re.subn(
        r'^  docker run --rm --network host -e PGPASSWORD="\$password" \S+ \\$',
        "  postgres_image=$(cat /etc/nextcloud/postgres-image)\n"
        + r'  docker run --rm --network host -e PGPASSWORD="$password" "$postgres_image" \\',
        script,
        count=1,
        flags=re.M,
    )
    if count != 1:
        print("nextcloud-glacier-backup postgres image line was not found", file=sys.stderr)
        sys.exit(1)
    glacier.write_text(updated)
    changed = True

Path("/var/lib/nextcloud-image-pins-changed").write_text("1\n" if changed else "0\n")
PY
changed=$(cat /var/lib/nextcloud-image-pins-changed)
rm -f /var/lib/nextcloud-image-pins-changed
unset PINS AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
if [ -f "$failed" ] && [ "$(cat "$failed")" = "$pin_hash" ]; then
  echo "Nextcloud image pin failed its health check and will not be retried." >&2
  exit 1
fi
if [ "$changed" != 1 ]; then
  exit 0
fi
if ! docker compose -f "$compose" ps --status running -q app | grep -q .; then
  echo "Image pins were written. Nextcloud is not running, so containers were left stopped."
  exit 0
fi

image_ref() {
  awk -v svc="$1" '
    $0 ~ "^  " svc ":$" { found = 1; next }
    found && $1 == "image:" { print $2; exit }
  ' "$compose"
}

same_image() {
  local cid=$1 ref=$2 image_id digests digest desired
  image_id=$(docker inspect --format '{{.Image}}' "$cid")
  if [[ "$ref" == *@sha256:* ]]; then
    digest=${ref##*@}
    digests=$(docker image inspect --format '{{json .RepoDigests}}' "$image_id" 2>/dev/null || printf '[]')
    if printf '%s' "$digests" | grep -q -F "$digest"; then
      return 0
    fi
  fi
  docker pull "$ref" >/dev/null
  desired=$(docker image inspect --format '{{.Id}}' "$ref")
  [ "$desired" = "$image_id" ]
}

need_up=0
for service in valkey clamav app cron notify_push; do
  cid=$(docker compose -f "$compose" ps -aq "$service" || true)
  ref=$(image_ref "$service")
  if [ -z "$cid" ] || [ -z "$ref" ] || ! same_image "$cid" "$ref"; then
    need_up=1
  fi
done
if [ "$need_up" != 1 ]; then
  echo "Pinned image ids already match the running containers."
  exit 0
fi
docker compose -f "$compose" pull
docker compose -f "$compose" up -d
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if curl -fsS http://127.0.0.1:8080/status.php >/dev/null; then
    rm -f "$failed"
    exit 0
  fi
  echo "Nextcloud status.php not ready after the image update (attempt ${attempt})" >&2
  sleep 5
done
printf '%s\n' "$pin_hash" > "$failed"
echo "Nextcloud image update failed the health check. This pin will not be retried." >&2
exit 1
APPLY
chmod 755 /usr/local/sbin/nextcloud-image-apply
cat > /etc/systemd/system/nextcloud-image-apply.service <<'EOF'
[Unit]
Description=Apply pinned Nextcloud images from Secrets Manager
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nextcloud-image-apply
EOF
cat > /etc/systemd/system/nextcloud-image-apply.timer <<'EOF'
[Unit]
Description=Check nextcloud image pins
[Timer]
OnBootSec=2min
OnUnitInactiveSec=15min
AccuracySec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable nextcloud-image-apply.timer
systemctl start nextcloud-image-apply.service
echo "nextcloud image updater is installed and has run once."
