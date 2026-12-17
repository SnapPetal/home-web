#!/bin/bash
# cloudflared for the running personal-web Lightsail instance.
# User data does not re-run. A new instance runs this at first boot.
# Lightsail browser SSH logs in as ubuntu. Paste this file, then:
#   sudo bash install-cloudflared.sh
# Idempotent. Does not enable ufw. Does not open a port.
#
# The tunnel is remotely managed. This host only needs the token from
# personal-web/cloudflare-tunnel. Public hostnames are set in Cloudflare.
# The pin is the stable cloudflared release, not a prerelease and not the
# FIPS build. cloudflared has no LTS channel. --no-autoupdate keeps this pin.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash install-cloudflared.sh" >&2
  exit 1
fi

# Must match CONFIG.personalSite.tunnelSecretName and CONFIG.region.
secret_id=personal-web/cloudflare-tunnel
region=us-east-1
cloudflared_version=2026.10.3
cloudflared_sha256=297d906a8fef396ec888b51571e783d594bde280f3b44d63e8fa343ef2c4cc4e

arch=$(dpkg --print-architecture)
if [ "$arch" != "amd64" ]; then
  echo "cloudflared ${cloudflared_version} is pinned for amd64; this host is ${arch}" >&2
  exit 1
fi

cloudflared_upgraded=0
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
    cloudflared_upgraded=1
    ;;
esac

install -d -m 700 /etc/personal-web /var/lib/personal-web

cat >/usr/local/sbin/personal-web-cloudflared-apply <<'EOF'
#!/bin/bash
# Read the tunnel token and start cloudflared. A placeholder token does not
# stop a tunnel that is already up.
set -euo pipefail
secret_id=personal-web/cloudflare-tunnel
region=us-east-1
key_id_file=/etc/personal-web/reader-access-key-id
secret_file=/etc/personal-web/reader-secret-access-key
token_file=/etc/personal-web/cloudflared.token
stamp=/var/lib/personal-web-cloudflared.sha
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "PersonalWeb reader credentials are not on disk yet"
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
ready = Path("/run/personal-web-cloudflared-token")
if token == "" or token == "REPLACE_ME":
    ready.write_text("missing\n")
    sys.exit(0)
if len(token) < 20 or re.fullmatch(r"[A-Za-z0-9_\-.=+/]+", token) is None:
    print("personal-web/cloudflare-tunnel token is not a tunnel token", file=sys.stderr)
    sys.exit(1)
path = Path("/etc/personal-web/cloudflared.token")
tmp = Path("/etc/personal-web/cloudflared.token.tmp")
tmp.write_text(token)
os.chmod(tmp, 0o600)
os.replace(tmp, path)
ready.write_text("present\n")
PY
unset TUNNEL_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY tunnel_json
state=$(tr -d '[:space:]' < /run/personal-web-cloudflared-token)
rm -f /run/personal-web-cloudflared-token
if [ "$state" != "present" ]; then
  echo "personal-web/cloudflare-tunnel token is not set"
  exit 0
fi
new=$(sha256sum "$token_file" | awk '{print $1}')
old=""
[ -f "$stamp" ] && old=$(tr -d '[:space:]' < "$stamp")
systemctl enable personal-web-cloudflared.service
if [ "$new" != "$old" ] || ! systemctl is-active --quiet personal-web-cloudflared.service; then
  systemctl restart personal-web-cloudflared.service
fi
printf '%s\n' "$new" > "$stamp"
chmod 600 "$stamp"
echo "cloudflared is running"
exit 0
EOF
chmod 755 /usr/local/sbin/personal-web-cloudflared-apply

cat >/etc/systemd/system/personal-web-cloudflared.service <<'EOF'
[Unit]
Description=Cloudflare Tunnel for personal-web
After=network-online.target
Wants=network-online.target
ConditionPathExists=/etc/personal-web/cloudflared.token
[Service]
TimeoutStartSec=30
Type=notify
ExecStart=/usr/bin/cloudflared --no-autoupdate tunnel run --token-file /etc/personal-web/cloudflared.token
Restart=on-failure
RestartSec=5s
EOF
cat >/etc/systemd/system/personal-web-cloudflared-apply.service <<'EOF'
[Unit]
Description=Apply the personal-web Cloudflare Tunnel token
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/personal-web-cloudflared-apply
EOF
cat >/etc/systemd/system/personal-web-cloudflared-apply.timer <<'EOF'
[Unit]
Description=Reconcile the personal-web Cloudflare Tunnel token
[Timer]
OnBootSec=30s
OnUnitInactiveSec=15m
AccuracySec=30s
[Install]
WantedBy=timers.target
EOF

real_ip=/etc/nginx/conf.d/cloudflare-real-ip.conf
if [ -f "$real_ip" ] && ! grep -q 'set_real_ip_from 127.0.0.1;' "$real_ip"; then
  printf '%s\n' 'set_real_ip_from 127.0.0.1;' 'set_real_ip_from ::1;' >> "$real_ip"
  if nginx -t; then
    systemctl reload nginx || true
  fi
fi

systemctl daemon-reload
systemctl enable personal-web-cloudflared-apply.timer
if [ "$cloudflared_upgraded" -eq 1 ] && systemctl is-active --quiet personal-web-cloudflared.service; then
  systemctl restart personal-web-cloudflared.service
fi
systemctl start personal-web-cloudflared-apply.service || true
systemctl restart personal-web-cloudflared-apply.timer
