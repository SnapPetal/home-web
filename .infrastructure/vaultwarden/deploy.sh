#!/usr/bin/env bash
# Compile Vaultwarden with the s3 feature, push it to ECR, and roll it onto
# the Lightsail container service.
#
# The published vaultwarden/server image is built with
# sqlite,mysql,postgresql only. Lightsail has no persistent disk, so this
# script builds the pinned tag with the s3 feature as well. Attachments,
# Sends, and the RSA key are configured on S3. The database is Postgres.
#
# The script does not roll a deployment until vaultwarden/runtime has
# cutoverReady=yes. Leave that as "no" until pgloader and the S3 copy in
# the maintenance window have finished.
#
# Lightsail stores the container environment, including DATABASE_URL and
# ADMIN_TOKEN, in plaintext.
#
# Invoked from .github/workflows/deploy.yml after `cdk deploy`.
set -euo pipefail

STACK_NAME="${VAULTWARDEN_STACK_NAME:-vaultwarden-stack}"
AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
export AWS_REGION AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-$AWS_REGION}"
DATA_BUCKET="vaultwarden-data-thonbecker"
DB_NAME="vaultwarden"
DOMAIN="vault.thonbecker.biz"

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required" >&2
  exit 1
fi
if ! command -v aws >/dev/null 2>&1; then
  echo "aws CLI is required" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required" >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "git is required to clone the pinned Vaultwarden tag" >&2
  exit 1
fi

retry() {
  local attempt
  for attempt in 1 2 3 4 5; do
    if "$@"; then
      return 0
    fi
    echo "Command failed (attempt ${attempt}); retrying in 15s" >&2
    sleep 15
  done
  echo "Command failed after ${attempt} attempts: $*" >&2
  return 1
}

output_value() {
  local key="$1"
  aws cloudformation describe-stacks \
    --stack-name "$STACK_NAME" \
    --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='${key}'].OutputValue | [0]" \
    --output text
}

require_output() {
  local key="$1"
  local value
  value=$(output_value "$key")
  if [ -z "$value" ] || [ "$value" = "None" ]; then
    echo "vaultwarden-stack output ${key} is missing. Deploy the stack first." >&2
    exit 1
  fi
  printf '%s' "$value"
}

wait_for_service() {
  local wanted="$1"
  local state deployment attempt
  for attempt in $(seq 1 40); do
    state=$(aws lightsail get-container-services \
      --service-name "$SERVICE_NAME" \
      --region "$AWS_REGION" \
      --query "containerServices[0].state" \
      --output text)
    deployment=$(aws lightsail get-container-services \
      --service-name "$SERVICE_NAME" \
      --region "$AWS_REGION" \
      --query "containerServices[0].currentDeployment.state" \
      --output text)
    echo "Container service state: ${state}; deployment: ${deployment}"
    case "$state" in
      FAILED|DISABLED)
        echo "Container service entered state ${state}" >&2
        return 1
        ;;
    esac
    case "$wanted" in
      ready)
        case "$state" in
          READY|RUNNING) return 0 ;;
        esac
        ;;
      active)
        if [ "$state" = "RUNNING" ] && [ "$deployment" = "ACTIVE" ]; then
          return 0
        fi
        if [ "$deployment" = "FAILED" ]; then
          echo "Lightsail deployment failed" >&2
          return 1
        fi
        ;;
    esac
    sleep 15
  done
  echo "Timed out waiting for ${SERVICE_NAME} (${wanted})" >&2
  return 1
}

SERVICE_NAME=$(require_output ServiceName)
REPOSITORY_URI=$(require_output RepositoryUri)
CERTIFICATE_NAME=$(require_output CertificateName)
DOMAIN_NAME=$(require_output DomainName)
RUNTIME_SECRET_NAME=$(require_output RuntimeSecretName)
S3_SECRET_NAME=$(require_output S3SecretName)
SERVICE_URL=$(require_output ServiceUrl)
BUCKET_NAME=$(require_output BucketName)
VERSION=$(require_output Version)

if [ "$DOMAIN_NAME" != "$DOMAIN" ] || [ "$BUCKET_NAME" != "$DATA_BUCKET" ]; then
  echo "Stack outputs do not match the expected domain or bucket" >&2
  exit 1
