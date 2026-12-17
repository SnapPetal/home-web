#!/usr/bin/env bash
# Build the museum image, push it to the private ECR repository created by
# ente-stack, roll it onto the Lightsail container service, and publish the
# static photos web export.
#
# CloudFormation creates the service, certificate, secrets, repository, web
# bucket, and CloudFront distribution. It does not deploy the container:
# the image has to be pushed first, and museum.yaml is built from Secrets
# Manager at deploy time. Lightsail stores that rendered YAML in plaintext
# in the deployment configuration.
#
# The script refuses to roll a deployment while ente/runtime still has
# REPLACE_ME placeholders or Ente's public sample keys. Generating new JWT,
# encryption, or hash keys makes existing libraries undecryptable.
#
# Invoked from .github/workflows/deploy.yml after `cdk deploy`.
set -euo pipefail

STACK_NAME="${ENTE_STACK_NAME:-ente-stack}"
AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
export AWS_REGION AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-$AWS_REGION}"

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
    echo "ente-stack output ${key} is missing. Deploy the stack first." >&2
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

SERVICE_NAME=$(require_output MuseumServiceName)
REPOSITORY_URI=$(require_output MuseumRepositoryUri)
CERTIFICATE_NAME=$(require_output MuseumCertificateName)
DOMAIN_NAME=$(require_output MuseumDomainName)
RUNTIME_SECRET_NAME=$(require_output RuntimeSecretName)
S3_SECRET_NAME=$(require_output S3SecretName)
SERVICE_URL=$(require_output MuseumServiceUrl)
WEB_BUCKET=$(require_output WebBucketName)
WEB_DOMAIN=$(require_output WebDomainName)
DISTRIBUTION_ID=$(require_output PhotosDistributionId)
PHOTOS_BUCKET=$(require_output BucketName)
ADMIN_USER_ID=$(require_output AdminUserId)
API_ORIGIN="https://${DOMAIN_NAME}"
WEB_ORIGIN="https://${WEB_DOMAIN}"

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

if [ -n "${GITHUB_SHA:-}" ]; then
  image_tag="${GITHUB_SHA:0:12}"
else
  image_tag="local-$(date -u +%Y%m%d%H%M%S)"
fi
image="${REPOSITORY_URI}:${image_tag}"
registry="${REPOSITORY_URI%%/*}"

deployment_json=$(mktemp)
trap 'rm -f "$deployment_json"' EXIT
chmod 600 "$deployment_json"

RUNTIME_JSON="$runtime_json" S3_JSON="$s3_json" IMAGE="$image" \
  SERVICE_NAME="$SERVICE_NAME" PHOTOS_BUCKET="$PHOTOS_BUCKET" \
  ADMIN_USER_ID="$ADMIN_USER_ID" API_ORIGIN="$API_ORIGIN" \
  WEB_ORIGIN="$WEB_ORIGIN" SCRIPT_DIR="$script_dir" \
  ENTE_ALLOW_REGISTRATION="${ENTE_ALLOW_REGISTRATION:-false}" \
  python3 - "$deployment_json" <<'PY'
import base64
import json
import os
import sys

sys.path.insert(0, os.environ["SCRIPT_DIR"])
from registration import parse_allow_registration

path = sys.argv[1]
runtime = json.loads(os.environ["RUNTIME_JSON"])
s3 = json.loads(os.environ["S3_JSON"])
allow_registration = parse_allow_registration(os.environ.get("ENTE_ALLOW_REGISTRATION"))

required = [
    "dbHost",
    "dbPort",
    "dbUser",
    "dbPassword",
    "jwtSecret",
    "keyEncryption",
    "keyHash",
    "smtpHost",
    "smtpPort",
    "smtpFrom",
    "smtpUsername",
    "smtpPassword",
]
missing = [key for key in required if key not in runtime or str(runtime[key]).strip() == ""]
placeholders = [
    key
    for key in required
    if str(runtime.get(key, "")).strip() in {"REPLACE_ME", "changeme"}
]
# Public sample values shipped in ente's configurations/local.yaml.
# Using them would mint a new key space and leave existing libraries unreadable.
sample_keys = {
    "jwtSecret": "i2DecQmfGreG6q1vBj5tCokhlN41gcfS2cjOs9Po-u8=",
    "keyEncryption": "yvmG/RnzKrbCb9L3mgsmoxXr9H7i2Z4qlbT0mL3ln4w=",
    "keyHash": "KXYiG07wC7GIgvCSdg+WmyWdXDAn6XKYJtp/wkEU7x573+byBRAYtpTP0wwvi8i/4l37uicX1dVTUzwH3sLZyw==",
}
samples = [key for key, value in sample_keys.items() if runtime.get(key) == value]
if missing or placeholders or samples:
    print(
        "ente/runtime is not ready. Fill the database, JWT, key, and SMTP "
        "values from the existing Ente library. Do not generate new JWT, "
        "encryption, or hash keys.",
        file=sys.stderr,
    )
    if missing:
        print(f"missing: {', '.join(missing)}", file=sys.stderr)
    if placeholders:
        print(f"placeholders: {', '.join(placeholders)}", file=sys.stderr)
    if samples:
        print(f"public sample keys: {', '.join(samples)}", file=sys.stderr)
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
    if key not in s3 or str(s3[key]).strip() == "":
        print(f"ente S3 secret is missing {key}", file=sys.stderr)
        sys.exit(1)
if s3["bucket"] != os.environ["PHOTOS_BUCKET"]:
    print(
        f"S3 secret bucket is {s3['bucket']}, expected {os.environ['PHOTOS_BUCKET']}",
        file=sys.stderr,
    )
    sys.exit(1)
