#!/bin/bash
set -euo pipefail

container=opencloud-mcp-opencloud-mcp-1
site=/etc/nginx/sites-enabled/opencloud-mcp
backup=/var/lib/homeweb-retired-mcp/opencloud

test "$(id -u)" -eq 0
test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$container")" = opencloud-mcp
test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$container")" = opencloud-mcp
test "$(readlink "$site")" = /etc/nginx/sites-available/opencloud-mcp
nginx -t

systemctl disable --now opencloud-mcp-apply.timer
systemctl stop opencloud-mcp-apply.service
install -d -m 700 "$backup"
test ! -e "$backup/opencloud-mcp"
mv "$site" "$backup/opencloud-mcp"
if ! nginx -t; then
  mv "$backup/opencloud-mcp" "$site"
  echo "OpenCloud nginx validation failed; restored configuration." >&2
  exit 1
fi
systemctl reload nginx
docker stop "$container"
docker inspect --format '{{.State.Running}}' "$container" | grep -Fxq false
docker rm "$container"
nginx -t
echo "OpenCloud MCP removed; OpenCloud configuration remains valid."
