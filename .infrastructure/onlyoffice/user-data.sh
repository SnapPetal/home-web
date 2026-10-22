#!/bin/bash
# First-boot launch script for the Euro Office Lightsail instance.
#
# Installs Docker and nginx. A timer reads onlyoffice/runtime and starts the
# document server only after cutoverReady is yes and the Origin CA material
# is PEM. nginx terminates TLS and proxies to the container, including
# WebSocket upgrades.
#
# The reader access key is appended by the CDK stack. It is not in git.
# This script runs only on the first boot. Later edits here do not re-run.
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash.
# Do not enable ufw. The Lightsail firewall is the network boundary.
# Security-only unattended-upgrades run after install. The host zone becomes
# America/Chicago.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/onlyoffice-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io docker-compose-v2 nginx python3 ca-certificates curl
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker
systemctl enable nginx

# small_3_0 has 2 GB of RAM. Euro Office wants more than that while a
# document is open. A 2 GB swap file covers a few editors.
if [ ! -f /swapfile ]; then
  fallocate -l 2G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=2048
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10
printf '%s\n' 'vm.swappiness=10' >/etc/sysctl.d/99-onlyoffice-swap.conf

install -d -m 700 /etc/onlyoffice /etc/ssl/onlyoffice

{
  echo 'real_ip_header CF-Connecting-IP;'
  echo 'real_ip_recursive on;'
  for cidr in 173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 \
    141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 \
    197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 \
    104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 \
    2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 \
    2a06:98c0::/29 2c0f:f248::/32; do
    echo "set_real_ip_from ${cidr};"
  done
} >/etc/nginx/conf.d/cloudflare-real-ip.conf

cat >/etc/nginx/conf.d/onlyoffice-upgrade.conf <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

cat >/etc/nginx/sites-available/onlyoffice <<'EOF'
server {
    listen 80;
    server_name __DOMAIN__;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name __DOMAIN__;
    ssl_certificate     /etc/ssl/onlyoffice/origin.pem;
    ssl_certificate_key /etc/ssl/onlyoffice/origin.key;
    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header X-Forwarded-Port 443;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF
ln -sfn /etc/nginx/sites-available/onlyoffice /etc/nginx/sites-enabled/onlyoffice
rm -f /etc/nginx/sites-enabled/default

cat >/etc/onlyoffice/compose.yml <<'EOF'
services:
  onlyoffice:
    image: __ONLYOFFICE_IMAGE__
    restart: unless-stopped
    env_file:
      - /etc/onlyoffice/env
    ports:
      - "127.0.0.1:8080:80"
EOF

cat >/usr/local/sbin/onlyoffice-apply <<'EOF'
#!/bin/bash
# Fetch onlyoffice/runtime and start Euro Office when cutover is ready.
# JWT_SECRET is the same value OpenCloud stores as COLLABORATION_WOPI_SECRET.
# WOPI_ENABLED matches opencloud-compose weboffice/euro-office.yml.
set -euo pipefail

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
EOF
chmod 755 /usr/local/sbin/onlyoffice-apply

cat >/usr/local/sbin/onlyoffice-image-apply <<'ONLYOFFICE_IMAGE_APPLY_EOF'
__ONLYOFFICE_IMAGE_APPLY_SCRIPT__
ONLYOFFICE_IMAGE_APPLY_EOF
chmod 755 /usr/local/sbin/onlyoffice-image-apply

cat >/etc/systemd/system/onlyoffice-apply.service <<'EOF'
[Unit]
Description=Apply Euro Office config and start the document server
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=0
ExecStart=/usr/local/sbin/onlyoffice-apply
EOF

cat >/etc/systemd/system/onlyoffice-apply.timer <<'EOF'
[Unit]
Description=Retry Euro Office until the runtime secret is ready

[Timer]
OnBootSec=45s
OnUnitInactiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
EOF

cat >/etc/systemd/system/onlyoffice-image-apply.service <<'EOF'
[Unit]
Description=Apply the pinned Euro Office image from Secrets Manager
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/onlyoffice-image-apply
EOF
cat >/etc/systemd/system/onlyoffice-image-apply.timer <<'EOF'
[Unit]
Description=Check the Euro Office image pin
[Timer]
OnBootSec=2min
OnUnitInactiveSec=15min
AccuracySec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable onlyoffice-apply.timer
systemctl enable onlyoffice-image-apply.timer
# Security pocket only. Lists 03:42, upgrade 03:47, reboot 03:58 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 03:58 03:47 03:42 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
