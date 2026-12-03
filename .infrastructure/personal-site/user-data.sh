#!/bin/bash
# First boot for the PersonalWeb Lightsail instance. Installs Temurin 25 and
# nginx. A timer reads personal-web/runtime and starts the Spring Boot jar
# only after cutoverReady=yes. There is no container. Before a new jar
# replaces the current one, the current jar is copied to
# personal-web.jar.previous. If the new jar fails its local startup health
# check, personal-web-apply rolls back to personal-web.jar.previous.
#
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash. The reader access key is
# appended by the CDK stack. It is not in git.
# This script does not run again. Do not enable ufw.
# personal-web-apply.sh is copied here on first boot. The deploy workflow
# sends SSM document Homeweb-PersonalWebApply to replace that copy.
# It also enables security-only unattended-upgrades. The host zone becomes
# America/Chicago.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/personal-web-user-data.log) 2>&1

apt-get update
# The audio libraries match the Aptfile the old buildpack image installed.
apt-get install -y nginx python3 ca-certificates curl libgomp1 \
  libglib2.0-0t64 libpulse0 libsndfile1 libasound2t64
# Ubuntu 24.04 has no awscli package. systemd's PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws

install -d /opt/java
curl -fsSL -o /tmp/temurin-25.tar.gz \
  "https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.4.1%2B1/OpenJDK25U-jdk_x64_linux_hotspot_25.0.4.1_1.tar.gz"
tar -xzf /tmp/temurin-25.tar.gz -C /opt/java --strip-components=1
rm -f /tmp/temurin-25.tar.gz
/opt/java/bin/java -version

id personalweb >/dev/null 2>&1 || useradd --system --home /opt/personal-web --shell /usr/sbin/nologin personalweb
install -d -o personalweb -g personalweb -m 750 /opt/personal-web
install -d -m 700 /etc/personal-web /etc/ssl/personal-web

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
  # cloudflared connects from this host. Trust CF-Connecting-IP on loopback.
  echo 'set_real_ip_from 127.0.0.1;'
  echo 'set_real_ip_from ::1;'
} >/etc/nginx/conf.d/cloudflare-real-ip.conf

cat >/etc/nginx/conf.d/personal-web-upgrade.conf <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

cat >/etc/nginx/sites-available/personal-web <<'EOF'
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
EOF
ln -sfn /etc/nginx/sites-available/personal-web /etc/nginx/sites-enabled/personal-web
rm -f /etc/nginx/sites-enabled/default

cat >/usr/local/sbin/personal-web-apply <<'EOF'
__PERSONAL_WEB_APPLY_SCRIPT__
EOF
chmod 755 /usr/local/sbin/personal-web-apply

cat >/etc/systemd/system/personal-web.service <<'EOF'
[Unit]
Description=PersonalWeb Spring Boot
After=network-online.target
[Service]
Type=simple
User=personalweb
Group=personalweb
WorkingDirectory=/opt/personal-web
EnvironmentFile=/etc/personal-web/env
ExecStart=/opt/java/bin/java -jar /opt/personal-web/personal-web.jar
Restart=on-failure
RestartSec=5
SuccessExitStatus=143
EOF
cat >/etc/systemd/system/personal-web-apply.service <<'EOF'
[Unit]
Description=Apply PersonalWeb config and start the jar when cutover is ready
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/personal-web-apply
EOF
cat >/etc/systemd/system/personal-web-apply.timer <<'EOF'
[Unit]
Description=Retry PersonalWeb until the secret and jar are ready
[Timer]
OnBootSec=45s
OnUnitInactiveSec=60s
AccuracySec=10s
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable personal-web-apply.timer
# The reader keys are written after this script, so the first apply finds
# no credentials and exits. The launch wrapper starts the timer again.
bash -s <<'CLOUDFLARED_EOF'
__CLOUDFLARED_SCRIPT__
CLOUDFLARED_EOF
# Security pocket only. Lists 03:15, upgrade 03:20, reboot 03:40 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 03:40 03:20 03:15 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
