#!/usr/bin/env bash
# Create remotely managed Cloudflare Tunnel n8n and store its token in
# n8n/cloudflare-tunnel (us-east-1). Idempotent. Does not create or change DNS.
# Ingress is n8n.thonbecker.biz -> http://localhost:5678.
#
# Requires CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and AWS credentials
# that can read and put that secret. The Deploy workflow runs this only when
# workflow_dispatch sets create_n8n_tunnel.
set -euo pipefail

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
exec python3 "$script_dir/create_tunnel.py"
