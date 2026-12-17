#!/bin/bash
# Pull the published jar and start Spring Boot once cutoverReady is yes.
set -euo pipefail

# Serialize concurrent runs from the background timer and SSM push deploys.
exec 9>/run/personal-web-apply.lock
flock 9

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

def write_atomic(target: Path, content: str, mode: int) -> None:
    tmp = target.with_name(f".{target.name}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, target)
    except Exception:
        try:
            tmp.unlink()
        except FileNotFoundError:
            pass
        raise

secret = json.loads(os.environ["RUNTIME_JSON"])
ready = str(secret.get("cutoverReady", "")).strip()
write_atomic(Path("/run/personal-web-cutover"), ready + "\n", 0o600)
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
write_atomic(Path("/etc/ssl/personal-web/origin.pem"), cert, 0o644)
write_atomic(Path("/etc/ssl/personal-web/origin.key"), key, 0o600)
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
write_atomic(Path("/etc/personal-web/env"), env, 0o600)
PY
unset RUNTIME_JSON AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
ready=$(tr -d '[:space:]' < /run/personal-web-cutover)
rm -f /run/personal-web-cutover
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export AWS_DEFAULT_REGION=$region
failed_sha_file=/var/lib/personal-web-failed.sha
jar_updated=0
new_jar_sha=""

compute_app_stamp() {
  local inputs=(
    /etc/personal-web/env
    /opt/personal-web/personal-web.jar
  )
  if [ -f /etc/systemd/system/personal-web.service ]; then
    inputs+=(/etc/systemd/system/personal-web.service)
  fi
  if [ -f /usr/lib/jvm/temurin-25-jre-amd64/release ]; then
    inputs+=(/usr/lib/jvm/temurin-25-jre-amd64/release)
  elif [ -f /opt/java/release ]; then
    inputs+=(/opt/java/release)
  fi
  sha256sum "${inputs[@]}" | sha256sum | awk '{print $1}'
}

wait_for_health() {
  local attempt=0
  http_code=""
  while [ "$attempt" -lt 45 ]; do
    attempt=$((attempt + 1))
    if systemctl is-active --quiet personal-web; then
      http_code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:8080/booking 2>/dev/null || true)
      case "$http_code" in
        2??|3??)
          return 0
          ;;
      esac
    fi
    sleep 2
  done
  return 1
}

sync_jar() {
  local jar_key="personal-web.jar"
  local new=""
  local manifest_tmp=""

  # Prefer immutable versioned release manifest current.json when present;
  # fall back to legacy personal-web.sha256 + personal-web.jar.
  if aws s3api head-object --bucket "$bucket" --key current.json >/dev/null 2>&1; then
    manifest_tmp=$(mktemp)
    if ! aws s3 cp "s3://${bucket}/current.json" "$manifest_tmp" --only-show-errors; then
      rm -f "$manifest_tmp"
      return 1
    fi
    local parsed=""
    if ! parsed=$(python3 - "$manifest_tmp" <<'PY'
import json, re, sys
with open(sys.argv[1], encoding="utf-8") as handle:
    data = json.load(handle)
key = str(data.get("key", "")).strip()
sha = str(data.get("sha256", "")).strip().lower()
if not key or key.startswith("/") or ".." in key.split("/") or re.search(r"\s", key):
    print(f"Invalid release key in current.json: {key!r}", file=sys.stderr)
    sys.exit(1)
if re.fullmatch(r"[0-9a-f]{64}", sha) is None:
    print(f"Invalid sha256 in current.json: {sha!r}", file=sys.stderr)
    sys.exit(1)
print(f"{sha}\t{key}")
PY
    ); then
      rm -f "$manifest_tmp"
      return 1
    fi
    rm -f "$manifest_tmp"
    IFS=$'\t' read -r new jar_key <<< "$parsed"
  elif aws s3api head-object --bucket "$bucket" --key personal-web.sha256 >/dev/null 2>&1; then
    manifest_tmp=$(mktemp)
    if ! aws s3 cp "s3://${bucket}/personal-web.sha256" "$manifest_tmp" --only-show-errors; then
      rm -f "$manifest_tmp"
      return 1
    fi
    # CI uploads sha256sum output, "<hash>  personal-web.jar".
    new=$(awk '{print tolower($1); exit}' "$manifest_tmp")
    rm -f "$manifest_tmp"
  else
    return 2
  fi

  local old=""
  [ -f /opt/personal-web/personal-web.sha256 ] && old=$(awk '{print tolower($1); exit}' /opt/personal-web/personal-web.sha256)
  if [ "$new" = "$old" ] && [ -s /opt/personal-web/personal-web.jar ]; then
    return 0
  fi
  if [ -f "$failed_sha_file" ] && [ "$(cat "$failed_sha_file")" = "$new" ] && [ -s /opt/personal-web/personal-web.jar ]; then
    echo "Skipping jar ${new}; previous startup check failed and rolled back" >&2
    if [ "${PERSONAL_WEB_FAIL_ON_SKIPPED_SHA:-0}" = "1" ]; then
      return 1
    fi
    return 0
  fi
  if ! aws s3 cp "s3://${bucket}/${jar_key}" /opt/personal-web/personal-web.jar.tmp --only-show-errors; then
    rm -f /opt/personal-web/personal-web.jar.tmp
    return 1
  fi
  if ! echo "${new}  /opt/personal-web/personal-web.jar.tmp" | sha256sum -c -; then
    rm -f /opt/personal-web/personal-web.jar.tmp
    return 1
  fi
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
sync_rc=0
sync_jar || sync_rc=$?
if [ "$sync_rc" -eq 2 ]; then
  echo "personal-web.jar is not in s3://${bucket} yet" >&2
  exit 1
elif [ "$sync_rc" -ne 0 ]; then
  exit "$sync_rc"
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
current=$(compute_app_stamp)
if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] && systemctl is-active --quiet personal-web; then
  exit 0
fi
systemctl restart personal-web
http_code=""
if wait_for_health; then
  if [ "$jar_updated" -eq 1 ]; then
    rm -f "$failed_sha_file"
  fi
  printf '%s\n' "$current" > "$stamp"
  echo "personal-web restarted and passed local health check (HTTP ${http_code}). Previous jar: /opt/personal-web/personal-web.jar.previous"
  exit 0
fi
if [ "$jar_updated" -eq 1 ] && [ -s /opt/personal-web/personal-web.jar.previous ]; then
  echo "personal-web failed local health check (HTTP ${http_code:-none}) for jar ${new_jar_sha}; rolling back to personal-web.jar.previous" >&2
  printf '%s\n' "$new_jar_sha" > "$failed_sha_file"
  cp -a /opt/personal-web/personal-web.jar.previous /opt/personal-web/personal-web.jar
  if [ -f /opt/personal-web/personal-web.sha256.previous ]; then
    cp -a /opt/personal-web/personal-web.sha256.previous /opt/personal-web/personal-web.sha256
  else
    rm -f /opt/personal-web/personal-web.sha256
  fi
  systemctl restart personal-web
  rolled_back=$(compute_app_stamp)
  printf '%s\n' "$rolled_back" > "$stamp"
  exit 1
fi
echo "personal-web failed local health check (HTTP ${http_code:-none}) after restart; not stamping applied state" >&2
exit 1
