#!/bin/bash
# First-boot launch script for the OpenCloud Lightsail instance.
#
# Installs Docker and nginx. A timer reads opencloud/runtime and opencloud/s3
# and starts OpenCloud only after cutoverReady is yes and the Origin CA
# material is PEM. File contents use the decomposeds3 driver. Metadata,
# config, and Radicale collections stay on this disk. Euro Office
# collaboration settings are written by opencloud-apply, so a re-run on
# this host picks them up without replacing the instance.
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
exec > >(tee -a /var/log/opencloud-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io docker-compose-v2 nginx python3 ca-certificates curl
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker
systemctl enable nginx

# small_3_0 has 2 GB of RAM. A 1 GB swap file covers Docker and nginx
# alongside OpenCloud for a few users.
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10
printf '%s\n' 'vm.swappiness=10' >/etc/sysctl.d/99-opencloud-swap.conf

install -d -m 700 /etc/opencloud /etc/ssl/opencloud
install -d -o 1000 -g 1000 -m 750 /oc /oc/config /oc/data /oc/radicale /oc/radicale/data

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

cat >/etc/nginx/conf.d/opencloud-upgrade.conf <<'EOF'
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
EOF

cat >/etc/nginx/sites-available/opencloud <<'EOF'
server {
    listen 80;
    server_name __DOMAIN__;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name __DOMAIN__;
    ssl_certificate     /etc/ssl/opencloud/origin.pem;
    ssl_certificate_key /etc/ssl/opencloud/origin.key;
    client_max_body_size 0;

    location / {
        proxy_pass http://127.0.0.1:9200;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_request_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
EOF
ln -sfn /etc/nginx/sites-available/opencloud /etc/nginx/sites-enabled/opencloud
rm -f /etc/nginx/sites-enabled/default

cat >/etc/opencloud/compose.yml <<'EOF'
services:
  opencloud:
    image: __OPENCLOUD_IMAGE__
    user: "1000:1000"
    restart: unless-stopped
    entrypoint: ["/bin/sh", "-c"]
    command: ["opencloud init || true; exec opencloud server"]
    # Wins over env_file. opencloud-apply writes the same list, so a
    # re-apply cannot leave this service on auth-app alone.
    environment:
      OC_ADD_RUN_SERVICES: "auth-app,collaboration"
    env_file:
      - /etc/opencloud/env
    ports:
      - "127.0.0.1:9200:9200"
    volumes:
      - /oc/config:/etc/opencloud
      - /oc/data:/var/lib/opencloud
    depends_on:
      - radicale
  radicale:
    image: __RADICALE_IMAGE__
    user: "1000:1000"
    restart: unless-stopped
    volumes:
      - /oc/radicale/config:/etc/radicale/config:ro
      - /oc/radicale/data:/var/lib/radicale
EOF

cat >/oc/radicale/config <<'EOF'
[server]
hosts = 0.0.0.0:5232

[auth]
type = http_x_remote_user

[storage]
predefined_collections = {
  "def-addressbook": {
    "D:displayname": "Personal Address Book",
    "tag": "VADDRESSBOOK"
  },
  "def-calendar": {
    "C:supported-calendar-component-set": "VEVENT,VJOURNAL,VTODO",
    "D:displayname": "Personal Calendar",
    "tag": "VCALENDAR"
  }
}

[web]
type = none
EOF
chown -R 1000:1000 /oc

# Migration added enable_app_auth here. OpenCloud 7.2 reads
# PROXY_ENABLE_APP_AUTH (auth_middleware.allow_app_auth). Keep both.
cat >/oc/config/proxy.yaml <<'EOF'
enable_app_auth: true
additional_policies:
  - name: default
    routes:
      - endpoint: /caldav/
        backend: http://radicale:5232
        remote_user_header: X-Remote-User
        skip_x_access_token: true
        additional_headers:
          - X-Script-Name: /caldav
      - endpoint: /.well-known/caldav
        backend: http://radicale:5232
        remote_user_header: X-Remote-User
        skip_x_access_token: true
        additional_headers:
          - X-Script-Name: /caldav
      - endpoint: /carddav/
        backend: http://radicale:5232
        remote_user_header: X-Remote-User
        skip_x_access_token: true
        additional_headers:
          - X-Script-Name: /carddav
      - endpoint: /.well-known/carddav
        backend: http://radicale:5232
        remote_user_header: X-Remote-User
        skip_x_access_token: true
        additional_headers:
          - X-Script-Name: /carddav
EOF
chown 1000:1000 /oc/config/proxy.yaml

cat >/usr/local/sbin/opencloud-apply <<'EOF'
#!/bin/bash
# Fetch runtime and S3 secrets and start OpenCloud when cutover is ready.
# CalDAV/CardDAV app tokens need auth-app supervised by `opencloud server`
# and proxy app auth left on. A manual `opencloud auth-app server` dies
# when the container stops.
# Collaboration (Euro Office / WOPI) is part of this script. Re-running it
# rewrites the env, the opencloud service's OC_ADD_RUN_SERVICES line in
# compose.yml, app-registry.yaml, and the office CSP sources.
set -euo pipefail

# Stale copy from the migration. The live proxy config is /oc/config/proxy.yaml.
rm -f /root/proxy.yaml.premigration

runtime_secret_id="__RUNTIME_SECRET_ID__"
s3_secret_id="__S3_SECRET_ID__"
office_secret_id="__OFFICE_SECRET_ID__"
region="__AWS_REGION__"
domain="__DOMAIN__"
office_domain="__OFFICE_DOMAIN__"
key_id_file=/etc/opencloud/reader-access-key-id
secret_file=/etc/opencloud/reader-secret-access-key

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "OpenCloud reader credentials are not on disk yet" >&2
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
s3_json=$(read_secret "$s3_secret_id")
office_json=$(read_secret "$office_secret_id")
export RUNTIME_JSON="$runtime_json"
export S3_JSON="$s3_json"
export OFFICE_JSON="$office_json"
export DOMAIN="$domain"
export OFFICE_DOMAIN="$office_domain"
unset runtime_json s3_json office_json

python3 - <<'PY'
import json
import os
import sys
from pathlib import Path

try:
    runtime = json.loads(os.environ["RUNTIME_JSON"])
    s3 = json.loads(os.environ["S3_JSON"])
    office = json.loads(os.environ["OFFICE_JSON"])
except json.JSONDecodeError:
    print("OpenCloud secret is not JSON", file=sys.stderr)
    sys.exit(1)

for key in ("adminPassword", "originCert", "originKey", "cutoverReady"):
    value = str(runtime.get(key, "")).strip()
    if value == "":
        print(f"opencloud/runtime is missing {key}", file=sys.stderr)
        sys.exit(1)
    if key != "cutoverReady" and value == "REPLACE_ME":
        print(f"opencloud/runtime {key} is still REPLACE_ME", file=sys.stderr)
        sys.exit(1)

if str(runtime.get("cutoverReady", "")).strip() != "yes":
    print(
        "opencloud/runtime cutoverReady is not yes. "
        "Put the Cloudflare Origin CA PEM in originCert and originKey, then set cutoverReady to yes.",
        file=sys.stderr,
    )
    sys.exit(1)

cert = str(runtime["originCert"]).strip() + "\n"
key = str(runtime["originKey"]).strip() + "\n"
if "BEGIN CERTIFICATE" not in cert or "PRIVATE KEY" not in key:
    print("originCert and originKey must be PEM", file=sys.stderr)
    sys.exit(1)

for field in ("accessKeyId", "secretAccessKey", "bucket", "region", "endpoint"):
    if str(s3.get(field, "")).strip() in {"", "REPLACE_ME"}:
        print(f"opencloud/s3 {field} is missing", file=sys.stderr)
        sys.exit(1)

domain = os.environ["DOMAIN"]
office_domain = os.environ["OFFICE_DOMAIN"].strip()
password = str(runtime["adminPassword"]).strip()
jwt = str(office.get("jwtSecret", "")).strip()
if jwt in {"", "REPLACE_ME"}:
    print(
        "onlyoffice/runtime jwtSecret is missing. "
        "Euro Office and OpenCloud share that secret.",
        file=sys.stderr,
    )
    sys.exit(1)
if office_domain == "":
    print("office domain is empty", file=sys.stderr)
    sys.exit(1)

def env_line(name, value):
    escaped = value.replace("\\", "\\\\").replace('"', '\\"')
    return f'{name}="{escaped}"'

env_text = "\n".join(
    [
        env_line("OC_URL", f"https://{domain}"),
        env_line("OC_LOG_LEVEL", "warning"),
        env_line("OC_INSECURE", "true"),
        # auth-app stays. collaboration is the WOPI service from
        # opencloud-compose weboffice/euro-office.yml. Both are supervised
        # by `opencloud server`. compose.yml sets the same value on the
        # opencloud service, and that mapping wins over this env file.
        env_line("OC_ADD_RUN_SERVICES", "auth-app,collaboration"),
        env_line("PROXY_TLS", "false"),
        env_line("PROXY_HTTP_ADDR", "0.0.0.0:9200"),
        env_line("PROXY_ENABLE_BASIC_AUTH", "true"),
        env_line("PROXY_ENABLE_APP_AUTH", "true"),
        env_line("PROXY_CSP_CONFIG_FILE_LOCATION", "/etc/opencloud/csp.yaml"),
        env_line("EURO_OFFICE_DOMAIN", office_domain),
        env_line("COLLABORATION_WOPI_SRC", f"https://{domain}"),
        env_line("COLLABORATION_APP_NAME", "__OFFICE_APP_NAME__"),
        env_line("COLLABORATION_APP_PRODUCT", "__OFFICE_APP_PRODUCT__"),
        env_line("COLLABORATION_APP_ADDR", f"https://{office_domain}"),
        env_line(
            "COLLABORATION_APP_ICON",
            f"https://{office_domain}/web-apps/apps/documenteditor/main/resources/img/favicon.ico",
        ),
        env_line("COLLABORATION_APP_INSECURE", "false"),
        env_line("COLLABORATION_CS3API_DATAGATEWAY_INSECURE", "false"),
        env_line("COLLABORATION_APP_PROOF_DISABLE", "true"),
        # Same secret the document server uses as JWT_SECRET.
        env_line("COLLABORATION_WOPI_SECRET", jwt),
        env_line("IDM_CREATE_DEMO_USERS", "false"),
        env_line("IDM_ADMIN_PASSWORD", password),
        env_line("STORAGE_USERS_DRIVER", "decomposeds3"),
        env_line("STORAGE_SYSTEM_DRIVER", "decomposed"),
        env_line("STORAGE_USERS_DECOMPOSEDS3_ENDPOINT", str(s3["endpoint"]).strip()),
        env_line("STORAGE_USERS_DECOMPOSEDS3_REGION", str(s3["region"]).strip()),
        env_line("STORAGE_USERS_DECOMPOSEDS3_ACCESS_KEY", str(s3["accessKeyId"]).strip()),
        env_line("STORAGE_USERS_DECOMPOSEDS3_SECRET_KEY", str(s3["secretAccessKey"]).strip()),
        env_line("STORAGE_USERS_DECOMPOSEDS3_BUCKET", str(s3["bucket"]).strip()),
        env_line("STORAGE_USERS_EVENTS_NUM_CONSUMERS", "1"),
        "",
    ]
)
Path("/etc/opencloud/env").write_text(env_text, encoding="utf-8")
Path("/etc/opencloud/env").chmod(0o600)
Path("/etc/ssl/opencloud/origin.pem").write_text(cert, encoding="utf-8")
Path("/etc/ssl/opencloud/origin.key").write_text(key, encoding="utf-8")
Path("/etc/ssl/opencloud/origin.pem").chmod(0o644)
Path("/etc/ssl/opencloud/origin.key").chmod(0o600)
PY

# Re-running this script rewrites the Euro Office app registry and the CSP
# sources OpenCloud merges with its built-in policy.
cat >/oc/config/app-registry.yaml <<'APP_REGISTRY_EOF'
__APP_REGISTRY_YAML__
APP_REGISTRY_EOF
cat >/oc/config/csp.yaml <<'CSP_EOF'
__CSP_YAML__
CSP_EOF
chown 1000:1000 /oc/config/app-registry.yaml /oc/config/csp.yaml
chmod 644 /oc/config/app-registry.yaml /oc/config/csp.yaml
unset RUNTIME_JSON S3_JSON OFFICE_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

# Re-apply keeps the migration proxy flag without rewriting CalDAV routes.
python3 - <<'PY'
from pathlib import Path

path = Path("/oc/config/proxy.yaml")
if path.is_file():
    text = path.read_text(encoding="utf-8")
    if "enable_app_auth:" not in text:
        path.write_text("enable_app_auth: true\n" + text, encoding="utf-8")
PY

# compose environment wins over env_file. Keep the opencloud service on
# auth-app,collaboration even when this host's compose.yml was edited by hand.
python3 - <<'PY'
import re
import sys
from pathlib import Path

path = Path("/etc/opencloud/compose.yml")
if not path.is_file():
    print("opencloud compose.yml is missing", file=sys.stderr)
    sys.exit(1)
text = path.read_text(encoding="utf-8")
line = 'OC_ADD_RUN_SERVICES: "auth-app,collaboration"'
parts = re.split(r"(?=^  [A-Za-z0-9_]+:\s*$)", text, flags=re.M)
changed = False
out = []
for part in parts:
    if not part.startswith("  opencloud:"):
        out.append(part)
        continue
    found = re.search(r"^([ \t]*)OC_ADD_RUN_SERVICES\s*:.*$", part, re.M)
    if found:
        replacement = f"{found.group(1)}{line}"
        updated = re.sub(
            r"^([ \t]*)OC_ADD_RUN_SERVICES\s*:.*$",
            replacement,
            part,
            count=1,
            flags=re.M,
        )
    else:
        needle = "    env_file:\n"
        if needle not in part:
            print(
                "opencloud compose.yml has no env_file on the opencloud service",
                file=sys.stderr,
            )
            sys.exit(1)
        updated = part.replace(
            needle,
            f"    environment:\n      {line}\n{needle}",
            1,
        )
    changed = changed or updated != part
    out.append(updated)
if changed:
    path.write_text("".join(out), encoding="utf-8")
PY
stamp=/var/lib/opencloud-applied.sha
current=$(sha256sum /etc/opencloud/env /etc/ssl/opencloud/origin.pem /etc/ssl/opencloud/origin.key /oc/config/proxy.yaml /oc/config/app-registry.yaml /oc/config/csp.yaml /etc/opencloud/compose.yml | sha256sum | awk '{print $1}')
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] \
  && systemctl is-active --quiet nginx \
  && docker compose -f /etc/opencloud/compose.yml ps --status running -q opencloud | grep -q . \
  && docker compose -f /etc/opencloud/compose.yml ps --status running -q radicale | grep -q .; then
  exit 0
fi

nginx -t
systemctl restart nginx
docker compose -f /etc/opencloud/compose.yml up -d
for attempt in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if curl -fsS http://127.0.0.1:9200/status.php >/dev/null; then
    printf '%s\n' "$current" > "$stamp"
    exit 0
  fi
  echo "OpenCloud /status.php not ready (attempt ${attempt})" >&2
  sleep 5
done
exit 1
EOF
chmod 755 /usr/local/sbin/opencloud-apply

cat >/usr/local/sbin/opencloud-image-apply <<'OPENCLOUD_IMAGE_APPLY_EOF'
__OPENCLOUD_IMAGE_APPLY_SCRIPT__
OPENCLOUD_IMAGE_APPLY_EOF
chmod 755 /usr/local/sbin/opencloud-image-apply

cat >/etc/systemd/system/opencloud-apply.service <<'EOF'
[Unit]
Description=Apply OpenCloud config and start the stable image
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=0
ExecStart=/usr/local/sbin/opencloud-apply
EOF

cat >/etc/systemd/system/opencloud-apply.timer <<'EOF'
[Unit]
Description=Retry OpenCloud until the runtime secret is ready

[Timer]
OnBootSec=45s
OnUnitInactiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
EOF

cat >/etc/systemd/system/opencloud-image-apply.service <<'EOF'
[Unit]
Description=Apply the pinned OpenCloud images from Secrets Manager
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/opencloud-image-apply
EOF
cat >/etc/systemd/system/opencloud-image-apply.timer <<'EOF'
[Unit]
Description=Check the OpenCloud image pins
[Timer]
OnBootSec=2min
OnUnitInactiveSec=15min
AccuracySec=1min
[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable opencloud-apply.timer
systemctl enable opencloud-image-apply.timer
# Security pocket only. Lists 03:30, upgrade 03:35, reboot 03:55 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 03:55 03:35 03:30 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
