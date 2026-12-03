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
failed_sha_file=/var/lib/personal-web-failed.sha
jar_updated=0
new_jar_sha=""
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
  if [ -f "$failed_sha_file" ] && [ "$(cat "$failed_sha_file")" = "$new" ] && [ -s /opt/personal-web/personal-web.jar ]; then
    echo "Skipping jar ${new}; previous startup check failed and rolled back"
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
  jar_updated=1
  new_jar_sha="$new"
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
if [ "$jar_updated" -eq 1 ] && [ -s /opt/personal-web/personal-web.jar.previous ]; then
  healthy=0
  http_code=""
  attempt=0
  while [ "$attempt" -lt 45 ]; do
    attempt=$((attempt + 1))
    if systemctl is-active --quiet personal-web; then
      http_code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8080/booking 2>/dev/null || true)
      case "$http_code" in
        2??|3??|4??)
          healthy=1
          break
          ;;
      esac
    fi
    sleep 2
  done
  if [ "$healthy" -ne 1 ]; then
    echo "personal-web failed local health check for jar ${new_jar_sha}; rolling back to personal-web.jar.previous" >&2
    printf '%s\n' "$new_jar_sha" > "$failed_sha_file"
    cp -a /opt/personal-web/personal-web.jar.previous /opt/personal-web/personal-web.jar
    if [ -f /opt/personal-web/personal-web.sha256.previous ]; then
      cp -a /opt/personal-web/personal-web.sha256.previous /opt/personal-web/personal-web.sha256
    else
      rm -f /opt/personal-web/personal-web.sha256
    fi
    systemctl restart personal-web
    rolled_back=$(sha256sum /etc/personal-web/env /etc/ssl/personal-web/origin.pem /etc/ssl/personal-web/origin.key /opt/personal-web/personal-web.jar | sha256sum | awk '{print $1}')
    printf '%s\n' "$rolled_back" > "$stamp"
    exit 1
  fi
  rm -f "$failed_sha_file"
  printf '%s\n' "$current" > "$stamp"
  echo "personal-web restarted and passed local health check (HTTP ${http_code}). Previous jar: /opt/personal-web/personal-web.jar.previous"
  exit 0
fi
if [ "$jar_updated" -eq 1 ]; then
  rm -f "$failed_sha_file"
fi
printf '%s\n' "$current" > "$stamp"
echo "personal-web restarted. Previous jar: /opt/personal-web/personal-web.jar.previous"
exit 0
