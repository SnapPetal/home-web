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
# When ente/cloudflare-tunnel holds a tunnel token, the deployment also runs
# cloudflared. The token is injected as TUNNEL_TOKEN and is not logged.
# Ingress is the remotely managed tunnel config (photos-api.thonbecker.biz ->
# http://localhost:8080). While ente/tunnel-serving is not yes, the public
# endpoint stays as the rollback path. When it is yes, this script deploys
# without a public endpoint and clears the Lightsail public domain names.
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
searxng_dir="${script_dir}/../searxng"
cloudflared_dir="${searxng_dir}/cloudflared"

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

# stdout is the secret on success. stderr is the AWS error on failure.
# 2 means the secret does not exist yet.
read_secret() {
  local secret_id="$1"
  local attempt value rc err
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    err=$(mktemp)
    set +e
    value=$(aws secretsmanager get-secret-value \
      --secret-id "$secret_id" \
      --region "$AWS_REGION" \
      --query SecretString \
      --output text 2>"$err")
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      rm -f "$err"
      printf '%s' "$value"
      return 0
    fi
    if grep -q "ResourceNotFoundException" "$err"; then
      rm -f "$err"
      return 2
    fi
    echo "Attempt ${attempt}: cannot read ${secret_id} yet." >&2
    cat "$err" >&2
    rm -f "$err"
    if [ "$attempt" -eq 10 ]; then
      return 1
    fi
    sleep 10
  done
  return 1
}

read_public_state() {
  aws lightsail get-container-services \
    --service-name "$SERVICE_NAME" \
    --region "$AWS_REGION" \
    --query "containerServices[0].{publicDomainNames:publicDomainNames,publicEndpoint:publicEndpoint}" \
    --output json >"$1"
}

clear_public_domains() {
  local state_json status clear_json
  state_json=$(mktemp)
  read_public_state "$state_json"
  if ! status=$(python3 "$searxng_dir/clear_public_domains.py" status "$state_json"); then
    rm -f "$state_json"
    echo "Could not read Lightsail public domain names" >&2
    return 1
  fi
  rm -f "$state_json"
  case "$status" in
    absent)
      echo "No Lightsail public domain names to remove"
      return 0
      ;;
    endpoint-gone)
      echo "Lightsail public endpoint is already gone"
      return 0
      ;;
    present) ;;
    *)
      echo "Could not read Lightsail public domain names" >&2
      return 1
      ;;
  esac
  clear_json=$(mktemp)
  python3 "$searxng_dir/clear_public_domains.py" body \
    "$clear_json" "$SERVICE_NAME" "$CERTIFICATE_NAME"
  echo "Removing Lightsail public domain names before dropping the public endpoint"
  if ! aws lightsail update-container-service \
    --region "$AWS_REGION" \
    --cli-input-json "file://${clear_json}"; then
    rm -f "$clear_json"
    state_json=$(mktemp)
    read_public_state "$state_json"
    status=$(python3 "$searxng_dir/clear_public_domains.py" status "$state_json" || true)
    rm -f "$state_json"
    case "$status" in
      absent)
        echo "No Lightsail public domain names to remove"
        return 0
        ;;
      endpoint-gone)
        echo "Lightsail public endpoint is already gone"
        return 0
        ;;
    esac
    echo "Could not remove Lightsail public domain names" >&2
    return 1
  fi
  rm -f "$clear_json"
  sleep 10
  wait_for_service ready
}

SERVICE_NAME=$(require_output MuseumServiceName)
REPOSITORY_URI=$(require_output MuseumRepositoryUri)
CERTIFICATE_NAME=$(require_output MuseumCertificateName)
DOMAIN_NAME=$(require_output MuseumDomainName)
RUNTIME_SECRET_NAME=$(require_output RuntimeSecretName)
TUNNEL_SECRET_NAME=$(require_output TunnelSecretName)
TUNNEL_SERVING_SECRET_NAME=$(require_output TunnelServingSecretName)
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

set +e
serving_raw=$(read_secret "$TUNNEL_SERVING_SECRET_NAME")
serving_rc=$?
set -e
case "$serving_rc" in
  0) ;;
  2)
    echo "${TUNNEL_SERVING_SECRET_NAME} does not exist yet. Keeping the public endpoint."
    serving_raw='{"serving":"no"}'
    ;;
  *)
    echo "Refusing to deploy without a tunnel serving check." >&2
    exit 1
    ;;
esac
set +e
serving=$(printf '%s' "$serving_raw" | python3 "$script_dir/../personal-site/read-tunnel-serving.py" "ente/tunnel-serving")
serving_parse_rc=$?
set -e
unset serving_raw
if [ "$serving_parse_rc" -ne 0 ]; then
  exit "$serving_parse_rc"
fi
if [ "$serving" != "yes" ]; then
  serving=no
fi
echo "ente tunnel serving=${serving}"

set +e
tunnel_raw=$(read_secret "$TUNNEL_SECRET_NAME")
tunnel_rc=$?
set -e
case "$tunnel_rc" in
  0) ;;
  2)
    echo "${TUNNEL_SECRET_NAME} does not exist yet. The connector is not deployed."
    tunnel_raw='{"token":"REPLACE_ME","tunnelId":"REPLACE_ME"}'
    ;;
  *)
    exit 1
    ;;
esac
set +e
token=$(printf '%s' "$tunnel_raw" | python3 "$searxng_dir/tunnel_secret.py" extract-token)
token_rc=$?
set -e
if [ "$token_rc" -ne 0 ]; then
  unset tunnel_raw token
  exit "$token_rc"
