#!/bin/bash
# One-time transition while no production TLSA record exists.
set -Eeuo pipefail
umask 077

root=/opt/mailcow-dockerized
backup=/var/lib/mailcow-dane/pre-external-acme
override="$root/compose.override.yaml"
ssl="$root/data/assets/ssl"
mode_marker=/var/lib/mailcow-dane/external-acme-enabled
changed=0
timers_stopped=0

rollback() {
  local result=$?
  trap - EXIT INT TERM
  if [ "$result" -ne 0 ]; then
    echo "External ACME cutover failed; attempting rollback" >&2
    if [ "$changed" -eq 1 ]; then
      if ! (
        systemctl disable --now mailcow-dane-renew.timer || exit 1
        install -m 600 "$backup/mailcow.conf" "$root/.mailcow.conf.rollback" || exit 1
        mv -f "$root/.mailcow.conf.rollback" "$root/mailcow.conf" || exit 1
        rm -f -- "$override" || exit 1
        install -m 644 "$backup/cert.pem" "$ssl/.cert.pem.rollback" || exit 1
        mv -f "$ssl/.cert.pem.rollback" "$ssl/cert.pem" || exit 1
        install -m 644 "$backup/sni-cert.pem" "$ssl/mail.thonbecker.biz/.cert.pem.rollback" || exit 1
        mv -f "$ssl/mail.thonbecker.biz/.cert.pem.rollback" "$ssl/mail.thonbecker.biz/cert.pem" || exit 1
        cd "$root" || exit 1
        docker compose up -d --no-deps --force-recreate acme-mailcow || exit 1
        PYTHONPATH=/usr/local/lib/mailcow-dane python3 -c \
          'from pathlib import Path; from dane_renew_driver import reload_and_verify; reload_and_verify(Path("/opt/mailcow-dockerized"), Path("/opt/mailcow-dockerized/data/assets/ssl/cert.pem"))'
        rm -f -- "$mode_marker" || exit 1
        sync -f /var/lib/mailcow-dane || exit 1
      ); then
        echo "Rollback failed; Mailcow needs immediate manual recovery" >&2
      fi
    fi
  fi
  if [ "$timers_stopped" -eq 1 ]; then
    systemctl start mailcow-apply.timer mailcow-hardening.timer || {
      echo "Failed to restart Mailcow maintenance timers" >&2
      result=1
    }
  fi
  exit "$result"
}
trap rollback EXIT
trap 'exit 1' INT TERM

test "$(id -u)" -eq 0
test -f "$backup/mailcow.conf"
test -f "$backup/cert.pem"
test -f "$backup/key.pem"
test -f "$backup/sni-cert.pem"
test -f "$backup/sni-key.pem"
test ! -e "$mode_marker"
cmp -s "$backup/mailcow.conf" "$root/mailcow.conf"
cmp -s "$backup/cert.pem" "$ssl/cert.pem"
cmp -s "$backup/key.pem" "$ssl/key.pem"
cmp -s "$backup/sni-cert.pem" "$ssl/mail.thonbecker.biz/cert.pem"
cmp -s "$backup/sni-key.pem" "$ssl/mail.thonbecker.biz/key.pem"
for file in compose.override.yaml compose.override.yml docker-compose.override.yml docker-compose.override.yaml; do
  if [ -e "$root/$file" ] || [ -L "$root/$file" ]; then
    echo "Existing Compose override: $file" >&2
    exit 1
  fi
done
grep -qx 'SKIP_LETS_ENCRYPT=n' "$root/mailcow.conf"
test "$(grep -c '^SKIP_LETS_ENCRYPT=' "$root/mailcow.conf")" -eq 1
test "$(systemctl is-enabled mailcow-apply.timer)" = enabled
test "$(systemctl is-enabled mailcow-hardening.timer)" = enabled
test "$(systemctl is-enabled mailcow-dane-renew.timer)" = disabled
PYTHONPATH=/usr/local/lib/mailcow-dane python3 -c \
  'from dane_verify import validated_answer; assert not validated_answer("_25._tcp.mail.thonbecker.biz", "TLSA", "1.1.1.1", allow_absent=True)'

timers_stopped=1
systemctl stop mailcow-apply.timer mailcow-hardening.timer
if systemctl is-active --quiet mailcow-apply.service || systemctl is-active --quiet mailcow-hardening.service; then
  echo "Mailcow maintenance is running; retry after it finishes" >&2
  exit 1
fi

changed=1
install -m 600 /dev/null "$mode_marker"
sync -f "$mode_marker"
sync -f /var/lib/mailcow-dane
cat > "$override" <<'EOF'
services:
  acme-mailcow:
    volumes:
      - type: bind
        source: ./data/assets/ssl
        target: /var/lib/acme
        read_only: true
EOF
sed -i 's/^SKIP_LETS_ENCRYPT=n$/SKIP_LETS_ENCRYPT=y/' "$root/mailcow.conf"
(cd "$root" && docker compose up -d --no-deps --force-recreate acme-mailcow)
PYTHONPATH=/usr/local/lib/mailcow-dane python3 /usr/local/lib/mailcow-dane/dane_renew_driver.py \
  --token-file /etc/mailcow/dane-cloudflare.json --force
systemctl enable --now mailcow-dane-renew.timer
test "$(systemctl is-active mailcow-dane-renew.timer)" = active
echo "External same-key renewal installed and enabled; TLSA was not published"