admin = os.environ["ADMIN_USER_ID"]
if not admin.isdigit():
    print("admin user id must be numeric", file=sys.stderr)
    sys.exit(1)

def q(value: object) -> str:
    return json.dumps(str(value))

endpoint = f"s3.{s3['region']}.amazonaws.com"

def bucket_block(name: str) -> str:
    return "\n".join(
        [
            f"  {name}:",
            f"    key: {q(s3['accessKeyId'])}",
            f"    secret: {q(s3['secretAccessKey'])}",
            f"    endpoint: {q(endpoint)}",
            f"    region: {q(s3['region'])}",
            f"    bucket: {q(s3['bucket'])}",
        ]
    )

yaml = "\n".join(
    [
        "db:",
        f"  host: {q(host)}",
        f"  port: {int(port)}",
        "  name: ente_db",
        "  sslmode: require",
        f"  user: {q(runtime['dbUser'])}",
        f"  password: {q(runtime['dbPassword'])}",
        "",
        "s3:",
        "  are_local_buckets: false",
        "  use_path_style_urls: false",
        bucket_block("b2-eu-cen"),
        bucket_block("wasabi-eu-central-2-v3"),
        bucket_block("scw-eu-fr-v3"),
        "",
        "jwt:",
        f"  secret: {q(runtime['jwtSecret'])}",
        "",
        "key:",
        f"  encryption: {q(runtime['keyEncryption'])}",
        f"  hash: {q(runtime['keyHash'])}",
        "",
        "apps:",
        f"  photos: {os.environ['WEB_ORIGIN']}",
        "",
        "smtp:",
        f"  host: {q(runtime['smtpHost'])}",
        f"  port: {int(runtime['smtpPort'])}",
        f"  username: {q(runtime['smtpUsername'])}",
        f"  password: {q(runtime['smtpPassword'])}",
        f"  email: {q(runtime['smtpFrom'])}",
        "",
        "internal:",
        f"  disable-registration: {'false' if allow_registration else 'true'}",
        "  admins:",
        f"    - {admin}",
        "",
    ]
)
print(
    f"Ente registration: {'ENABLED' if allow_registration else 'DISABLED'} "
    f"(disable-registration: {'false' if allow_registration else 'true'})"
)
encoded = base64.b64encode(yaml.encode()).decode()

if os.environ.get("GITHUB_ACTIONS"):
    for value in (
        runtime["dbPassword"],
        runtime["jwtSecret"],
        runtime["keyEncryption"],
        runtime["keyHash"],
        runtime["smtpPassword"],
        s3["secretAccessKey"],
        encoded,
    ):
        print(f"::add-mask::{value}")

document = {
    "serviceName": os.environ["SERVICE_NAME"],
    "containers": {
        os.environ["SERVICE_NAME"]: {
            "image": os.environ["IMAGE"],
            "environment": {"ENTE_MUSEUM_YAML_B64": encoded},
            "ports": {"8080": "HTTP"},
        }
    },
    "publicEndpoint": {
        "containerName": os.environ["SERVICE_NAME"],
        "containerPort": 8080,
        "healthCheck": {
            "path": "/ping",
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

echo "Building ${image} for linux/amd64"
docker build --platform linux/amd64 --pull -t "$image" "$script_dir"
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
echo "Cloudflare CNAME target for ${DOMAIN_NAME} (hostname only): ${hostname}"

web_dockerfile="${script_dir}/web/Dockerfile"
web_image=$(awk 'toupper($1) == "FROM" { print $2; exit }' "$web_dockerfile")
if [ -z "$web_image" ]; then
  echo "No FROM image in ${web_dockerfile}" >&2
  exit 1
fi

echo "Publishing ${web_image} to s3://${WEB_BUCKET}"
extract_name="ente-web-extract-$$"
docker rm -f "$extract_name" >/dev/null 2>&1 || true
docker pull --platform linux/amd64 "$web_image"
docker create --platform linux/amd64 --name "$extract_name" "$web_image"
web_dir=$(mktemp -d)
cleanup_web() {
  docker rm -f "$extract_name" >/dev/null 2>&1 || true
  rm -rf "$web_dir"
}
trap cleanup_web EXIT
docker cp "${extract_name}:/out/photos/." "$web_dir/"
docker rm -f "$extract_name" >/dev/null
if [ ! -f "${web_dir}/index.html" ]; then
  echo "photos export is missing index.html" >&2
  exit 1
fi
find "$web_dir" -name '*.js' -print0 |
  xargs -0 -r sed -i "s#ENTE_API_ORIGIN_PLACEHOLDER#${API_ORIGIN}#g"
if grep -R -F -q "ENTE_API_ORIGIN_PLACEHOLDER" "$web_dir"; then
  echo "ENTE_API_ORIGIN_PLACEHOLDER is still in the photos export" >&2
  exit 1
fi
if ! grep -R -F -q --include='*.js' "$API_ORIGIN" "$web_dir"; then
  echo "photos export does not reference ${API_ORIGIN}" >&2
  exit 1
fi
aws s3 sync "$web_dir" "s3://${WEB_BUCKET}" --delete --only-show-errors --region "$AWS_REGION"
aws cloudfront create-invalidation \
  --distribution-id "$DISTRIBUTION_ID" \
  --paths "/*" >/dev/null
echo "Published photos web. CloudFront domain is the CNAME target for ${WEB_DOMAIN}."
rm -rf "$web_dir"
trap - EXIT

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
echo "Point the proxied Cloudflare CNAME for ${WEB_DOMAIN} at the PhotosDistributionDomain output."
