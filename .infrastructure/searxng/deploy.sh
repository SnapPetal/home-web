#!/usr/bin/env bash
# Do not roll this guarded image out through the broad multi-service workflow.
# The dedicated manual workflow performs scope, capacity and secure-runtime checks.
set -euo pipefail
echo 'SearXNG limiter deployment requires the reviewed SearXNG-only manual workflow.' >&2
exit 1
