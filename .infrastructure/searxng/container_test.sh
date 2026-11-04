#!/usr/bin/env bash
# Disposable local integration test. No AWS, Cloudflare login or search queries.
set -euo pipefail
cd "$(dirname "$0")"
prefix="limiter-test-${RANDOM}-$$"
app="${prefix}-app"
kv="${prefix}-valkey"
cleanup() { docker rm -f "$app" "$kv" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker build --platform linux/amd64 -t "${prefix}:app" .
docker build --platform linux/amd64 -t "${prefix}:valkey" valkey
# SearXNG starts first; it must not become healthy before the datastore appears.
docker run -d --name "$app" --memory=384m --memory-swap=384m \
  -e SEARXNG_SECRET=integration-test-only-not-a-live-secret "${prefix}:app" >/dev/null
probe() {
  docker exec "$app" /usr/local/searxng/.venv/bin/python -c '
import urllib.request, urllib.error, sys
try:
 r=urllib.request.urlopen("http://127.0.0.1:8080/healthz", timeout=3); print(r.status)
except urllib.error.HTTPError as e: print(e.code)
except Exception: print("unavailable")
'
}
sleep 3
[ "$(probe)" != 200 ] || { echo "Startup failed open without Valkey"; exit 1; }
docker run -d --name "$kv" --network "container:$app" --memory=64m --memory-swap=64m \
  "${prefix}:valkey" >/dev/null
ready=no
for _ in $(seq 1 60); do
  if [ "$(probe)" = 200 ]; then ready=yes; break; fi
  sleep 2
done
[ "$ready" = yes ] || { echo "Guarded image never became healthy"; exit 1; }
# Missing/forged visitor provenance must never reach the app.
# Pipe script through stdin explicitly (-i), with no real query or external engine request.
docker exec -i "$app" /usr/local/searxng/.venv/bin/python - <<'PY'
import urllib.request, urllib.error
for headers in ({}, {'X-Forwarded-For':'8.8.8.8'}, {'CF-Connecting-IP':'127.0.0.1'}, {'CF-Connecting-IP':'8.8.8.8,1.1.1.1'}):
    try:
        r=urllib.request.urlopen(urllib.request.Request('http://127.0.0.1:8080/',headers=headers),timeout=5)
        raise AssertionError('Untrusted request accepted: '+str(r.status))
    except urllib.error.HTTPError as e:
        assert e.code in (400,403), e.code
PY
docker exec -i "$app" /usr/local/searxng/.venv/bin/python - < limiter_integration.py
# Runtime outage must be visible even on upstream's normally unguarded health endpoint.
docker stop "$kv" >/dev/null
[ "$(probe)" = 503 ] || { echo "Runtime Valkey outage did not fail closed"; exit 1; }
docker start "$kv" >/dev/null
ready=no
for _ in $(seq 1 15); do
  if [ "$(probe)" = 200 ]; then ready=yes; break; fi
  sleep 1
done
[ "$ready" = yes ] || { echo "Valkey recovery did not restore guarded health"; exit 1; }
[ "$(docker exec "$kv" valkey-cli --raw EXISTS restart-must-discard)" = 0 ] || { echo "Limiter state survived restart"; exit 1; }
# Runtime configuration contract: persistence off and bounded memory.
docker exec "$kv" valkey-cli --raw INFO persistence | grep -q 'aof_enabled:0'
docker exec "$kv" valkey-cli --raw INFO memory | grep -q 'maxmemory:33554432'
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}' "$app" "$kv"
echo "Startup ordering, guarded provenance, outage/recovery and bounded-container checks passed"

