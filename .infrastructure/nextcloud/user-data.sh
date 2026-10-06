#!/bin/bash
# First boot for the Nextcloud Lightsail instance. Installs Docker and nginx,
# then a timer starts the official images once nextcloud/runtime says
# cutoverReady=yes and /nc/config/config.php is already on disk.
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash.
# This script does not run again. Do not enable ufw.
# It also enables security-only unattended-upgrades. The host zone becomes
# America/Chicago. The Glacier cron stays on UTC.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/nextcloud-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io docker-compose-v2 nginx python3 ca-certificates zstd
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker
systemctl enable nginx

if [ -b /dev/xvdf ]; then
  if ! blkid /dev/xvdf >/dev/null 2>&1; then
    mkfs.ext4 -L nc-data /dev/xvdf
  fi
  install -d /nc
  grep -q 'LABEL=nc-data' /etc/fstab || echo 'LABEL=nc-data /nc ext4 defaults,nofail 0 2' >> /etc/fstab
  mount /nc || mount /dev/xvdf /nc
fi
install -d -o ubuntu -g ubuntu -m 755 \
  /nc/html /nc/config /nc/custom_apps /nc/themes /nc/data \
  /nc/cloud-storage /nc/valkey /nc/clamav /nc/backups \
  /etc/nextcloud /etc/ssl/nextcloud
# Valkey and ClamAV run as their own users and need to create files here.
chmod 0777 /nc/valkey /nc/clamav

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

cat >/etc/nginx/conf.d/nextcloud-upgrade.conf <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

