#!/bin/bash
# Read-only host diagnostics run via SSM document Homeweb-CollectDiagnostics
# when a Lightsail instance remains down after an automatic reboot.
#
# Never restarts services, never modifies files, and never reads secret or
# application data directories or environment files.
set -euo pipefail

echo "=== HOST ==="
hostname
date -u +"%Y-%m-%dT%H:%M:%SZ"
uptime

echo "=== DISK ==="
df -h /

echo "=== MEMORY ==="
free -m

echo "=== FAILED SYSTEMD UNITS ==="
systemctl --failed --no-pager --no-legend || true

if systemctl list-unit-files personal-web.service 2>/dev/null | grep -q personal-web.service; then
  echo "=== PERSONAL-WEB SERVICE ==="
  systemctl status personal-web.service --no-pager -n 20 || true
  echo "=== PERSONAL-WEB JOURNAL (LAST 40) ==="
  journalctl -u personal-web.service -n 40 --no-pager || true
  echo "=== PERSONAL-WEB CLOUDFLARED ==="
  systemctl status personal-web-cloudflared.service --no-pager -n 15 || true
fi

if command -v docker >/dev/null 2>&1; then
  echo "=== DOCKER PS ==="
  docker ps -a --format '{{.Names}}\t{{.Status}}' | head -n 30 || true

  for container in vaultwarden homeassistant; do
    if docker inspect "$container" >/dev/null 2>&1; then
      echo "=== DOCKER LOGS: ${container} (LAST 40) ==="
      docker logs --tail 40 "$container" 2>&1 || true
    fi
  done

  if systemctl list-unit-files homeassistant-cloudflared.service 2>/dev/null | grep -q homeassistant-cloudflared.service; then
    echo "=== HOMEASSISTANT CLOUDFLARED ==="
    systemctl status homeassistant-cloudflared.service --no-pager -n 15 || true
  fi

  if [ -d /opt/mailcow-dockerized ]; then
    echo "=== MAILCOW NON-HEALTHY CONTAINERS ==="
    while IFS= read -r cname; do
      [ -n "$cname" ] || continue
      echo "--- docker logs --tail 25 ${cname} ---"
      docker logs --tail 25 "$cname" 2>&1 || true
    done < <(docker ps -a --format '{{.Names}}\t{{.Status}}' | grep -E 'Exited|Restarting|unhealthy' | awk '{print $1}' | head -n 5)
  fi
fi
