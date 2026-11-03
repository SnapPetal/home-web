#!/usr/bin/env bash
# Build the SearXNG image, push it to the private ECR repository created by
# searxng-stack, and roll it onto the Lightsail container service.
#
# CloudFormation creates the service, certificate, secrets, and repository.
# It cannot deploy the container: the image has to be pushed first, and
# SEARXNG_SECRET must be read from Secrets Manager at deploy time. Lightsail
# stores that variable in plaintext in the deployment configuration.
#
# When searxng/cloudflare-tunnel holds a tunnel token, the deployment also
# runs cloudflared. The token is injected as TUNNEL_TOKEN and is not logged.
# Ingress is the remotely managed tunnel config (search.thonbecker.biz ->
# http://localhost:8080). While searxng/tunnel-serving is not yes, the
# public endpoint stays. When it is yes, this script deploys without a
# public endpoint and clears the Lightsail public domain names.
#
# Invoked from .github/workflows/deploy.yml after `cdk deploy`.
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
  local state deployment attempt current_version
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
        current_version=$(aws lightsail get-container-services --service-name "$SERVICE_NAME" \
          --query 'containerServices[0].currentDeployment.version' --output text)
        if [ "$state" = "RUNNING" ] && [ "$deployment" = "ACTIVE" ] && \
          [ "$current_version" = "${expected_deployment_version:-}" ]; then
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
  if ! status=$(python3 "$script_dir/clear_public_domains.py" status "$state_json"); then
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
  # AWS CLI 2.37.13 sends {"publicDomainNames":{}} unchanged, and Lightsail
  # rejects that body with "must specify at least one parameter to update".
  # An empty domain list on the certificate is a real parameter. The same
  # CLI keeps the empty array.
  clear_json=$(mktemp)
  python3 "$script_dir/clear_public_domains.py" body \
    "$clear_json" "$SERVICE_NAME" "$CERTIFICATE_NAME"
  echo "Removing Lightsail public domain names before dropping the public endpoint"
  if ! aws lightsail update-container-service \
    --region "$AWS_REGION" \
    --cli-input-json "file://${clear_json}"; then
    rm -f "$clear_json"
    state_json=$(mktemp)
    read_public_state "$state_json"
    status=$(python3 "$script_dir/clear_public_domains.py" status "$state_json" || true)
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

SERVICE_NAME=$(require_output ServiceName)
REPOSITORY_URI=$(require_output RepositoryUri)
CERTIFICATE_NAME=$(require_output CertificateName)
DOMAIN_NAME=$(require_output DomainName)
SECRET_NAME=$(require_output SecretName)
SERVICE_URL=$(require_output ServiceUrl)
TUNNEL_SECRET_NAME=$(require_output TunnelSecretName)
TUNNEL_SERVING_SECRET_NAME=$(require_output TunnelServingSecretName)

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
serving=$(printf '%s' "$serving_raw" | python3 "$script_dir/../personal-site/read-tunnel-serving.py" "searxng/tunnel-serving")
serving_parse_rc=$?
set -e
unset serving_raw
if [ "$serving_parse_rc" -ne 0 ]; then
  exit "$serving_parse_rc"
fi
if [ "$serving" != "yes" ]; then
  serving=no
fi
echo "searxng tunnel serving=${serving}"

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
token=$(printf '%s' "$tunnel_raw" | python3 "$script_dir/tunnel_secret.py" extract-token)
token_rc=$?
set -e
if [ "$token_rc" -ne 0 ]; then
  unset tunnel_raw token
  exit "$token_rc"
fi
set +e
tunnel_id=$(printf '%s' "$tunnel_raw" | python3 "$script_dir/tunnel_secret.py" extract-tunnel-id)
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

# Approved limiter rollout requires a private origin and measured headroom.
# Do this before building/pushing images or making any deployment mutation.
if [ "$serving" != "yes" ] || [ -z "$token" ]; then
  echo "Private limiter rollout requires an already serving Cloudflare tunnel" >&2
  exit 1
fi
capacity_dir=$(mktemp -d)
trap 'rm -rf "$capacity_dir"' EXIT
aws lightsail get-container-services --service-name "$SERVICE_NAME" \
  --query 'containerServices[0].{power:power,scale:scale,currentDeployment:{state:currentDeployment.state,publicEndpoint:currentDeployment.publicEndpoint,containers:{searxng:currentDeployment.containers.searxng.image,cloudflared:currentDeployment.containers.cloudflared.image}}}' \
  --output json >"$capacity_dir/service.json"
