#!/bin/bash
# First-boot launch script for the Vaultwarden Lightsail instance.
#
# Installs Docker and nginx, then starts a timer that pulls vaultwarden/runtime
# from Secrets Manager and runs the official vaultwarden/server image.
# Attachments, Sends, the icon cache, and rsa_key.pem stay on /vw-data.
#
# The reader access key is appended by the CDK stack. It is not in git.
# This script runs only on the first boot. Later edits here do not re-run.
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash.
# Do not enable ufw. The Lightsail firewall is the network boundary, and ufw
# would block the browser SSH client.
# Security-only unattended-upgrades run after install. The host zone becomes
# America/Chicago.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/vaultwarden-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io docker-compose-v2 nginx python3 ca-certificates
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker
systemctl enable nginx

install -d -m 700 /etc/vaultwarden /etc/ssl/vaultwarden
install -d -o ubuntu -g ubuntu -m 750 /vw-data

cat >/etc/nginx/conf.d/vaultwarden-upgrade.conf <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

cat >/etc/nginx/sites-available/vaultwarden <<'EOF'
server {
    listen 80;
    server_name __DOMAIN__;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name __DOMAIN__;
    ssl_certificate     /etc/ssl/vaultwarden/origin.pem;
    ssl_certificate_key /etc/ssl/vaultwarden/origin.key;
    client_max_body_size 525M;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }
}
EOF
ln -sfn /etc/nginx/sites-available/vaultwarden /etc/nginx/sites-enabled/vaultwarden
rm -f /etc/nginx/sites-enabled/default

cat >/etc/vaultwarden/compose.yml <<'EOF'
services:
  vaultwarden:
    image: __VAULTWARDEN_IMAGE__
    restart: unless-stopped
    env_file:
      - /etc/vaultwarden/env
    ports:
      - "127.0.0.1:8080:80"
    volumes:
      - /vw-data:/data
EOF

cat >/usr/local/sbin/vaultwarden-apply <<'EOF'
#!/bin/bash
# Fetch vaultwarden/runtime and start the official image when cutover is ready.
set -euo pipefail

secret_id="__RUNTIME_SECRET_ID__"
region="__AWS_REGION__"
domain="__DOMAIN__"
db_name="__DB_NAME__"
key_id_file=/etc/vaultwarden/reader-access-key-id
secret_file=/etc/vaultwarden/reader-secret-access-key

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "Vaultwarden reader credentials are not on disk yet" >&2
  exit 1
fi

export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_DEFAULT_REGION="$region"

runtime_json=""
for attempt in 1 2 3 4 5; do
  if runtime_json=$(aws secretsmanager get-secret-value \
    --secret-id "$secret_id" \
    --region "$region" \
    --query SecretString \
    --output text); then
    break
  fi
  echo "Secrets Manager read failed (attempt ${attempt})" >&2
  sleep 15
  runtime_json=""
done
if [ -z "$runtime_json" ]; then
  exit 1
fi

export RUNTIME_JSON="$runtime_json"
export DOMAIN="$domain"
export DB_NAME="$db_name"
export DATA_DIR=/vw-data
export ENV_FILE=/etc/vaultwarden/env
export CERT_FILE=/etc/ssl/vaultwarden/origin.pem
export KEY_FILE=/etc/ssl/vaultwarden/origin.key
unset runtime_json

python3 - <<'PY'
import json
import os
import sys
from pathlib import Path
from urllib.parse import quote

try:
    secret = json.loads(os.environ["RUNTIME_JSON"])
except json.JSONDecodeError:
    print("vaultwarden/runtime is not JSON", file=sys.stderr)
    sys.exit(1)

required = (
    "dbHost",
    "dbPort",
    "dbUser",
    "dbPassword",
    "adminToken",
    "smtpFrom",
    "smtpUsername",
    "smtpPassword",
    "originCert",
    "originKey",
    "cutoverReady",
)
for key in required:
    value = str(secret.get(key, "")).strip()
    if value == "":
        print(f"vaultwarden/runtime is missing {key}", file=sys.stderr)
        sys.exit(1)
    if key != "cutoverReady" and value == "REPLACE_ME":
        print(f"vaultwarden/runtime {key} is still REPLACE_ME", file=sys.stderr)
        sys.exit(1)

if str(secret.get("cutoverReady", "")).strip() != "yes":
    print(
        "vaultwarden/runtime cutoverReady is not yes. "
        "Finish pgloader and the rsync, then set it to yes.",
        file=sys.stderr,
    )
    sys.exit(1)

token = str(secret["adminToken"]).strip()
if not token.startswith("$argon2"):
    print(
        "adminToken must be the existing Argon2 PHC string from VAULTWARDEN_ADMIN_TOKEN",
        file=sys.stderr,
    )
    sys.exit(1)

host = str(secret["dbHost"]).strip()
if host in {"localhost", "127.0.0.1", "postgres"}:
    print(f"dbHost {host} is not the Lightsail database endpoint", file=sys.stderr)
    sys.exit(1)