fi

probe_service() {
  aws lightsail get-container-services \
    --service-name "$SERVICE_NAME" \
    --region "$AWS_REGION" \
    --query "containerServices[0].state" \
    --output text >/dev/null
}

echo "Waiting for Lightsail service ${SERVICE_NAME}"
retry probe_service
wait_for_service ready

runtime_json=$(aws secretsmanager get-secret-value \
  --secret-id "$RUNTIME_SECRET_NAME" \
  --region "$AWS_REGION" \
  --query SecretString \
  --output text)
s3_json=$(aws secretsmanager get-secret-value \
  --secret-id "$S3_SECRET_NAME" \
  --region "$AWS_REGION" \
  --query SecretString \
  --output text)

image="${REPOSITORY_URI}:${VERSION}-s3"
registry="${REPOSITORY_URI%%/*}"

deployment_json=$(mktemp)
trap 'rm -f "$deployment_json"' EXIT
chmod 600 "$deployment_json"

RUNTIME_JSON="$runtime_json" S3_JSON="$s3_json" IMAGE="$image" \
  SERVICE_NAME="$SERVICE_NAME" DATA_BUCKET="$DATA_BUCKET" \
  DB_NAME="$DB_NAME" DOMAIN="$DOMAIN" python3 - "$deployment_json" <<'PY'
import json
import os
import sys
from urllib.parse import quote

path = sys.argv[1]
runtime = json.loads(os.environ["RUNTIME_JSON"])
s3 = json.loads(os.environ["S3_JSON"])

required = [
    "dbHost",
    "dbPort",
    "dbUser",
    "dbPassword",
    "adminToken",
    "smtpFrom",
    "smtpUsername",
    "smtpPassword",
    "cutoverReady",
]
missing = [key for key in required if str(runtime.get(key, "")).strip() == ""]
placeholders = [
    key
    for key in required
    if key != "cutoverReady" and str(runtime.get(key, "")).strip() == "REPLACE_ME"
]
if runtime.get("cutoverReady") != "yes":
    print(
        "vaultwarden/runtime cutoverReady is not yes. "
        "Finish pgloader and the S3 copy, then set cutoverReady to yes. "
        "The container will not start before that.",
        file=sys.stderr,
    )
    sys.exit(1)
if missing or placeholders:
    print(
        "vaultwarden/runtime is incomplete. Copy the current admin token and "
        "SMTP settings, and the Lightsail Postgres user created for database "
        "vaultwarden. Do not invent a new admin token.",
        file=sys.stderr,
    )
    if missing:
        print(f"missing: {', '.join(missing)}", file=sys.stderr)
    if placeholders:
        print(f"placeholders: {', '.join(placeholders)}", file=sys.stderr)
    sys.exit(1)

token = str(runtime["adminToken"]).strip()
if not token.startswith("$argon2"):
    print(
        "adminToken must be the existing Argon2 PHC string from VAULTWARDEN_ADMIN_TOKEN",
        file=sys.stderr,
    )
    sys.exit(1)

host = str(runtime["dbHost"]).strip()
if host in {"localhost", "127.0.0.1", "postgres"}:
    print(f"dbHost {host} is not the Lightsail database endpoint", file=sys.stderr)
    sys.exit(1)
port = str(runtime["dbPort"]).strip()
if not port.isdigit():
    print("dbPort must be numeric", file=sys.stderr)
    sys.exit(1)

for key in ("accessKeyId", "secretAccessKey", "region", "bucket"):
    if str(s3.get(key, "")).strip() == "":
        print(f"Vaultwarden S3 secret is missing {key}", file=sys.stderr)
        sys.exit(1)
if s3["bucket"] != os.environ["DATA_BUCKET"]:
    print(
        f"S3 secret bucket is {s3['bucket']}, expected {os.environ['DATA_BUCKET']}",
        file=sys.stderr,
    )
    sys.exit(1)

user = quote(str(runtime["dbUser"]).strip(), safe="")
password = quote(str(runtime["dbPassword"]).strip(), safe="")
database_url = (
    f"postgresql://{user}:{password}@{host}:{port}/{os.environ['DB_NAME']}?sslmode=require"
)
bucket = s3["bucket"]
region = s3["region"]
prefix = f"s3://{bucket}/data"
domain = os.environ["DOMAIN"]