read -r metric_start metric_end < <(python3 -c 'import datetime; n=datetime.datetime.now(datetime.timezone.utc); print((n-datetime.timedelta(hours=1)).isoformat(), n.isoformat())')
aws lightsail get-container-service-metric-data --service-name "$SERVICE_NAME" \
  --metric-name MemoryUtilization --start-time "$metric_start" --end-time "$metric_end" \
  --period 300 --statistics Maximum --output json >"$capacity_dir/memory.json"
python3 "$script_dir/limiter_preflight.py" "$capacity_dir/service.json" "$capacity_dir/memory.json"
rm -rf "$capacity_dir"
trap - EXIT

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

# Keep all sidecar images in the existing repository; no new IAM resources.
valkey_image="${REPOSITORY_URI}:valkey-${image_tag}"
docker build --platform linux/amd64 --pull -t "$valkey_image" "$script_dir/valkey"
if [ "$(docker image inspect "$valkey_image" --format '{{.Architecture}}')" != "amd64" ]; then
  echo "Valkey image must be amd64" >&2
  exit 1
fi
docker push "$valkey_image"

cloudflared_image=""
if [ -n "$token" ]; then
  set +e
  pin=$(python3 "$script_dir/render_deployment.py" cloudflared-pin "$script_dir/cloudflared/Dockerfile")
  pin_rc=$?
  set -e
  if [ "$pin_rc" -ne 0 ]; then
    exit "$pin_rc"
  fi
  cloudflared_version=$(printf '%s\n' "$pin" | sed -n '2p')
  if [ -z "$cloudflared_version" ]; then
    echo "cloudflared Dockerfile did not contain a version" >&2
    exit 1
  fi
  cloudflared_image="${REPOSITORY_URI}:cloudflared-${cloudflared_version}"
  echo "Building ${cloudflared_image} for linux/amd64"
  docker build --platform linux/amd64 --pull \
    -f "$script_dir/cloudflared/Dockerfile" \
    -t "$cloudflared_image" \
    "$script_dir/cloudflared"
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

if [ "$serving" = "yes" ]; then
  clear_public_domains
fi

deployment_json=$(mktemp)
chmod 600 "$deployment_json"
cleanup_deployment() {
  if [ -n "${deployment_json:-}" ] && [ -f "${deployment_json}" ]; then
    shred -u "$deployment_json" 2>/dev/null || rm -f "$deployment_json"
  fi
}
trap cleanup_deployment EXIT
SECRET="$secret" IMAGE="$image" SERVICE_NAME="$SERVICE_NAME" \
  DOMAIN_NAME="$DOMAIN_NAME" CLOUDFLARED_IMAGE="$cloudflared_image" VALKEY_IMAGE="$valkey_image" \
  TUNNEL_TOKEN="$token" SEARXNG_TUNNEL_SERVING="$serving" \
  SEARXNG_PORT=8080 SEARXNG_HEALTH_PATH=/healthz \
  python3 "$script_dir/render_deployment.py" "$deployment_json"
unset secret

echo "Creating Lightsail deployment for ${image}"
# Do not repeat an uncertain deployment submission. Output only its version,
# never the returned deployment's environment values.
expected_deployment_version=$(aws lightsail create-container-service-deployment \
  --region "$AWS_REGION" --cli-input-json "file://${deployment_json}" \
  --query 'containerService.nextDeployment.version' --output text)
case "$expected_deployment_version" in
  ''|None|*[!0-9]*) echo "Deployment submitted but its version is uncertain; inspect before retrying" >&2; exit 1 ;;
esac
cleanup_deployment
trap - EXIT
unset token

echo "Waiting for the deployment to become active"
wait_for_service active

hostname=${SERVICE_URL#https://}
hostname=${hostname#http://}
hostname=${hostname%/}
echo "Container service URL: ${SERVICE_URL}"
if [ "$serving" = "yes" ]; then
  echo "Public endpoint omitted. ${DOMAIN_NAME} must already be a proxied CNAME to the searxng tunnel."
  if [ -n "$tunnel_id" ]; then
    echo "Tunnel CNAME target: ${tunnel_id}.cfargotunnel.com"
  fi
  echo "Follow-up: remove ${DOMAIN_NAME} from personal-web tunnel 748595ab-d33a-4a87-9196-fe6f42999ecb after this hostname answers."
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
  echo "${DOMAIN_NAME} stays on the personal-web tunnel. The public endpoint stays up."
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

# Query only the domain map. The full service document includes SEARXNG_SECRET
# and, once the connector is deployed, TUNNEL_TOKEN.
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
echo "Attached ${DOMAIN_NAME}. Leave the public DNS name on the tunnel CNAME."
echo "This attachment is the rollback path while ${TUNNEL_SERVING_SECRET_NAME} is no."
