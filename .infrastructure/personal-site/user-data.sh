#!/bin/bash
# First boot for the PersonalWeb Lightsail instance. Installs Temurin 25 and
# nginx. A timer reads personal-web/runtime and starts the Spring Boot jar
# only after cutoverReady=yes. There is no container.
#
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash. The reader access key is
# appended by the CDK stack. It is not in git.
# This script does not run again. Do not enable ufw.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/personal-web-user-data.log) 2>&1

apt-get update
apt-get install -y nginx python3 ca-certificates curl libgomp1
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
    "nextcloudUsername", "nextcloudAppPassword", "cfAccessIssuer",
    "cfAccessAudience", "perenualApiKey", "originCert", "originKey",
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
    line("PERSONAL_AWS_REGION", str(secret.get("awsRegion") or "us-east-1").strip()),
    line("PERSONAL_NEXTCLOUD_USERNAME", secret["nextcloudUsername"].strip()),
    line("PERSONAL_NEXTCLOUD_APP_PASSWORD", secret["nextcloudAppPassword"]),
    line("PERSONAL_CF_ACCESS_ISSUER", secret["cfAccessIssuer"].strip()),
    line("PERSONAL_CF_ACCESS_AUDIENCE", secret["cfAccessAudience"].strip()),
    line("PERSONAL_CF_ACCESS_ADMIN_EMAIL", str(secret.get("cfAccessAdminEmail") or "thon.becker@gmail.com").strip()),
    line("PERSONAL_PERENUAL_API_KEY", secret["perenualApiKey"].strip()),
    line("PERSONAL_POSTHOG_ENABLED", str(secret.get("posthogEnabled") or "false").strip()),
    line("PERSONAL_POSTHOG_API_KEY", str(secret.get("posthogApiKey") or "").strip()),
    line("PERSONAL_POSTHOG_PROJECT_TOKEN", str(secret.get("posthogProjectToken") or "").strip()),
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
desired=""
deploy_id=""
if aws s3api head-object --bucket "$bucket" --key personal-web.sha256 >/dev/null 2>&1; then
  aws s3 cp "s3://${bucket}/personal-web.sha256" /tmp/personal-web.sha256 --only-show-errors
  desired=$(tr -d '[:space:]' < /tmp/personal-web.sha256)
fi
if aws s3api head-object --bucket "$bucket" --key personal-web.deploy.json >/dev/null 2>&1; then
  aws s3 cp "s3://${bucket}/personal-web.deploy.json" /tmp/personal-web.deploy.json --only-show-errors
  deploy_id=$(python3 -c 'import json; print(json.load(open("/tmp/personal-web.deploy.json")).get("id",""))')
