#!/usr/bin/env bash
# Invoked only by the reviewed manual production workflow execution mode.
set -euo pipefail
set +x
here="$(cd "$(dirname "$0")" && pwd)"
test "${GITHUB_REPOSITORY:-}" = SnapPetal/home-web
test "${GITHUB_REF:-}" = refs/heads/main
test "${GITHUB_EVENT_NAME:-}" = workflow_dispatch
test "${RESTORE_APPROVED:-}" = restore-pinned-cloudflared-2026.10.3
test "${GITHUB_SHA:-}" = "${EXPECTED_SOURCE_SHA:?}"
root="$(git rev-parse --show-toplevel)"
dockerfile="$root/.infrastructure/searxng/cloudflared/Dockerfile"
python3 - "$dockerfile" <<'PY'
from pathlib import Path
import sys
lines=[s.strip() for s in Path(sys.argv[1]).read_text().splitlines() if s.strip() and not s.lstrip().startswith('#')]
assert lines == ['FROM cloudflare/cloudflared:2026.10.3@sha256:faa8e0a1475f137c910be6025f43c8e4092fdd35461b31e19fd1390657a1ff39', 'ENTRYPOINT ["cloudflared", "--no-autoupdate", "tunnel", "run"]'], 'Source differs from reviewed image recipe'
PY
registry=664759038511.dkr.ecr.us-east-1.amazonaws.com
tag="cloudflared-recovery-${GITHUB_RUN_ID:?}-${GITHUB_RUN_ATTEMPT:?}"
[[ "$tag" =~ ^cloudflared-recovery-[0-9]+-[0-9]+$ ]]
uri="$registry/searxng:$tag"
# BatchGetImage distinguishes absence from access/transport failure. Refuse an
# existing tag. Shared production concurrency is required, not atomic CAS.
check_absent() {
  aws ecr batch-get-image --region us-east-1 --repository-name searxng --image-ids "imageTag=$tag" --output json |
    python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("images")==[] and len(d.get("failures",[]))==1 and d["failures"][0].get("failureCode")=="ImageNotFound", "Tag exists or absence unverified"'
}
check_absent
# Confirm the diagnosed legacy tag is still absent before spending/publishing.
aws ecr batch-get-image --region us-east-1 --repository-name searxng --image-ids imageTag=cloudflared-2026.10.3 --output json |
  python3 -c 'import json,sys; d=json.load(sys.stdin); assert d.get("images")==[] and len(d.get("failures",[]))==1 and d["failures"][0].get("failureCode")=="ImageNotFound", "Missing legacy image diagnosis no longer applies"'
docker build --platform linux/amd64 --pull -f "$dockerfile" -t "$uri" "$(dirname "$dockerfile")"
docker image inspect "$uri" | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; assert d["Architecture"]=="amd64" and d["Os"]=="linux" and d["Config"]["Entrypoint"]==["cloudflared","--no-autoupdate","tunnel","run"]'
docker run --rm --entrypoint cloudflared "$uri" --version | grep -Eq '^cloudflared version 2026\.10\.3([[:space:]]|$)'
check_absent
# No credential is printed or stored in a retained config directory.
export DOCKER_CONFIG
DOCKER_CONFIG="$(mktemp -d)"
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin "$registry" >/dev/null 2>&1
# Verify the unchanged application image remains pullable on the target platform.
# Do not start it, inject credentials, or change its URI in the deployment.
app="$registry/searxng@sha256:197afb30d0825fd451233e74319989cab183c2191ed2adebcf3979f6fb2cc14e"
docker pull --platform linux/amd64 "$app"
docker image inspect "$app" | python3 -c 'import json,sys; d=json.load(sys.stdin)[0]; assert d["Architecture"]=="amd64" and d["Os"]=="linux"'
AWS_MAX_ATTEMPTS=1 docker push "$uri"
# A failed/ambiguous push must be reconciled by read-only ECR inspection. Never
# automatically rerun this script or repush under the same tag.
digest="$(aws ecr describe-images --region us-east-1 --repository-name searxng --image-ids "imageTag=$tag" --query 'imageDetails[0].imageDigest' --output text)"
[[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]]
# Verify the pushed immutable reference itself, not only a mutable tag response.
docker pull --platform linux/amd64 "$registry/searxng@$digest"
python3 "$here/image_contract.py" "$dockerfile" "$registry/searxng@$digest"
export RESTORED_CONNECTOR_IMAGE="$registry/searxng@$digest"
python3 "$here/write_evidence.py"
printf 'Restored connector image: %s/searxng@%s\n' "$registry" "$digest"
if test -n "${GITHUB_OUTPUT:-}"; then printf 'image=%s/searxng@%s\n' "$registry" "$digest" >> "$GITHUB_OUTPUT"; fi
