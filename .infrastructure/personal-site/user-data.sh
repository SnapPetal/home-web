#!/bin/bash
# First boot for the PersonalWeb Lightsail instance. Installs Temurin 25 and
# nginx. A timer reads personal-web/runtime and starts the Spring Boot jar
# only after cutoverReady=yes. There is no container. Before a new jar
# replaces the current one, the current jar is copied to
# personal-web.jar.previous. A failed health check does not roll that jar
# back.
#
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash. The reader access key is
# appended by the CDK stack. It is not in git.
# This script does not run again. Do not enable ufw.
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
#!/bin/bash
# Pull the published jar and start Spring Boot once cutoverReady is yes.
set -euo pipefail
secret_id=__RUNTIME_SECRET_ID__
region=__AWS_REGION__
bucket=__RELEASE_BUCKET__
key_id_file=/etc/personal-web/reader-access-key-id
secret_file=/etc/personal-web/reader-secret-access-key
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "PersonalWeb reader credentials are not on disk yet" >&2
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
secret = json.loads(os.environ["RUNTIME_JSON"])
ready = str(secret.get("cutoverReady", "")).strip()
Path("/run/personal-web-cutover").write_text(ready + "\n")
if ready != "yes":
    print("personal-web/runtime cutoverReady is not yes")
    sys.exit(0)
required = (
    "dbHost", "dbUser", "dbPassword", "awsAccessKeyId", "awsSecretAccessKey",
    "cfAccessIssuer", "cfAccessAudience", "perenualApiKey", "originCert",
    "originKey",
)
for key in required:
    value = str(secret.get(key, "")).strip()
    if value == "" or value == "REPLACE_ME":
        print(f"personal-web/runtime {key} is not set", file=sys.stderr)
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
Path("/etc/ssl/personal-web/origin.pem").write_text(cert)
Path("/etc/ssl/personal-web/origin.key").write_text(key)
os.chmod("/etc/ssl/personal-web/origin.pem", 0o644)
os.chmod("/etc/ssl/personal-web/origin.key", 0o600)
port = str(secret.get("dbPort") or "5432").strip()
db = str(secret.get("dbName") or "dbmaster").strip()
def line(name, value):
    return f"{name}={value}\n"
env = "".join([
    line("PERSONAL_DB_USERNAME", secret["dbUser"].strip()),
    line("PERSONAL_DB_PASSWORD", secret["dbPassword"]),
    line("SPRING_DATASOURCE_URL", f"jdbc:postgresql://{host}:{port}/{db}?sslmode=require"),
    line("SPRING_DATASOURCE_USERNAME", secret["dbUser"].strip()),
    line("SPRING_DATASOURCE_PASSWORD", secret["dbPassword"]),
    line("PERSONAL_AWS_ACCESS_KEY_ID", secret["awsAccessKeyId"].strip()),
    line("PERSONAL_AWS_SECRET_ACCESS_KEY", secret["awsSecretAccessKey"]),
    line("PERSONAL_AWS_REGION", str(secret.get("awsRegion") or "__AWS_REGION__").strip()),
    line("PERSONAL_CF_ACCESS_ISSUER", secret["cfAccessIssuer"].strip()),
    line("PERSONAL_CF_ACCESS_AUDIENCE", secret["cfAccessAudience"].strip()),
    line("PERSONAL_CF_ACCESS_ADMIN_EMAIL", str(secret.get("cfAccessAdminEmail") or "thon.becker@gmail.com").strip()),
    line("PERSONAL_PERENUAL_API_KEY", secret["perenualApiKey"].strip()),
    line("PERSONAL_POSTHOG_ENABLED", str(secret.get("posthogEnabled") or "false").strip()),
    line("PERSONAL_POSTHOG_API_KEY", str(secret.get("posthogApiKey") or "").strip()),
    line("PERSONAL_POSTHOG_PROJECT_TOKEN", str(secret.get("posthogProjectToken") or "").strip()),
    line("SKATETRICKS_MEDIACONVERT_ROLE_ARN", "__MEDIACONVERT_ROLE_ARN__"),
    line("JAVA_TOOL_OPTIONS", "-Xmx768m"),
])
path = Path("/etc/personal-web/env")
path.write_text(env)
os.chmod(path, 0o600)
PY
unset RUNTIME_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
ready=$(tr -d '[:space:]' < /run/personal-web-cutover)
rm -f /run/personal-web-cutover
export AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_DEFAULT_REGION=$region
sync_jar() {
  if ! aws s3api head-object --bucket "$bucket" --key personal-web.sha256 >/dev/null 2>&1; then
    return 2
  fi
  aws s3 cp "s3://${bucket}/personal-web.sha256" /tmp/personal-web.sha256 --only-show-errors
  # CI uploads sha256sum output, "<hash>  personal-web.jar".
  new=$(awk '{print $1; exit}' /tmp/personal-web.sha256)
  old=""
  [ -f /opt/personal-web/personal-web.sha256 ] && old=$(awk '{print $1; exit}' /opt/personal-web/personal-web.sha256)
  if [ "$new" = "$old" ] && [ -s /opt/personal-web/personal-web.jar ]; then
    return 0
  fi
  aws s3 cp "s3://${bucket}/personal-web.jar" /opt/personal-web/personal-web.jar.tmp --only-show-errors
  echo "${new}  /opt/personal-web/personal-web.jar.tmp" | sha256sum -c - || return 1
  chown personalweb:personalweb /opt/personal-web/personal-web.jar.tmp
  if [ -s /opt/personal-web/personal-web.jar ]; then
    cp -a /opt/personal-web/personal-web.jar /opt/personal-web/personal-web.jar.previous
    if [ -f /opt/personal-web/personal-web.sha256 ]; then
      cp -a /opt/personal-web/personal-web.sha256 /opt/personal-web/personal-web.sha256.previous
    fi
  fi
  mv /opt/personal-web/personal-web.jar.tmp /opt/personal-web/personal-web.jar
  printf '%s\n' "$new" > /opt/personal-web/personal-web.sha256
  rm -f /var/lib/personal-web-applied.sha
}
if [ "$ready" != "yes" ]; then
  sync_jar || true
  echo "cutoverReady is not yes. Jar may be staged. Spring Boot stays stopped."
  exit 0
fi
if ! sync_jar; then
  echo "personal-web.jar is not in s3://${bucket} yet" >&2
  exit 1
fi
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
# Restarting nginx every tick drops open WebSockets. Reload only when the cert changes.
tls_stamp=/var/lib/personal-web-tls.sha
tls=$(cat /etc/ssl/personal-web/origin.pem /etc/ssl/personal-web/origin.key | sha256sum | awk '{print $1}')
if ! systemctl is-active --quiet nginx; then
  nginx -t
  systemctl start nginx
elif [ ! -f "$tls_stamp" ] || [ "$(cat "$tls_stamp")" != "$tls" ]; then
  nginx -t
  systemctl reload nginx
fi
printf '%s\n' "$tls" > "$tls_stamp"
stamp=/var/lib/personal-web-applied.sha
current=$(sha256sum /etc/personal-web/env /etc/ssl/personal-web/origin.pem /etc/ssl/personal-web/origin.key /opt/personal-web/personal-web.jar | sha256sum | awk '{print $1}')
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] && systemctl is-active --quiet personal-web; then
  exit 0
fi
systemctl restart personal-web
printf '%s\n' "$current" > "$stamp"
echo "personal-web restarted. Previous jar: /opt/personal-web/personal-web.jar.previous"
exit 0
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
