#!/usr/bin/env bash
# Build the SearXNG image, push it to the private ECR repository created by
# searxng-stack, and roll it onto the Lightsail container service.
#
# CloudFormation creates the service, certificate, secret, and repository.
# It cannot deploy the container: the image has to be pushed first, and
# SEARXNG_SECRET must be read from Secrets Manager at deploy time. Lightsail
# stores that variable in plaintext in the deployment configuration.
#
# Invoked from .github/workflows/deploy.yml after `cdk deploy`.
# search.thonbecker.biz is published by the personal-web Cloudflare Tunnel.
# This script keeps the default public URL, which is the tunnel origin.
set -euo pipefail

STACK_NAME="${SEARXNG_STACK_NAME:-searxng-stack}"
AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
export AWS_REGION AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-$AWS_REGION}"

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required to build the SearXNG image" >&2
  exit 1
fi
if ! command -v aws >/dev/null 2>&1; then
  echo "aws CLI is required" >&2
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
    echo "searxng-stack output ${key} is missing. Deploy the stack first." >&2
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
SECRET_NAME=$(require_output SecretName)
SERVICE_URL=$(require_output ServiceUrl)

probe_service() {
  aws lightsail get-container-services \
    --service-name "$SERVICE_NAME" \
    --region "$AWS_REGION" \
    --query "containerServices[0].state" \
    --output text >/dev/null
}

# The deploy role's Lightsail permission is added by the same cdk deploy that
# creates the service. IAM can lag a few seconds behind stack completion.
echo "Waiting for Lightsail service ${SERVICE_NAME}"
retry probe_service
wait_for_service ready

if [ -n "${GITHUB_SHA:-}" ]; then
  image_tag="${GITHUB_SHA:0:12}"
else
  image_tag="local-$(date -u +%Y%m%d%H%M%S)"
fi
image="${REPOSITORY_URI}:${image_tag}"
registry="${REPOSITORY_URI%%/*}"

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

secret=$(aws secretsmanager get-secret-value \
  --secret-id "$SECRET_NAME" \
  --region "$AWS_REGION" \
  --query SecretString \
  --output text)
if [ -z "$secret" ] || [ "$secret" = "None" ]; then
  echo "Secrets Manager secret ${SECRET_NAME} is empty" >&2
  exit 1
fi
if [ -n "${GITHUB_ACTIONS:-}" ]; then
  echo "::add-mask::${secret}"
fi

deployment_json=$(mktemp)
trap 'rm -f "$deployment_json"' EXIT
chmod 600 "$deployment_json"
SECRET="$secret" IMAGE="$image" SERVICE_NAME="$SERVICE_NAME" \
  DOMAIN_NAME="$DOMAIN_NAME" python3 - "$deployment_json" <<'PY'
import json
import os
import sys

path = sys.argv[1]
service = os.environ["SERVICE_NAME"]
document = {
    "serviceName": service,
    "containers": {
        service: {
            "image": os.environ["IMAGE"],
            "environment": {
                "SEARXNG_SETTINGS_PATH": "/opt/searxng/settings.yml",
                "SEARXNG_BASE_URL": f"https://{os.environ['DOMAIN_NAME']}/",
                "SEARXNG_SECRET": os.environ["SECRET"],
                "SEARXNG_LIMITER": "false",
                "SEARXNG_IMAGE_PROXY": "true",
            },
            "ports": {"8080": "HTTP"},
        }
    },
    "publicEndpoint": {
        "containerName": service,
        "containerPort": 8080,
        "healthCheck": {
            "path": "/healthz",
            "successCodes": "200",
            "healthyThreshold": 2,
            "unhealthyThreshold": 2,
            "timeoutSeconds": 5,
            "intervalSeconds": 30,
        },
    },
}
with open(path, "w", encoding="utf-8") as handle:
    json.dump(document, handle)
PY

echo "Creating Lightsail deployment for ${image}"
create_deployment() {
  aws lightsail create-container-service-deployment \
    --region "$AWS_REGION" \
    --cli-input-json "file://${deployment_json}" >/dev/null
}
retry create_deployment
rm -f "$deployment_json"
trap - EXIT
unset secret

echo "Waiting for the deployment to become active"
wait_for_service active

hostname=${SERVICE_URL#https://}
hostname=${hostname#http://}
hostname=${hostname%/}
echo "Container service URL: ${SERVICE_URL}"
echo "Tunnel origin hostname for search.thonbecker.biz: ${hostname}"
echo "Point search.thonbecker.biz at the personal-web tunnel, not at this hostname."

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

# Query only the domain map. The full service document includes SEARXNG_SECRET.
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
echo "Attached ${DOMAIN_NAME}. Leave the DNS name on the personal-web tunnel."
echo "This attachment is the rollback path. The tunnel origin stays ${hostname}."
