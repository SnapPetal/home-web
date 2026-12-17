#!/usr/bin/env bash
# Create remotely managed Cloudflare Tunnel ente and store its token in
# ente/cloudflare-tunnel (us-east-1). Idempotent. Does not create or
# change DNS. Ingress is photos-api.thonbecker.biz -> http://localhost:8080.
#
# Requires CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and AWS credentials
# that can read and put that secret. The Deploy workflow runs this only
# when workflow_dispatch sets create_ente_tunnel.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
exec python3 "$script_dir/create_tunnel.py"
