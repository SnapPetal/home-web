#!/bin/bash
set -euo pipefail

root=/opt/mailcow-dockerized
override="$root/docker-compose.override.yml"
vhost="$root/data/conf/nginx/mcp-mail.conf"
container=mailcowdockerized-mailcow-mcp-1
backup=/var/lib/homeweb-retired-mcp/mailcow

test "$(id -u)" -eq 0
test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.service"}}' "$container")" = mailcow-mcp
test "$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$container")" = mailcowdockerized
cd "$root"
test "$(head -n 1 "$override")" = '# Managed by mailcow-mcp-apply. Do not add other services to this file.'
test "$(docker compose config --services | sort)" = "$( { docker compose -f docker-compose.yml config --services; echo mailcow-mcp; } | sort)"
test "$(docker compose -f docker-compose.yml config --format json | jq -S 'del(.services["mailcow-mcp"])')" = "$(docker compose config --format json | jq -S 'del(.services["mailcow-mcp"])')"
docker compose config --services | grep -Fxq mailcow-mcp
docker compose exec -T nginx-mailcow nginx -t

systemctl disable --now mailcow-mcp-apply.timer
systemctl stop mailcow-mcp-apply.service
install -d -m 700 "$backup"
test ! -e "$backup/docker-compose.override.yml"
test ! -e "$backup/mcp-mail.conf"
mv "$override" "$backup/docker-compose.override.yml"
if [ -f "$vhost" ]; then
  mv "$vhost" "$backup/mcp-mail.conf"
fi
if ! docker compose exec -T nginx-mailcow nginx -t; then
  mv "$backup/docker-compose.override.yml" "$override"
  if [ -f "$backup/mcp-mail.conf" ]; then mv "$backup/mcp-mail.conf" "$vhost"; fi
  echo "Mailcow nginx validation failed; restored configuration." >&2
  exit 1
fi
docker compose exec -T nginx-mailcow nginx -s reload
docker stop "$container"
docker inspect --format '{{.State.Running}}' "$container" | grep -Fxq false
docker rm "$container"
docker compose exec -T nginx-mailcow nginx -t
echo "Mailcow MCP removed; Mailcow configuration remains valid."
