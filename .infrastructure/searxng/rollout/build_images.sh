#!/usr/bin/env bash
set -euo pipefail
[ "${GITHUB_EVENT_NAME:-}" = workflow_dispatch ] && [ "${GITHUB_REF:-}" = refs/heads/main ] && \
  [ "${GITHUB_SHA:-}" = "${EXPECTED_SOURCE_SHA:-}" ] && \
  [ "${ROLLOUT_CONFIRMATION:-}" = deploy-private-searxng-limiter ] || exit 1
# A retry can rebuild a different digest from the same source SHA. Keep each
# attempt's tag so active/rollback digests cannot become untagged on a rerun.
[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]] && \
  [[ "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]] || exit 1
root=$(cd "$(dirname "$0")/.." && pwd)
repository=664759038511.dkr.ecr.us-east-1.amazonaws.com/searxng
registry=${repository%/*}
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin "$registry"
for kind in searxng valkey; do
  context=$root
  [ "$kind" != valkey ] || context="$root/valkey"
  tag="${repository}:limiter-${kind}-${GITHUB_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
  docker build --platform linux/amd64 --provenance=false --sbom=false --load --pull -t "$tag" "$context"
  [ "$(docker image inspect "$tag" --format '{{.Architecture}}')" = amd64 ] || exit 1
  [ "$(docker image inspect "$tag" --format '{{.Os}}')" = linux ] || exit 1
done
# Reserve worst-case two distinct single-platform digests before any registry write.
python3 "$root/rollout/admission.py" 2 \
  "limiter-searxng-${GITHUB_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}" \
  "limiter-valkey-${GITHUB_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
remaining=2
for kind in searxng valkey; do
  tag="${repository}:limiter-${kind}-${GITHUB_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
  python3 "$root/rollout/admission.py" "$remaining" "${tag##*:}"
  docker push "$tag"
  remaining=$((remaining-1))
  python3 "$root/rollout/admission.py" "$remaining"
  digest=$(docker image inspect "$tag" --format '{{json .RepoDigests}}' |
    python3 -c 'import json,sys; r=sys.argv[1]; ds=[v for v in json.load(sys.stdin) if v.startswith(r+"@sha256:")]; assert len(ds)==1; print(ds[0])' "$repository")
  KIND="$kind" DIGEST="$digest" python3 - <<'PY'
import os, re
r='664759038511.dkr.ecr.us-east-1.amazonaws.com/searxng'
v=os.environ['DIGEST']
assert re.fullmatch(re.escape(r)+r'@sha256:[0-9a-f]{64}', v)
key='SEARXNG_IMAGE' if os.environ['KIND']=='searxng' else 'VALKEY_IMAGE'
with open(os.environ['GITHUB_ENV'],'a') as out:
    out.write(key+'='+v+'\n')
PY
done