if os.environ.get("GITHUB_ACTIONS"):
    for value in (
        token,
        runtime["dbPassword"],
        runtime["smtpPassword"],
        s3["secretAccessKey"],
        database_url,
    ):
        print(f"::add-mask::{value}")

environment = {
    "DOMAIN": f"https://{domain}",
    "DATABASE_URL": database_url,
    "DATA_FOLDER": prefix,
    "ATTACHMENTS_FOLDER": f"{prefix}/attachments",
    "SENDS_FOLDER": f"{prefix}/sends",
    "ICON_CACHE_FOLDER": f"{prefix}/icon_cache",
    "TMP_FOLDER": "/tmp",
    "TEMPLATES_FOLDER": "/tmp/vaultwarden-templates",
    "AWS_ACCESS_KEY_ID": s3["accessKeyId"],
    "AWS_SECRET_ACCESS_KEY": s3["secretAccessKey"],
    "AWS_REGION": region,
    "ADMIN_TOKEN": token,
    "SMTP_HOST": "smtp.gmail.com",
    "SMTP_PORT": "587",
    "SMTP_SECURITY": "starttls",
    "SMTP_FROM": str(runtime["smtpFrom"]).strip(),
    "SMTP_USERNAME": str(runtime["smtpUsername"]).strip(),
    "SMTP_PASSWORD": str(runtime["smtpPassword"]).strip(),
    "SIGNUPS_ALLOWED": "false",
    "SIGNUPS_VERIFY": "true",
    "ORG_CREATION_USERS": "none",
    "ENABLE_WEBSOCKET": "true",
    "ROCKET_PORT": "80",
    "ALLOWED_CONNECT_SRC": f"https://{bucket}.s3.{region}.amazonaws.com",
}
document = {
    "serviceName": os.environ["SERVICE_NAME"],
    "containers": {
        os.environ["SERVICE_NAME"]: {
            "image": os.environ["IMAGE"],
            "command": [
                "/bin/sh",
                "-c",
                "mkdir -p /tmp/vaultwarden-templates && exec /start.sh",
            ],
            "environment": environment,
            "ports": {"80": "HTTP"},
        }
    },
    "publicEndpoint": {
        "containerName": os.environ["SERVICE_NAME"],
        "containerPort": 80,
        "healthCheck": {
            "path": "/alive",
            "successCodes": "200",
            "healthyThreshold": 2,
            "unhealthyThreshold": 3,
            "timeoutSeconds": 10,
            "intervalSeconds": 30,
        },
    },
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(document, handle)
PY
unset runtime_json s3_json

image_exists() {
  aws ecr describe-images \
    --repository-name "${REPOSITORY_URI##*/}" \
    --region "$AWS_REGION" \
    --image-ids "imageTag=${VERSION}-s3" \
    --query "imageDetails[0].imageTags" \
    --output text >/dev/null 2>&1
}

if image_exists; then
  echo "Reusing ${image}"
else
  echo "Building ${image} for linux/amd64 with the s3 feature"
  src=$(mktemp -d)
  cleanup_src() {
    rm -rf "$src"
  }
  trap 'rm -f "$deployment_json"; rm -rf "$src"' EXIT
  git clone --depth 1 --branch "$VERSION" \
    https://github.com/dani-garcia/vaultwarden.git "$src"
  DOCKER_BUILDKIT=1 docker build \
    --platform linux/amd64 \
    --build-arg DB=sqlite,mysql,postgresql,s3 \
    -f docker/Dockerfile.debian \
    -t "$image" \
    "$src"
  rm -rf "$src"
  trap 'rm -f "$deployment_json"' EXIT
  architecture=$(docker image inspect "$image" --format '{{.Architecture}}')
  if [ "$architecture" != "amd64" ]; then
    echo "Refusing to push a ${architecture} image. Lightsail container services require amd64." >&2
    exit 1
  fi
  login_to_ecr() {
    aws ecr get-login-password --region "$AWS_REGION" |
      docker login --username AWS --password-stdin "$registry"
  }
  retry login_to_ecr
  docker push "$image"
fi

echo "Creating Lightsail deployment for ${image}"
create_deployment() {
  aws lightsail create-container-service-deployment \
    --region "$AWS_REGION" \
    --cli-input-json "file://${deployment_json}" >/dev/null
}
retry create_deployment
rm -f "$deployment_json"
trap - EXIT

echo "Waiting for the deployment to become active"
wait_for_service active

hostname=${SERVICE_URL#https://}
hostname=${hostname#http://}
hostname=${hostname%/}
echo "Container service URL: ${SERVICE_URL}"
echo "This URL bypasses Cloudflare, including the WAF rule on /admin."
echo "Cloudflare CNAME target for ${DOMAIN_NAME} (hostname only): ${hostname}"

cert_json=$(mktemp)
aws lightsail get-certificates \
  --region "$AWS_REGION" \
  --certificate-name "$CERTIFICATE_NAME" \
  --include-certificate-details \
  --output json >"$cert_json"

python3 - "$cert_json" "$DOMAIN_NAME" <<'PY'
import json
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    payload = json.load(handle)
domain = sys.argv[2]
certs = payload.get("certificates") or []
if not certs:
    sys.exit("GetCertificates returned no certificate")
summary = certs[0]
detail = summary.get("certificateDetail") or {}
status = detail.get("status") or summary.get("status") or "UNKNOWN"
records = detail.get("domainValidationRecords") or summary.get("domainValidationRecords") or []
print(f"Certificate status: {status}")
if records:
    print("Add each validation record in Cloudflare as a DNS-only CNAME (grey cloud).")
    print("Proxying a validation record prevents Lightsail from issuing the certificate.")
for record in records:
    resource = record.get("resourceRecord") or {}
    print(
        "validation "
        f"name={resource.get('name', '')} "
        f"type={resource.get('type', '')} "
        f"value={resource.get('value', '')}"
    )
if status != "ISSUED":
    print(
        "Certificate is not ISSUED yet. After the DNS-only validation CNAME "
        f"propagates, re-run this workflow to attach {domain}."
    )
with open(sys.argv[1] + ".status", "w", encoding="utf-8") as handle:
    handle.write(status)
PY
cert_status=$(cat "${cert_json}.status")
rm -f "$cert_json" "${cert_json}.status"

if [ "$cert_status" != "ISSUED" ]; then
  exit 0
fi

service_json=$(mktemp)
aws lightsail get-container-services \
  --service-name "$SERVICE_NAME" \
  --region "$AWS_REGION" \
  --query "containerServices[0].publicDomainNames" \
  --output json >"$service_json"
if CERTIFICATE_NAME="$CERTIFICATE_NAME" DOMAIN_NAME="$DOMAIN_NAME" \
  python3 - "$service_json" <<'PY'
import json
import os
import sys

with open(sys.argv[1], encoding="utf-8") as handle:
    names = json.load(handle) or {}
domains = names.get(os.environ["CERTIFICATE_NAME"]) or []
sys.exit(0 if os.environ["DOMAIN_NAME"] in domains else 1)
PY
then
  rm -f "$service_json"
  echo "${DOMAIN_NAME} is already attached to ${SERVICE_NAME}"
  exit 0
fi
rm -f "$service_json"

echo "Attaching ${DOMAIN_NAME} to ${SERVICE_NAME}"
attach_json=$(mktemp)
python3 - "$attach_json" "$SERVICE_NAME" "$CERTIFICATE_NAME" "$DOMAIN_NAME" <<'PY'
import json
import sys

path, service, certificate, domain = sys.argv[1:]
with open(path, "w", encoding="utf-8") as handle:
    json.dump(
        {
            "serviceName": service,
            "publicDomainNames": {certificate: [domain]},
        },
        handle,
    )
PY
aws lightsail update-container-service \
  --region "$AWS_REGION" \
  --cli-input-json "file://${attach_json}" >/dev/null
rm -f "$attach_json"
wait_for_service active
echo "Attached ${DOMAIN_NAME}. Point the proxied Cloudflare CNAME at ${hostname}."
echo "Keep the existing Cloudflare WAF rule on ${DOMAIN_NAME}/admin."