cat >/etc/nginx/sites-available/nextcloud <<'EOF'
server {
    listen 80;
    server_name __DOMAIN__;
    return 301 https://$host$request_uri;
}
server {
    listen 443 ssl http2;
    server_name __DOMAIN__;
    ssl_certificate     /etc/ssl/nextcloud/origin.pem;
    ssl_certificate_key /etc/ssl/nextcloud/origin.key;
    client_max_body_size 10G;
    client_body_timeout 300s;
    add_header Strict-Transport-Security "max-age=15768000; includeSubDomains; preload;" always;
    location = /.well-known/carddav { return 301 https://$host/remote.php/dav; }
    location = /.well-known/caldav { return 301 https://$host/remote.php/dav; }
    location = /.well-known/webfinger { return 301 https://$host/index.php/.well-known/webfinger; }
    location = /.well-known/nodeinfo { return 301 https://$host/index.php/.well-known/nodeinfo; }
    location = /ocm-provider/ { return 301 https://$host/index.php/ocm-provider/; }
    location ^~ /push/ {
        proxy_pass http://127.0.0.1:7867/;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 600s;
    }
    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_request_buffering off;
        proxy_connect_timeout 600s;
        proxy_send_timeout 600s;
        proxy_read_timeout 600s;
    }
}
EOF
ln -sfn /etc/nginx/sites-available/nextcloud /etc/nginx/sites-enabled/nextcloud
rm -f /etc/nginx/sites-enabled/default

cat >/etc/nextcloud/compose.yml <<'EOF'
x-nc-volumes: &nc-volumes
  - /nc/html:/var/www/html
  - /nc/config:/var/www/html/config
  - /nc/custom_apps:/var/www/html/custom_apps
  - /nc/themes:/var/www/html/themes
  - /nc/data:/var/www/html/data
  - /nc/cloud-storage:/var/www/cloud-storage
services:
  valkey:
    image: __VALKEY_IMAGE__
    restart: unless-stopped
    command: valkey-server --save 30 1 --loglevel warning
    volumes:
      - /nc/valkey:/data
  clamav:
    image: __CLAMAV_IMAGE__
    restart: unless-stopped
    volumes:
      - /nc/clamav:/var/lib/clamav
  app:
    image: __NEXTCLOUD_IMAGE__
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
    volumes: *nc-volumes
    environment:
      REDIS_HOST: valkey
      NEXTCLOUD_TRUSTED_DOMAINS: __DOMAIN__
      OVERWRITEHOST: __DOMAIN__
      OVERWRITEPROTOCOL: https
      OVERWRITECLIURL: https://__DOMAIN__
      APACHE_DISABLE_REWRITE_IP: "1"
      # The official image keeps /root at 0700 and Apache runs PHP with
      # HOME=/root. libpq aborts TLS when ~/.postgresql/postgresql.crt is
      # unreadable, but skips a client certificate that does not exist.
      PGSSLCERT: /nonexistent/postgresql.crt
      PGSSLKEY: /nonexistent/postgresql.key
      PHP_MEMORY_LIMIT: 512M
      PHP_UPLOAD_LIMIT: 10G
      APACHE_BODY_LIMIT: "10737418240"
      PHP_OPCACHE_ENABLE: "1"
      PHP_OPCACHE_MEMORY_CONSUMPTION: "128"
      PHP_OPCACHE_MAX_ACCELERATED_FILES: "10000"
      PHP_OPCACHE_REVALIDATE_FREQ: "2"
    extra_hosts:
      - "__DOMAIN__:host-gateway"
    depends_on:
      - valkey
      - clamav
  cron:
    image: __NEXTCLOUD_IMAGE__
    restart: unless-stopped
    entrypoint: /cron.sh
    environment:
      PGSSLCERT: /nonexistent/postgresql.crt
      PGSSLKEY: /nonexistent/postgresql.key
    volumes: *nc-volumes
    depends_on:
      - app
      - valkey
  notify_push:
    image: __NEXTCLOUD_IMAGE__
    restart: unless-stopped
    user: "33:33"
    entrypoint: ["/bin/sh", "/notify-push.sh"]
    # The push daemon does not trust the Cloudflare Origin CA certificate on
    # nginx, so it talks to the app container directly.
    environment:
      NEXTCLOUD_URL: http://app
    ports:
      - "127.0.0.1:7867:7867"
    volumes:
      - /nc/notify-push.sh:/notify-push.sh:ro
      - /nc/html:/var/www/html
      - /nc/config:/var/www/html/config
      - /nc/custom_apps:/var/www/html/custom_apps
      - /nc/themes:/var/www/html/themes
      - /nc/data:/var/www/html/data
    depends_on:
      - app
      - valkey
EOF

cat >/nc/notify-push.sh <<'EOF'
#!/bin/sh
BIN=/var/www/html/custom_apps/notify_push/bin/x86_64/notify_push
if [ ! -x "$BIN" ]; then
  echo "notify_push binary is not in custom_apps yet" >&2
  exit 1
fi
exec "$BIN" /var/www/html/config/config.php
EOF
chmod 755 /nc/notify-push.sh

printf '%s\n' '__POSTGRES_IMAGE__' > /etc/nextcloud/postgres-image
chmod 644 /etc/nextcloud/postgres-image

cat >/usr/local/sbin/nextcloud-glacier-backup <<'EOF'
#!/bin/bash
# daily: database dumps. full: those dumps plus Nextcloud files.
# Ente and Vaultwarden are database dumps only. REPLACE_ME skips that database.
set -euo pipefail
# Host timezone is America/Chicago for the OS reboot window. This job stays UTC.
export TZ=UTC
MODE="${1:-}"
case "$MODE" in
  daily|full) ;;
  *) echo "Usage: $0 daily|full" >&2; exit 2 ;;
esac
export AWS_DEFAULT_REGION=__AWS_REGION__
AWS_ACCESS_KEY_ID=$(cat /etc/nextcloud/reader-access-key-id)
AWS_SECRET_ACCESS_KEY=$(cat /etc/nextcloud/reader-secret-access-key)
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
runtime=$(aws secretsmanager get-secret-value --secret-id __RUNTIME_SECRET_ID__ --region __AWS_REGION__ --query SecretString --output text)
backup=$(aws secretsmanager get-secret-value --secret-id __BACKUP_SECRET_ID__ --region __AWS_REGION__ --query SecretString --output text)
eval "$(RUNTIME_JSON="$runtime" BACKUP_JSON="$backup" python3 - <<'PY'
import json, os, shlex
runtime = json.loads(os.environ["RUNTIME_JSON"])
backup = json.loads(os.environ["BACKUP_JSON"])
def q(name, value):
    print(f"{name}={shlex.quote(str(value))}")
q("NC_HOST", runtime["dbHost"])
q("NC_PORT", runtime.get("dbPort") or "5432")
q("NC_USER", runtime["dbUser"])
q("NC_PASSWORD", runtime["dbPassword"])
q("NC_DB", runtime.get("dbName") or "nextcloud")
for prefix, host_k, port_k, user_k, pass_k, db_k, default_db in (
    ("ENTE", "enteDbHost", "enteDbPort", "enteDbUser", "enteDbPassword", "enteDbName", "ente_db"),
    ("VW", "vaultwardenDbHost", "vaultwardenDbPort", "vaultwardenDbUser", "vaultwardenDbPassword", "vaultwardenDbName", "vaultwarden"),
):
    password = str(runtime.get(pass_k, ""))
    host = str(runtime.get(host_k, ""))
    if password.strip() in ("", "REPLACE_ME") or host.strip() in ("", "REPLACE_ME"):
        print(f"SKIP_{prefix}=1")
    else:
        print(f"SKIP_{prefix}=0")
        q(f"{prefix}_HOST", runtime[host_k])
        q(f"{prefix}_PORT", runtime.get(port_k) or "5432")
        q(f"{prefix}_USER", runtime[user_k])
        q(f"{prefix}_PASSWORD", password)
        q(f"{prefix}_DB", runtime.get(db_k) or default_db)
q("BKP_KEY", backup["accessKeyId"])
q("BKP_SECRET", backup["secretAccessKey"])
q("BKP_REGION", backup.get("region") or "__AWS_REGION__")
q("BKP_BUCKET", backup["bucket"])
PY
)"
unset runtime backup AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

LOG=/nc/backups/backup.log
mkdir -p /nc/backups
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [$MODE] $1" | tee -a "$LOG"; }
occ() { docker compose -f /etc/nextcloud/compose.yml exec -T -u www-data app php occ "$@" < /dev/null; }
pg_dump_to() {
  local host=$1 port=$2 user=$3 password=$4 db=$5 out=$6
  local postgres_image
  postgres_image=$(cat /etc/nextcloud/postgres-image)
  docker run --rm --network host -e PGPASSWORD="$password" "$postgres_image" \
    pg_dump --host="$host" --port="$port" --username="$user" \
    --format=custom --no-owner --no-privileges "$db" > "$out"
  if [ ! -s "$out" ]; then
    log "ERROR: database dump ${db} is empty"
    exit 1
  fi
  log "Dumped database ${db}"
}
MAINTENANCE_ON=false
WORK=$(mktemp -d /nc/backups/.work-XXXXXX)
STAGING=$WORK/staging
mkdir -p "$STAGING"
cleanup() {
  if [ "$MAINTENANCE_ON" = true ]; then
    occ maintenance:mode --off >/dev/null || log "ERROR: could not turn maintenance mode off"
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT
log "Starting ${MODE} backup"
if [ "$MODE" = full ]; then
  occ maintenance:mode --on >/dev/null
  MAINTENANCE_ON=true
  log "Nextcloud maintenance mode on"
fi
pg_dump_to "$NC_HOST" "$NC_PORT" "$NC_USER" "$NC_PASSWORD" "$NC_DB" "$STAGING/nextcloud-db.dump"
if [ "$SKIP_ENTE" = 1 ]; then
  log "WARNING: ente database password is not set; skipping ente_db"
else
  pg_dump_to "$ENTE_HOST" "$ENTE_PORT" "$ENTE_USER" "$ENTE_PASSWORD" "$ENTE_DB" "$STAGING/ente-db.dump"
fi
if [ "$SKIP_VW" = 1 ]; then
  log "WARNING: vaultwarden database password is not set; skipping vaultwarden"
else
  pg_dump_to "$VW_HOST" "$VW_PORT" "$VW_USER" "$VW_PASSWORD" "$VW_DB" "$STAGING/vaultwarden-db.dump"
fi
STAMP=$(date +%Y%m%d-%H%M%S)
ARCHIVE="${MODE}-${STAMP}.tar.zst"
export AWS_ACCESS_KEY_ID="$BKP_KEY" AWS_SECRET_ACCESS_KEY="$BKP_SECRET" AWS_DEFAULT_REGION="$BKP_REGION"
if [ "$MODE" = daily ]; then
  tar -C "$WORK" -cf - staging | zstd -q -T0 -3 > "/nc/backups/$ARCHIVE"
  zstd -q -t "/nc/backups/$ARCHIVE"
  aws s3 cp "/nc/backups/$ARCHIVE" "s3://${BKP_BUCKET}/daily/${ARCHIVE}" --storage-class DEEP_ARCHIVE --only-show-errors
  ls -1t /nc/backups/daily-*.tar.zst 2>/dev/null | tail -n +4 | xargs -r rm -f
else
  expected=$(du -sbc /nc/data /nc/cloud-storage /nc/config "$STAGING" | tail -n 1 | cut -f1)
  set +e
  tar --warning=no-file-changed \
    --exclude='data/appdata_*/preview' --exclude='data/*/cache' \
    --exclude='data/*/uploads' --exclude='data/nextcloud.log*' \
    --exclude='data/audit.log' --exclude='data/flow.log' \
    -C /nc data cloud-storage config -C "$WORK" staging | zstd -q -T0 -3 | \
    aws s3 cp - "s3://${BKP_BUCKET}/full/${ARCHIVE}" --storage-class DEEP_ARCHIVE \
    --expected-size "$expected" --only-show-errors
  status=("${PIPESTATUS[@]}")
  set -e
  if [ "${status[0]}" -gt 1 ] || [ "${status[1]}" -ne 0 ] || [ "${status[2]}" -ne 0 ]; then
    log "ERROR: archive upload failed (tar=${status[0]} zstd=${status[1]} aws=${status[2]})"
    aws s3 rm "s3://${BKP_BUCKET}/full/${ARCHIVE}" --only-show-errors || true
    exit 1
  fi
  occ maintenance:mode --off >/dev/null
  MAINTENANCE_ON=false
fi
log "Backup finished"
EOF
chmod 755 /usr/local/sbin/nextcloud-glacier-backup

cat >/usr/local/sbin/nextcloud-apply <<'EOF'
#!/bin/bash
set -euo pipefail
secret_id=__RUNTIME_SECRET_ID__
region=__AWS_REGION__
domain=__DOMAIN__
key_id_file=/etc/nextcloud/reader-access-key-id
secret_file=/etc/nextcloud/reader-secret-access-key
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "Nextcloud reader credentials are not on disk yet" >&2
  exit 1
fi
if [ ! -s /nc/config/config.php ]; then
  echo "/nc/config/config.php is missing. Rsync it before cutoverReady=yes." >&2
  exit 1
fi
if [ ! -d /nc/data ] || [ -z "$(ls -A /nc/data 2>/dev/null || true)" ]; then
  echo "/nc/data is empty. Rsync the data directory before cutoverReady=yes." >&2
  exit 1
fi
export AWS_DEFAULT_REGION=$region
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
runtime_json=""
for attempt in 1 2 3 4 5; do
  if runtime_json=$(aws secretsmanager get-secret-value --secret-id "$secret_id" --region "$region" --query SecretString --output text); then
    break
  fi
  echo "Secrets Manager read failed (attempt ${attempt})" >&2
  sleep 15
  runtime_json=""
done
[ -n "$runtime_json" ]
export RUNTIME_JSON="$runtime_json"
python3 - <<'PY'
import json, os, sys
from pathlib import Path
try:
    secret = json.loads(os.environ["RUNTIME_JSON"])
except json.JSONDecodeError:
    print("nextcloud/runtime is not JSON", file=sys.stderr)
    sys.exit(1)
for key in ("dbHost", "dbUser", "dbPassword", "originCert", "originKey", "cutoverReady"):
    value = str(secret.get(key, "")).strip()
    if value == "":
        print(f"nextcloud/runtime is missing {key}", file=sys.stderr)
        sys.exit(1)
    if key != "cutoverReady" and value == "REPLACE_ME":
        print(f"nextcloud/runtime {key} is still REPLACE_ME", file=sys.stderr)
        sys.exit(1)
if str(secret.get("cutoverReady", "")).strip() != "yes":
    print("nextcloud/runtime cutoverReady is not yes. Finish the rsync, then set it to yes.", file=sys.stderr)
    sys.exit(1)
host = str(secret["dbHost"]).strip()
if host in {"localhost", "127.0.0.1", "postgres"}:
    print(f"dbHost {host} is not the Lightsail database endpoint", file=sys.stderr)
    sys.exit(1)
cert = str(secret["originCert"]).strip() + "\n"
key = str(secret["originKey"]).strip() + "\n"
if "BEGIN CERTIFICATE" not in cert or "PRIVATE KEY" not in key:
    print("originCert and originKey must be PEM", file=sys.stderr)
    sys.exit(1)
cert_path = Path("/etc/ssl/nextcloud/origin.pem")
key_path = Path("/etc/ssl/nextcloud/origin.key")
cert_path.write_text(cert)
key_path.write_text(key)
cert_path.chmod(0o644)
key_path.chmod(0o600)
PY
unset RUNTIME_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

stamp=/var/lib/nextcloud-applied.sha
current=$(sha256sum /etc/ssl/nextcloud/origin.pem /etc/ssl/nextcloud/origin.key /nc/config/config.php | sha256sum | awk '{print $1}')
app_up=0
if systemctl is-active --quiet nginx \
  && docker compose -f /etc/nextcloud/compose.yml ps --status running -q app | grep -q .; then
  app_up=1
fi
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] && [ "$app_up" = 1 ]; then
  if [ ! -f /var/lib/notify-push-setup ] && [ -x /nc/custom_apps/notify_push/bin/x86_64/notify_push ]; then
    docker compose -f /etc/nextcloud/compose.yml exec -T -u www-data app php occ notify_push:setup "https://${domain}/push" \
      && touch /var/lib/notify-push-setup || true
  fi
  exit 0
fi

nginx -t
systemctl restart nginx
docker compose -f /etc/nextcloud/compose.yml up -d
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if curl -fsS http://127.0.0.1:8080/status.php >/dev/null; then
    break
  fi
  echo "Nextcloud status.php not ready (attempt ${attempt})" >&2
  sleep 5
  if [ "$attempt" = 12 ]; then
    exit 1
  fi
done
occ() { docker compose -f /etc/nextcloud/compose.yml exec -T -u www-data app php occ "$@" < /dev/null; }
occ config:system:set overwritehost --value="$domain"
occ config:system:set overwriteprotocol --value=https
occ config:system:set overwrite.cli.url --value="https://${domain}"
occ config:system:set trusted_domains 0 --value="$domain"
# notify_push reaches Nextcloud as http://app (see compose.yml).
occ config:system:set trusted_domains 1 --value=app
occ config:system:set trusted_proxies 0 --value=10.0.0.0/8
occ config:system:set trusted_proxies 1 --value=172.16.0.0/12
occ config:system:set trusted_proxies 2 --value=192.168.0.0/16
occ config:system:set redis host --value=valkey
occ background:cron
# The image ships an .htaccess without the pretty-URL rules; without them
# /login returns 404.
occ maintenance:update:htaccess
if [ ! -f /var/lib/nextcloud-repaired ]; then
  occ maintenance:repair || echo "maintenance:repair returned a warning" >&2
  touch /var/lib/nextcloud-repaired
fi
if [ -x /nc/custom_apps/notify_push/bin/x86_64/notify_push ] && [ ! -f /var/lib/notify-push-setup ]; then
  occ notify_push:setup "https://${domain}/push" && touch /var/lib/notify-push-setup || true
fi
cat >/etc/cron.d/nextcloud-glacier <<'CRON'
CRON_TZ=UTC
0 2 * * 1-6 root /usr/local/sbin/nextcloud-glacier-backup daily >> /nc/backups/cron.log 2>&1
0 1 * * 0 root /usr/local/sbin/nextcloud-glacier-backup full >> /nc/backups/cron.log 2>&1
CRON
chmod 644 /etc/cron.d/nextcloud-glacier
printf '%s\n' "$current" > "$stamp"
EOF
chmod 755 /usr/local/sbin/nextcloud-apply

cat >/usr/local/sbin/nextcloud-image-apply <<'NEXTCLOUD_IMAGE_APPLY_EOF'
__NEXTCLOUD_IMAGE_APPLY_SCRIPT__
NEXTCLOUD_IMAGE_APPLY_EOF
chmod 755 /usr/local/sbin/nextcloud-image-apply

cat >/etc/systemd/system/nextcloud-apply.service <<'EOF'
[Unit]
Description=Apply Nextcloud config and start the official images
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nextcloud-apply
EOF
cat >/etc/systemd/system/nextcloud-apply.timer <<'EOF'
[Unit]
Description=Retry Nextcloud until the runtime secret and rsync are ready
[Timer]
OnBootSec=45s
OnUnitInactiveSec=2min
AccuracySec=15s
[Install]
WantedBy=timers.target
EOF
cat >/etc/systemd/system/nextcloud-image-apply.service <<'EOF'
[Unit]
Description=Apply pinned Nextcloud images from Secrets Manager
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/nextcloud-image-apply
EOF
cat >/etc/systemd/system/nextcloud-image-apply.timer <<'EOF'
[Unit]
Description=Check Nextcloud image pins
[Timer]
OnBootSec=2min
OnUnitInactiveSec=15min
AccuracySec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable nextcloud-apply.timer
systemctl enable nextcloud-image-apply.timer
# Security pocket only. Lists 02:45, upgrade 02:50, reboot 03:10 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 03:10 02:50 02:45 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
