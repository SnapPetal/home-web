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
__ONLYOFFICE_RUNTIME_APPLY_SCRIPT__
EOF
chmod 755 /usr/local/sbin/onlyoffice-apply

install -d -m 755 /usr/local/lib/onlyoffice
cat >/usr/local/lib/onlyoffice/image_apply.py <<'ONLYOFFICE_IMAGE_PY_EOF'
__ONLYOFFICE_IMAGE_APPLY_PYTHON__
ONLYOFFICE_IMAGE_PY_EOF
chmod 644 /usr/local/lib/onlyoffice/image_apply.py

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
TimeoutStartSec=40min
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
