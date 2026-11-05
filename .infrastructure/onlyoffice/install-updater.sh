#!/bin/bash
# Render with render_install.py, then run the result as root on the existing host.
# No secret values are transmitted: credentials and configuration stay on disk.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run the rendered installer as root on the existing OnlyOffice host." >&2
  exit 1
fi
for file in /etc/onlyoffice/compose.yml /etc/onlyoffice/env \
  /etc/onlyoffice/reader-access-key-id /etc/onlyoffice/reader-secret-access-key; do
  if [ ! -s "$file" ]; then
    echo "Expected an initialized OnlyOffice host; missing $file" >&2
    exit 1
  fi
done
systemctl cat onlyoffice-apply.service >/dev/null
# Pause scheduling, never terminate an in-progress apply. Restore scheduling
# even if installation fails; old timers must not race a partial installation.
runtime_timer=0
image_timer=0
systemctl is-active --quiet onlyoffice-apply.timer && runtime_timer=1
systemctl is-active --quiet onlyoffice-image-apply.timer && image_timer=1
restore_timers() {
  if [ "$runtime_timer" = 1 ]; then systemctl start onlyoffice-apply.timer; fi
  if [ "$image_timer" = 1 ]; then systemctl start onlyoffice-image-apply.timer; fi
}
trap restore_timers EXIT
systemctl stop onlyoffice-apply.timer onlyoffice-image-apply.timer
for service in onlyoffice-apply.service onlyoffice-image-apply.service; do
  deadline=$((SECONDS + 1800))
  while true; do
    state=$(systemctl show "$service" --property=ActiveState --value)
    case "$state" in
      active|activating|deactivating)
        if [ "$SECONDS" -ge "$deadline" ]; then
          echo "Timed out waiting for $service; no scripts were replaced." >&2
          exit 1
        fi
        sleep 5
        ;;
      inactive|failed) break ;;
      *) echo "Unexpected $service state: $state" >&2; exit 1 ;;
    esac
  done
done
(
  flock -x 9
  install -d -m 755 /usr/local/lib/onlyoffice
  install -d -m 700 /var/lib/onlyoffice-release
  # Stage all scripts and validate before replacing any executable.
  staging=$(mktemp -d /usr/local/lib/onlyoffice/.install.XXXXXX)
  trap 'rm -rf "$staging"' EXIT
  cat >"$staging/image_apply.py" <<'ONLYOFFICE_IMAGE_PY_EOF'
__ONLYOFFICE_IMAGE_APPLY_PYTHON__
ONLYOFFICE_IMAGE_PY_EOF
  cat >"$staging/image-apply" <<'ONLYOFFICE_IMAGE_SH_EOF'
__ONLYOFFICE_IMAGE_APPLY_SCRIPT__
ONLYOFFICE_IMAGE_SH_EOF
  cat >"$staging/runtime-apply" <<'ONLYOFFICE_RUNTIME_SH_EOF'
__ONLYOFFICE_RUNTIME_APPLY_SCRIPT__
ONLYOFFICE_RUNTIME_SH_EOF
  bash -n "$staging/image-apply"
  bash -n "$staging/runtime-apply"
  python3 -m py_compile "$staging/image_apply.py"
  chmod 644 "$staging/image_apply.py"
  chmod 755 "$staging/image-apply" "$staging/runtime-apply"
  mv "$staging/image_apply.py" /usr/local/lib/onlyoffice/image_apply.py
  mv "$staging/runtime-apply" /usr/local/sbin/onlyoffice-apply
  mv "$staging/image-apply" /usr/local/sbin/onlyoffice-image-apply
  install -d -m 755 /etc/systemd/system/onlyoffice-image-apply.service.d
  printf '%s\n' '[Service]' 'TimeoutStartSec=40min' \
    >/etc/systemd/system/onlyoffice-image-apply.service.d/timeout.conf
  systemctl daemon-reload
) 9>/run/lock/onlyoffice-apply.lock
# This remains a single-server update. The command fails if the release fails,
# even when rollback succeeds, and never prints compose/env/credential contents.
systemctl start onlyoffice-image-apply.service
systemctl is-active --quiet docker
curl --fail --silent --show-error --max-time 10 \
  http://127.0.0.1:8080/hosting/discovery >/dev/null
sha256sum /usr/local/lib/onlyoffice/image_apply.py \
  /usr/local/sbin/onlyoffice-image-apply /usr/local/sbin/onlyoffice-apply
echo 'OnlyOffice safe updater installed; image apply and WOPI discovery passed.'