fi
[ -n "$deploy_id" ] || deploy_id=$desired
publish_status() {
  STATUS_STATE=$1 STATUS_DETAIL=$2 STATUS_ID=$deploy_id STATUS_SHA=$desired python3 - <<'PY'
import json, os
from pathlib import Path
Path("/tmp/personal-web-deploy-status.json").write_text(json.dumps({
    "id": os.environ.get("STATUS_ID", ""),
    "sha": os.environ.get("STATUS_SHA", ""),
    "state": os.environ["STATUS_STATE"],
    "detail": os.environ.get("STATUS_DETAIL", ""),
}))
PY
  aws s3 cp /tmp/personal-web-deploy-status.json "s3://${bucket}/personal-web.deploy-status.json" --only-show-errors
}
health_check() {
  local attempt
  for attempt in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    curl -fsS http://127.0.0.1:8080/actuator/health >/dev/null && return 0
    sleep 3
  done
  return 1
}
install_desired() {
  local old=""
  [ -f /opt/personal-web/personal-web.sha256 ] && old=$(tr -d '[:space:]' < /opt/personal-web/personal-web.sha256)
  if [ "$desired" = "$old" ] && [ -s /opt/personal-web/personal-web.jar ]; then
    return 0
  fi
  if [ -s /opt/personal-web/personal-web.jar ]; then
    cp -a /opt/personal-web/personal-web.jar /opt/personal-web/personal-web.previous.jar
    [ -f /opt/personal-web/personal-web.sha256 ] && cp -a /opt/personal-web/personal-web.sha256 /opt/personal-web/personal-web.previous.sha256
  fi
  aws s3 cp "s3://${bucket}/personal-web.jar" /opt/personal-web/personal-web.jar.tmp --only-show-errors
  echo "${desired}  /opt/personal-web/personal-web.jar.tmp" | sha256sum -c - || return 1
  chown personalweb:personalweb /opt/personal-web/personal-web.jar.tmp
  mv /opt/personal-web/personal-web.jar.tmp /opt/personal-web/personal-web.jar
  printf '%s\n' "$desired" > /opt/personal-web/personal-web.sha256
  chown personalweb:personalweb /opt/personal-web/personal-web.jar /opt/personal-web/personal-web.sha256
  rm -f /var/lib/personal-web-applied.sha
}
restore_previous() {
  if [ ! -s /opt/personal-web/personal-web.previous.jar ] || [ ! -s /opt/personal-web/personal-web.previous.sha256 ]; then
    aws s3api head-object --bucket "$bucket" --key personal-web.previous.jar >/dev/null 2>&1 || return 1
    aws s3api head-object --bucket "$bucket" --key personal-web.previous.sha256 >/dev/null 2>&1 || return 1
    aws s3 cp "s3://${bucket}/personal-web.previous.jar" /opt/personal-web/personal-web.previous.jar --only-show-errors
    aws s3 cp "s3://${bucket}/personal-web.previous.sha256" /opt/personal-web/personal-web.previous.sha256 --only-show-errors
  fi
  chown personalweb:personalweb /opt/personal-web/personal-web.previous.jar
  mv /opt/personal-web/personal-web.previous.jar /opt/personal-web/personal-web.jar
  if [ -s /opt/personal-web/personal-web.previous.sha256 ]; then
    mv /opt/personal-web/personal-web.previous.sha256 /opt/personal-web/personal-web.sha256
  fi
  chown personalweb:personalweb /opt/personal-web/personal-web.jar /opt/personal-web/personal-web.sha256
  rm -f /var/lib/personal-web-applied.sha
  aws s3 cp /opt/personal-web/personal-web.jar "s3://${bucket}/personal-web.jar" --only-show-errors
  aws s3 cp /opt/personal-web/personal-web.sha256 "s3://${bucket}/personal-web.sha256" --only-show-errors
}
mark=/var/lib/personal-web-deploy-result
marked_id=""
marked_state=""
if [ -f "$mark" ]; then
  marked_id=$(cut -f1 "$mark")
  marked_state=$(cut -f2 "$mark")
fi
if [ "$ready" != "yes" ]; then
  if [ -n "$desired" ] && ! install_desired; then
    publish_status failed "jar checksum failed"
    exit 1
  fi
  publish_status staged "cutoverReady is not yes"
  echo "cutoverReady is not yes. Jar may be staged. Spring Boot stays stopped."
  exit 0
fi
if [ -z "$desired" ]; then
  publish_status failed "personal-web.jar is not in the release bucket"
  exit 1
fi
if [ "$marked_id" = "$deploy_id" ] && [ "$marked_state" = "rolled-back" ]; then
  publish_status rolled-back "kept the previous jar"
  exit 0
fi
if [ "$marked_id" = "$deploy_id" ] && [ "$marked_state" = "failed" ]; then
  publish_status failed "no previous jar survived the health check"
  exit 0
fi
if ! install_desired; then
  publish_status failed "jar checksum failed"
  exit 1
fi
nginx -t
systemctl restart nginx
stamp=/var/lib/personal-web-applied.sha
current=$(sha256sum /etc/personal-web/env /etc/ssl/personal-web/origin.pem /etc/ssl/personal-web/origin.key /opt/personal-web/personal-web.jar | sha256sum | awk '{print $1}')
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] && systemctl is-active --quiet personal-web; then
  publish_status healthy "already running"
  exit 0
fi
systemctl restart personal-web
if health_check; then
  printf '%s\n' "$current" > "$stamp"
  rm -f "$mark"
  publish_status healthy "actuator/health passed"
  exit 0
fi
systemctl stop personal-web || true
if restore_previous; then
  systemctl restart personal-web
  current=$(sha256sum /etc/personal-web/env /etc/ssl/personal-web/origin.pem /etc/ssl/personal-web/origin.key /opt/personal-web/personal-web.jar | sha256sum | awk '{print $1}')
  if health_check; then
    printf '%s\n' "$current" > "$stamp"
    printf '%s\t%s\n' "$deploy_id" rolled-back > "$mark"
    publish_status rolled-back "restored the previous jar"
    exit 1
  fi
fi
systemctl stop personal-web || true
printf '%s\t%s\n' "$deploy_id" failed > "$mark"
publish_status failed "health check failed"
exit 1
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
