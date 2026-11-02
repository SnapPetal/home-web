#!/usr/bin/env bash
# Build the Mailcow MCP image, push it to the private ECR repository created
# by mailcow-stack, and store the image digest in mailcow/mcp-image.
#
# The host timer pulls that digest. This script does not SSH, and it does not
# read an OAuth token or the IMAP app password.
set -euo pipefail

# Publishing automatically changes the running host through its apply timer.
# The old installer does not supply Access settings, so do not publish the
# new authentication mode until the operator completes the documented cutover.
if [ "${MAILCOW_MCP_OAUTH_READY:-}" != "yes" ]; then
  echo "Skipping Mailcow MCP publish: configure Access and the updated host installer, then set MAILCOW_MCP_OAUTH_READY=yes."
  exit 0
fi

STACK_NAME="${MAILCOW_STACK_NAME:-mailcow-stack}"
AWS_REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-us-east-1}}"
export AWS_REGION AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-$AWS_REGION}"

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd "$script_dir/../.." && pwd)
context="$repo_root/mailcow-mcp"

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required to build the Mailcow MCP image" >&2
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
    echo "mailcow-stack output ${key} is missing. Deploy the stack first." >&2
    exit 1
  fi
  printf '%s' "$value"
}

REPOSITORY_URI=$(require_output McpRepositoryUri)
IMAGE_SECRET=$(require_output McpImageSecretName)
registry="${REPOSITORY_URI%%/*}"

if [ -n "${GITHUB_SHA:-}" ]; then
  image_tag="${GITHUB_SHA:0:12}"
else
  image_tag="local-$(date -u +%Y%m%d%H%M%S)"
fi
image="${REPOSITORY_URI}:${image_tag}"

echo "Building ${image} for linux/amd64"
docker build --platform linux/amd64 --pull -t "$image" "$context"
architecture=$(docker image inspect "$image" --format '{{.Architecture}}')
if [ "$architecture" != "amd64" ]; then
  echo "Refusing to push a ${architecture} image. The mailcow host is x86_64." >&2
  exit 1
fi

login_to_ecr() {
  aws ecr get-login-password --region "$AWS_REGION" |
    docker login --username AWS --password-stdin "$registry"
}
retry login_to_ecr
docker push "$image"

digest=$(aws ecr describe-images \
  --region "$AWS_REGION" \
  --repository-name "${REPOSITORY_URI##*/}" \
  --image-ids "imageTag=${image_tag}" \
  --query "imageDetails[0].imageDigest" \
  --output text)
if [ -z "$digest" ] || [ "$digest" = "None" ]; then
  echo "ECR did not return a digest for ${image}" >&2
  exit 1
fi
image_ref="${REPOSITORY_URI}@${digest}"

payload=$(mktemp)
chmod 600 "$payload"
python3 - "$payload" "$image_ref" <<'PY'
import json
import sys

path, image = sys.argv[1:]
if not image or any(ch.isspace() for ch in image):
    raise SystemExit("image reference is empty")
with open(path, "w", encoding="utf-8") as handle:
    json.dump({"image": image}, handle)
PY

echo "Recording ${image_ref} in ${IMAGE_SECRET}"
aws secretsmanager put-secret-value \
  --region "$AWS_REGION" \
  --secret-id "$IMAGE_SECRET" \
  --secret-string "file://${payload}" >/dev/null
rm -f "$payload"
echo "Mailcow MCP image published. The host timer pulls it. No SSH was used."
