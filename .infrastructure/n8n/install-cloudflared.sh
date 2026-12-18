#!/bin/bash
# cloudflared for the n8n Lightsail instance.
# User data runs this at first boot. A later user-data change does not re-run.
# Idempotent. Does not enable ufw. Does not open a port.
#
# The tunnel is remotely managed. This host only needs the token from
# n8n/cloudflare-tunnel. Public DNS is set in Cloudflare, not here.
# The pin is the stable cloudflared release, not a prerelease and not the
# FIPS build. cloudflared has no LTS channel. --no-autoupdate keeps this pin.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash install-cloudflared.sh" >&2
  exit 1
fi

# Must match CONFIG.n8n.tunnelSecretName and CONFIG.region.
secret_id=n8n/cloudflare-tunnel
region=us-east-1
cloudflared_version=2026.10.3
cloudflared_sha256=297d906a8fef396ec888b51571e783d594bde280f3b44d63e8fa343ef2c4cc4e

arch=$(dpkg --print-architecture)
if [ "$arch" != "amd64" ]; then
  echo "cloudflared ${cloudflared_version} is pinned for amd64; this host is ${arch}" >&2
  exit 1
fi

installed=$(/usr/bin/cloudflared --version 2>/dev/null || true)
case "$installed" in
  "cloudflared version ${cloudflared_version} "*) ;;
  *)
    tmp=$(mktemp)
    trap 'rm -f "$tmp"' EXIT
    curl -fsSL -o "$tmp" \
      "https://github.com/cloudflare/cloudflared/releases/download/${cloudflared_version}/cloudflared-linux-amd64.deb"
    echo "${cloudflared_sha256}  ${tmp}" | sha256sum -c -
    dpkg -i "$tmp"
    rm -f "$tmp"
    trap - EXIT
    ;;
esac

install -d -m 700 /etc/n8n

cat >/usr/local/sbin/n8n-cloudflared-apply <<'EOF'
#!/bin/bash
# Read the tunnel token and start cloudflared. A placeholder token does not
# stop a tunnel that is already up.
set -euo pipefail
secret_id=n8n/cloudflare-tunnel
region=us-east-1
key_id_file=/etc/n8n/reader-access-key-id
secret_file=/etc/n8n/reader-secret-access-key
token_file=/etc/n8n/cloudflared.token
stamp=/var/lib/n8n-cloudflared.sha
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "n8n reader credentials are not on disk yet"
  exit 0
fi
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export AWS_DEFAULT_REGION=$region
tunnel_json=""
for attempt in 1 2 3 4 5; do
  if tunnel_json=$(aws secretsmanager get-secret-value --secret-id "$secret_id" --region "$region" --query SecretString --output text); then
    break
  fi
  echo "Secrets Manager read failed (attempt ${attempt})" >&2
  sleep 15
  tunnel_json=""
done
[ -n "$tunnel_json" ]
export TUNNEL_JSON="$tunnel_json"
python3 - <<'PY'
import json, os, re, sys
from pathlib import Path
secret = json.loads(os.environ["TUNNEL_JSON"])
token = str(secret.get("token", "")).strip()
ready = Path("/run/n8n-cloudflared-token")
if token == "" or token == "REPLACE_ME":
    ready.write_text("missing\n")
    sys.exit(0)
if len(token) < 20 or re.fullmatch(r"[A-Za-z0-9_\-.=+/]+", token) is None:
    print("n8n/cloudflare-tunnel token is not a tunnel token", file=sys.stderr)
    sys.exit(1)
path = Path("/etc/n8n/cloudflared.token")
tmp = Path("/etc/n8n/cloudflared.token.tmp")
tmp.write_text(token)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
ready.write_text("present\n")
PY
unset TUNNEL_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY tunnel_json
state=$(tr -d '[:space:]' < /run/n8n-cloudflared-token)
rm -f /run/n8n-cloudflared-token
if [ "$state" != "present" ]; then
  echo "n8n/cloudflare-tunnel token is not set"
  exit 0
fi
new=$(sha256sum "$token_file" | awk '{print $1}')
old=""
[ -f "$stamp" ] && old=$(tr -d '[:space:]' < "$stamp")
systemctl enable n8n-cloudflared.service
if [ "$new" != "$old" ] || ! systemctl is-active --quiet n8n-cloudflared.service; then
  systemctl restart n8n-cloudflared.service
fi
printf '%s\n' "$new" > "$stamp"
chmod 600 "$stamp"
echo "cloudflared is running"
exit 0
EOF
chmod 755 /usr/local/sbin/n8n-cloudflared-apply

cat >/etc/systemd/system/n8n-cloudflared.service <<'EOF'
[Unit]
Description=Cloudflare Tunnel for n8n
After=network-online.target
Wants=network-online.target
ConditionPathExists=/etc/n8n/cloudflared.token
[Service]
TimeoutStartSec=30
Type=notify
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file /etc/n8n/cloudflared.token
Restart=on-failure
RestartSec=5s
EOF
cat >/etc/systemd/system/n8n-cloudflared-apply.service <<'EOF'
[Unit]
Description=Apply the n8n Cloudflare Tunnel token
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/n8n-cloudflared-apply
EOF
cat >/etc/systemd/system/n8n-cloudflared-apply.timer <<'EOF'
[Unit]
Description=Retry the n8n tunnel until the token is set
[Timer]
OnBootSec=30s
OnUnitInactiveSec=60s
AccuracySec=10s
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable n8n-cloudflared-apply.timer
systemctl start n8n-cloudflared-apply.service || true
systemctl start n8n-cloudflared-apply.timer
