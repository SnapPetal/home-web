#!/bin/bash
# Idempotent host reconciliation for the personal-web Lightsail instance.
# Runs on first boot (via user-data.sh) and on infrastructure updates (via
# SSM document Homeweb-PersonalWebApply). Does not enable ufw.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export NEEDRESTART_MODE=l
export APT_LISTCHANGES_FRONTEND=none

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root" >&2
  exit 1
fi

arch=$(dpkg --print-architecture)
if [ "$arch" != "amd64" ]; then
  echo "personal-web expects amd64; this host is ${arch}" >&2
  exit 1
fi

# 1 GB swap for short spikes on the 2 GB bundle (matching homeassistant).
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  if ! grep -q '^/swapfile ' /etc/fstab; then
    printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
  fi
fi
sysctl -w vm.swappiness=10 >/dev/null
printf '%s\n' 'vm.swappiness=10' >/etc/sysctl.d/99-personal-web-swap.conf

# Wait out any nightly unattended-upgrades apt lock.
if ! flock -w 300 /var/lib/dpkg/lock-frontend -c true; then
  echo "Timed out waiting for apt lock" >&2
  exit 1
fi

# Official Adoptium APT repo for temurin-25-jre (replaces frozen /opt/java tarball).
if [ ! -s /etc/apt/keyrings/adoptium.gpg ] || [ ! -s /etc/apt/sources.list.d/adoptium.list ]; then
  apt-get update -qq
  apt-get install -y ca-certificates curl gnupg apt-transport-https
  install -d -m 755 /etc/apt/keyrings
  tmp_gpg=$(mktemp)
  curl -fsSL https://packages.adoptium.net/artifactory/api/gpg/key/public | gpg --dearmor > "$tmp_gpg"
  chmod 644 "$tmp_gpg"
  mv "$tmp_gpg" /etc/apt/keyrings/adoptium.gpg
  # shellcheck disable=SC1091
  codename=$(. /etc/os-release && printf '%s' "${VERSION_CODENAME}")
  printf 'deb [signed-by=/etc/apt/keyrings/adoptium.gpg] https://packages.adoptium.net/artifactory/deb %s main\n' \
    "$codename" >/etc/apt/sources.list.d/adoptium.list
fi
apt-get update -qq
apt-get install -y temurin-25-jre
/usr/lib/jvm/temurin-25-jre-amd64/bin/java -version

id personalweb >/dev/null 2>&1 || useradd --system --home /opt/personal-web --shell /usr/sbin/nologin personalweb
install -d -o personalweb -g personalweb -m 750 /opt/personal-web
install -d -m 700 /etc/personal-web /etc/ssl/personal-web

write_if_changed() {
  local dest="$1"
  local mode="$2"
  local tmp
  tmp=$(mktemp)
  cat > "$tmp"
  if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then
    rm -f "$tmp"
    return 1
  fi
  chmod "$mode" "$tmp"
  mv "$tmp" "$dest"
  return 0
}

nginx_changed=0
if {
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
  # cloudflared connects from this host. Trust CF-Connecting-IP on loopback.
  echo 'set_real_ip_from 127.0.0.1;'
  echo 'set_real_ip_from ::1;'
} | write_if_changed /etc/nginx/conf.d/cloudflare-real-ip.conf 644; then
  nginx_changed=1
fi

if write_if_changed /etc/nginx/conf.d/personal-web-upgrade.conf 644 <<'NGINX_UPGRADE_EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
NGINX_UPGRADE_EOF
then
  nginx_changed=1
fi

# Keeps 443 TLS for existing tunnel ingress and also exposes loopback HTTP on
# 127.0.0.1:8088 so tunnel ingress can optionally drop Origin CA TLS later.
if write_if_changed /etc/nginx/sites-available/personal-web 644 <<'NGINX_SITE_EOF'
server {
    listen 80;
    server_name __APP_DOMAIN__ __BOOKING_DOMAIN__;
    return 301 https://$host$request_uri;
}
server {
    listen 443 ssl;
    server_name __APP_DOMAIN__;
    ssl_certificate     /etc/ssl/personal-web/origin.pem;
    ssl_certificate_key /etc/ssl/personal-web/origin.key;
    client_max_body_size 500M;
    location = / { return 302 https://__APEX_DOMAIN__; }
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
    }
}
server {
    listen 127.0.0.1:8088;
    server_name __APP_DOMAIN__;
    client_max_body_size 500M;
    location = / { return 302 https://__APEX_DOMAIN__; }
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 3600s;
    }
}
server {
    listen 443 ssl;
    server_name __BOOKING_DOMAIN__;
    ssl_certificate     /etc/ssl/personal-web/origin.pem;
    ssl_certificate_key /etc/ssl/personal-web/origin.key;
    client_max_body_size 10M;
    location = / { return 302 /booking; }
    location ~ ^/(booking(?:/|$)|css/|js/|images/|webjars/|error$) {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
    location / { return 404; }
}
server {
    listen 127.0.0.1:8088;
    server_name __BOOKING_DOMAIN__;
    client_max_body_size 10M;
    location = / { return 302 /booking; }
    location ~ ^/(booking(?:/|$)|css/|js/|images/|webjars/|error$) {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
    }
    location / { return 404; }
}
NGINX_SITE_EOF
then
  nginx_changed=1
fi
ln -sfn /etc/nginx/sites-available/personal-web /etc/nginx/sites-enabled/personal-web
rm -f /etc/nginx/sites-enabled/default
if [ "$nginx_changed" -eq 1 ] && systemctl is-active --quiet nginx; then
  nginx -t
  systemctl reload nginx
fi

units_changed=0
timer_changed=0
if write_if_changed /etc/systemd/system/personal-web.service 644 <<'SYSTEMD_APP_EOF'
[Unit]
Description=PersonalWeb Spring Boot
After=network-online.target
[Service]
Type=simple
User=personalweb
Group=personalweb
WorkingDirectory=/opt/personal-web
EnvironmentFile=/etc/personal-web/env
ExecStart=/usr/lib/jvm/temurin-25-jre-amd64/bin/java -jar /opt/personal-web/personal-web.jar
Restart=on-failure
RestartSec=5
SuccessExitStatus=143
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/opt/personal-web
SYSTEMD_APP_EOF
then
  units_changed=1
fi

if write_if_changed /etc/systemd/system/personal-web-apply.service 644 <<'SYSTEMD_APPLY_SVC_EOF'
[Unit]
Description=Apply PersonalWeb config and start the jar when cutover is ready
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/personal-web-apply
SYSTEMD_APPLY_SVC_EOF
then
  units_changed=1
fi

if write_if_changed /etc/systemd/system/personal-web-apply.timer 644 <<'SYSTEMD_APPLY_TMR_EOF'
[Unit]
Description=Reconcile PersonalWeb config and jar periodically
[Timer]
OnBootSec=45s
OnUnitInactiveSec=15m
AccuracySec=30s
[Install]
WantedBy=timers.target
SYSTEMD_APPLY_TMR_EOF
then
  units_changed=1
  timer_changed=1
fi

if [ "$units_changed" -eq 1 ]; then
  systemctl daemon-reload
fi
systemctl enable personal-web-apply.timer
if [ "$timer_changed" -eq 1 ] && systemctl is-active --quiet personal-web-apply.timer; then
  systemctl restart personal-web-apply.timer
fi
