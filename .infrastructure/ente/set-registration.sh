#!/usr/bin/env bash
# Quickly inspect or toggle Ente museum user registration on the live Lightsail
# container service without rebuilding the Docker image or re-syncing the web app.
#
# Usage:
#   .infrastructure/ente/set-registration.sh status
#   AWS_PROFILE=homeweb-agent .infrastructure/ente/set-registration.sh on
#   AWS_PROFILE=homeweb-agent .infrastructure/ente/set-registration.sh off
#
# Routine pushes to `main` run `.infrastructure/ente/deploy.sh`, which defaults
# to `disable-registration: true`, automatically closing registration on the
# next regular deploy if it was left open.
set -euo pipefail

SERVICE_NAME="${ENTE_SERVICE_NAME:-ente}"
AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
export AWS_REGION AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-$AWS_REGION}"

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

usage() {
  cat >&2 <<'EOF'
Usage:
  .infrastructure/ente/set-registration.sh status
  AWS_PROFILE=homeweb-agent .infrastructure/ente/set-registration.sh on
  AWS_PROFILE=homeweb-agent .infrastructure/ente/set-registration.sh off
EOF
}

if [ "$#" -ne 1 ]; then
  usage
  exit 2
fi

action="$1"
case "$action" in
  status|on|off) ;;
  -h|--help)
    usage
    exit 0
    ;;
  *)
    echo "Invalid action: ${action}" >&2
    usage
    exit 2
    ;;
esac

if ! command -v aws >/dev/null 2>&1; then
  echo "aws CLI is required" >&2
  exit 1
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required" >&2
  exit 1
fi

wait_for_active() {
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
    echo "Container service state: ${state}; deployment: ${deployment} (check ${attempt}/40)"
    case "$state" in
      FAILED|DISABLED)
        echo "Container service entered state ${state}" >&2
        return 1
        ;;
    esac
    if [ "$state" = "RUNNING" ] && [ "$deployment" = "ACTIVE" ]; then
      return 0
    fi
    if [ "$deployment" = "FAILED" ]; then
      echo "Lightsail deployment failed" >&2
      return 1
    fi
    sleep 15
  done
  echo "Timed out waiting for ${SERVICE_NAME} to become ACTIVE" >&2
  return 1
}

service_json=$(mktemp)
deployment_json=$(mktemp)
cleanup() {
  rm -f "$service_json" "$deployment_json"
}
trap cleanup EXIT
chmod 600 "$service_json" "$deployment_json"

aws lightsail get-container-services \
  --service-name "$SERVICE_NAME" \
  --region "$AWS_REGION" \
  --output json >"$service_json"

if [ "$action" = "status" ]; then
  python3 "${script_dir}/registration.py" status "$service_json" "$SERVICE_NAME"
  exit 0
fi

change_status=$(python3 "${script_dir}/registration.py" render \
  "$service_json" "$SERVICE_NAME" "$action" "$deployment_json")

if [ "$change_status" = "unchanged" ]; then
  echo "Ente registration is already ${action}; no deployment needed."
  python3 "${script_dir}/registration.py" status "$service_json" "$SERVICE_NAME"
  exit 0
fi

echo "Updating Lightsail container service ${SERVICE_NAME}: registration -> ${action}"
aws lightsail create-container-service-deployment \
  --region "$AWS_REGION" \
  --cli-input-json "file://${deployment_json}" >/dev/null
rm -f "$deployment_json"

echo "Waiting for the updated deployment to become ACTIVE"
wait_for_active

aws lightsail get-container-services \
  --service-name "$SERVICE_NAME" \
  --region "$AWS_REGION" \
  --output json >"$service_json"
python3 "${script_dir}/registration.py" status "$service_json" "$SERVICE_NAME"