port = str(secret["dbPort"]).strip()
if not port.isdigit():
    print("dbPort must be numeric", file=sys.stderr)
    sys.exit(1)

cert = str(secret["originCert"]).strip() + "\n"
key = str(secret["originKey"]).strip() + "\n"
if "BEGIN CERTIFICATE" not in cert or "PRIVATE KEY" not in key:
    print("originCert and originKey must be PEM", file=sys.stderr)
    sys.exit(1)

data_dir = Path(os.environ["DATA_DIR"])
if not (data_dir / "rsa_key.pem").is_file():
    print(
        "/vw-data/rsa_key.pem is missing. Rsync it from the old volume before cutoverReady=yes.",
        file=sys.stderr,
    )
    sys.exit(1)

user = quote(str(secret["dbUser"]).strip(), safe="")
password = quote(str(secret["dbPassword"]).strip(), safe="")
database_url = (
    f"postgresql://{user}:{password}@{host}:{port}/"
    f"{os.environ['DB_NAME']}?sslmode=require"
)
domain = os.environ["DOMAIN"]


def env_line(name: str, value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'{name}="{escaped}"'


env_text = "\n".join(
    [
        env_line("DOMAIN", f"https://{domain}"),
        env_line("DATABASE_URL", database_url),
        env_line("DATA_FOLDER", "/data"),
        env_line("ADMIN_TOKEN", token),
        env_line("SMTP_HOST", str(secret.get("smtpHost", "email-smtp.us-east-1.amazonaws.com"))),
        env_line("SMTP_PORT", str(secret.get("smtpPort", "587"))),
        env_line("SMTP_SECURITY", "starttls"),
        env_line("SMTP_FROM", str(secret["smtpFrom"]).strip()),
        env_line("SMTP_USERNAME", str(secret["smtpUsername"]).strip()),
        env_line("SMTP_PASSWORD", str(secret["smtpPassword"]).strip()),
        env_line("SIGNUPS_ALLOWED", "false"),
        env_line("SIGNUPS_VERIFY", "true"),
        env_line("ORG_CREATION_USERS", "none"),
        env_line("ENABLE_WEBSOCKET", "true"),
        "",
    ]
)

env_path = Path(os.environ["ENV_FILE"])
cert_path = Path(os.environ["CERT_FILE"])
key_path = Path(os.environ["KEY_FILE"])
for path, text, mode in (
    (env_path, env_text, 0o600),
    (cert_path, cert, 0o644),
    (key_path, key, 0o600),
):
    path.write_text(text, encoding="utf-8")
    path.chmod(mode)
PY
unset RUNTIME_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

stamp=/var/lib/vaultwarden-applied.sha
current=$(sha256sum /etc/vaultwarden/env /etc/ssl/vaultwarden/origin.pem /etc/ssl/vaultwarden/origin.key | sha256sum | awk '{print $1}')
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] \
  && systemctl is-active --quiet nginx \
  && docker compose -f /etc/vaultwarden/compose.yml ps --status running -q | grep -q .; then
  exit 0
fi

nginx -t
systemctl restart nginx
docker compose -f /etc/vaultwarden/compose.yml up -d
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if curl -fsS http://127.0.0.1:8080/alive; then
    printf '%s\n' "$current" > "$stamp"
    exit 0
  fi
  echo "Vaultwarden /alive not ready (attempt ${attempt})" >&2
  sleep 3
done
exit 1
EOF
chmod 755 /usr/local/sbin/vaultwarden-apply

cat >/usr/local/sbin/vaultwarden-image-apply <<'VAULTWARDEN_IMAGE_APPLY_EOF'
__VAULTWARDEN_IMAGE_APPLY_SCRIPT__
VAULTWARDEN_IMAGE_APPLY_EOF
chmod 755 /usr/local/sbin/vaultwarden-image-apply

cat >/etc/systemd/system/vaultwarden-apply.service <<'EOF'
[Unit]
Description=Apply Vaultwarden config and start the official image
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/vaultwarden-apply
EOF

cat >/etc/systemd/system/vaultwarden-apply.timer <<'EOF'
[Unit]
Description=Retry Vaultwarden until the runtime secret is ready

[Timer]
OnBootSec=45s
OnUnitInactiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
EOF

cat >/etc/systemd/system/vaultwarden-image-apply.service <<'EOF'
[Unit]
Description=Apply the pinned Vaultwarden image from Secrets Manager
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/vaultwarden-image-apply
EOF
cat >/etc/systemd/system/vaultwarden-image-apply.timer <<'EOF'
[Unit]
Description=Check the Vaultwarden image pin
[Timer]
OnBootSec=2min
OnUnitInactiveSec=15min
AccuracySec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable vaultwarden-apply.timer
systemctl enable vaultwarden-image-apply.timer
# Security pocket only. Lists 03:00, upgrade 03:05, reboot 03:25 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 03:25 03:05 03:00 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
