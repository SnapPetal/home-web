# Private, disposable limiter

The SearXNG Lightsail service remains Nano/scale 1. The existing SearXNG and
cloudflared containers gain a Valkey sidecar. No personal PostgreSQL, snapshots,
Cloudflare Access policy, IAM grants or service-size changes are included.

Valkey listens only on shared loopback, has no published port, no disk snapshots
or AOF, a 32 MiB data limit with `noeviction`, and a 64-client ceiling. Hitting
that limit causes limiting requests to fail rather than evicting counters to
reset users' quotas. Memory overhead exists beyond maxmemory. Diagnostic command
logging is disabled. Container restart discards counters; this is intentionally
not a durable database or backup. Rate-limit state includes hashed client/network
identifiers and short-lived counters; do not treat hashing as anonymity.

The pinned SearXNG limiter has 20-second/600-second rate windows. Its default
logging remains disabled at debug level. Search terms still reach enabled search
engines, and configured autocomplete can send prefixes to DuckDuckGo. Cloudflare
can associate access with email and request metadata; no claim of zero logging
or no data sharing is made. Guard errors never include query/IP/header contents.

## Request trust and availability

A WSGI guard validates the raw loopback peer, accepts only a single global
`CF-Connecting-IP`, and replaces both forwarded-IP headers before SearXNG's
ProxyFix. Only loopback is trusted. Same-zone Cloudflare Workers and local
containers remain trusted components: Docker alone does not isolate them.

Startup waits briefly for Valkey, then checks the actual limiter installation.
The guard writes one fixed, two-second health marker with no visitor data before serving any request, including `/healthz`, and
returns 503 on an outage. `/healthz` is permitted without a visitor header only
from loopback and reveals no configuration. Public origin deployment is refused.
No pass list or link-token quota bypass is enabled.

## Verification and rollout

Run `python3 -m unittest discover -s .infrastructure/searxng -p '*_test.py' -v`
and `bash .infrastructure/searxng/container_test.sh`. The latter needs Docker;
it checks startup ordering, missing/invalid visitor provenance, outage/recovery,
persistence settings and bounded container memory without real search queries.
The two test containers have a combined 448 MiB cap, leaving 64 MiB of the Nano
budget for cloudflared; this does not replace live measurements.

The deployment preflight requires the existing active tunnel-only deployment,
Nano/scale 1, at least six recent memory samples and peak memory below 70% over
an hour. Failure does not resize anything; investigate before proceeding.
After rollout check the exact submitted version becomes ACTIVE, the tunnel stays
healthy, anonymous browsing redirects to Access, real verified-email searches
work, forged headers cannot reset limits, and the Lightsail origin stays closed.
Do not print deployment environment variables or sensitive request logs.

A deployed ACTIVE status alone is not complete end-to-end verification. The
AWS connector must be authenticated to inspect the live service. Preserve the
previous deployment version as the rollback reference. If rollout fails or the
application cannot be verified, use the existing prior image/deployment through
the normal authorized deployment flow; do not expose a public origin or disable
Access to debug. Redeployment can briefly interrupt searches and resets counters.