fi
set +e
tunnel_id=$(printf '%s' "$tunnel_raw" | python3 "$searxng_dir/tunnel_secret.py" extract-tunnel-id)
tunnel_id_rc=$?
set -e
unset tunnel_raw
if [ "$tunnel_id_rc" -ne 0 ]; then
  unset token tunnel_id
  exit "$tunnel_id_rc"
fi
if [ -n "$token" ] && [ -n "${GITHUB_ACTIONS:-}" ]; then
  echo "::add-mask::${token}"
fi
if [ "$serving" = "yes" ] && [ -z "$token" ]; then
  echo "Refusing to remove the public endpoint until ${TUNNEL_SECRET_NAME} has a tunnel token." >&2
  unset token
  exit 1
fi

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

cloudflared_image=""
if [ -n "$token" ]; then
  set +e
  pin=$(python3 "$searxng_dir/render_deployment.py" cloudflared-pin "$cloudflared_dir/Dockerfile")
  pin_rc=$?
  set -e
  if [ "$pin_rc" -ne 0 ]; then
    unset runtime_json s3_json token
    exit "$pin_rc"
  fi
  cloudflared_version=$(printf '%s\n' "$pin" | sed -n '2p')
  if [ -z "$cloudflared_version" ]; then
    echo "cloudflared Dockerfile did not contain a version" >&2
    unset runtime_json s3_json token
    exit 1
  fi
  cloudflared_image="${REPOSITORY_URI}:cloudflared-${cloudflared_version}"
fi

deployment_json=$(mktemp)
chmod 600 "$deployment_json"
cleanup_deployment() {
  if [ -n "${deployment_json:-}" ] && [ -f "${deployment_json}" ]; then
    shred -u "$deployment_json" 2>/dev/null || rm -f "$deployment_json"
  fi
}
trap cleanup_deployment EXIT

RUNTIME_JSON="$runtime_json" S3_JSON="$s3_json" IMAGE="$image" \
  SERVICE_NAME="$SERVICE_NAME" PHOTOS_BUCKET="$PHOTOS_BUCKET" \
  ADMIN_USER_ID="$ADMIN_USER_ID" WEB_ORIGIN="$WEB_ORIGIN" \
  ENTE_ALLOW_REGISTRATION="${ENTE_ALLOW_REGISTRATION:-false}" \
  CLOUDFLARED_IMAGE="$cloudflared_image" TUNNEL_TOKEN="$token" \
  ENTE_TUNNEL_SERVING="$serving" ENTE_PORT=8080 ENTE_HEALTH_PATH=/ping \
  python3 "$script_dir/render_deployment.py" "$deployment_json"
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

if [ -n "$cloudflared_image" ]; then
  echo "Building ${cloudflared_image} for linux/amd64"
  docker build --platform linux/amd64 --pull \
    -f "$cloudflared_dir/Dockerfile" \
    -t "$cloudflared_image" \
    "$cloudflared_dir"
  architecture=$(docker image inspect "$cloudflared_image" --format '{{.Architecture}}')
  if [ "$architecture" != "amd64" ]; then
    echo "Refusing to push a ${architecture} cloudflared image." >&2
    exit 1
  fi
  docker image inspect "$cloudflared_image" --format '{{json .Config.Entrypoint}}' |
    python3 -c '
import json, sys
got = json.load(sys.stdin)
want = ["cloudflared", "--no-autoupdate", "tunnel", "run"]
if got != want:
    sys.exit("cloudflared entrypoint is %s" % (got,))
'
  docker push "$cloudflared_image"
fi

if [ "$serving" = "yes" ]; then
  clear_public_domains
fi

echo "Creating Lightsail deployment for ${image}"
create_deployment() {
  aws lightsail create-container-service-deployment \
    --region "$AWS_REGION" \
    --cli-input-json "file://${deployment_json}" >/dev/null
}
retry create_deployment
cleanup_deployment
trap - EXIT
unset token

echo "Waiting for the deployment to become active"
wait_for_service active

hostname=${SERVICE_URL#https://}
hostname=${hostname#http://}
hostname=${hostname%/}
echo "Container service URL: ${SERVICE_URL}"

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

if [ "$serving" = "yes" ]; then
  echo "Public endpoint omitted. ${DOMAIN_NAME} must already be a proxied CNAME to the ente tunnel."
  if [ -n "$tunnel_id" ]; then
    echo "Tunnel CNAME target: ${tunnel_id}.cfargotunnel.com"
  fi
  echo "Lightsail certificate ${CERTIFICATE_NAME} stays in the stack for a rollback deploy with serving=no."
  exit 0
fi
if [ -n "$cloudflared_image" ]; then
  echo "cloudflared is in this deployment. The public endpoint stays until ${TUNNEL_SERVING_SECRET_NAME} is yes."
  if [ -n "$tunnel_id" ]; then
    echo "After the tunnel is Healthy, point ${DOMAIN_NAME} at ${tunnel_id}.cfargotunnel.com."
  fi
else
  echo "${TUNNEL_SECRET_NAME} token is not set. cloudflared is not in this deployment."
  echo "Cloudflare CNAME target for ${DOMAIN_NAME} (hostname only): ${hostname}"
fi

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

# Query only the domain map. The full service document includes
# ENTE_MUSEUM_YAML_B64 and, once the connector is deployed, TUNNEL_TOKEN.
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
echo "This attachment is the rollback path while ${TUNNEL_SERVING_SECRET_NAME} is no."
echo "Point the proxied Cloudflare CNAME for ${WEB_DOMAIN} at the PhotosDistributionDomain output."
