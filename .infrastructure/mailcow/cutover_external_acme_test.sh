#!/bin/bash
set -euo pipefail

image=ghcr.io/mailcow/acme@sha256:ebbd0e6a7d5313189f847d0d6219507a693f6d77d257c1671ebab9656680a5ba
script=$(realpath "$(dirname "$0")/cutover-external-acme.sh")
for scenario in success issue-failure compose-failure existing-override; do
  docker run --rm --network none -i \
    --mount "type=bind,src=$script,dst=/cutover.sh,readonly" \
    --env "SCENARIO=$scenario" --entrypoint /bin/bash "$image" <<'CONTAINER'
set -euo pipefail
root=/opt/mailcow-dockerized
backup=/var/lib/mailcow-dane/pre-external-acme
ssl=$root/data/assets/ssl
mkdir -p "$ssl" "$backup" /tmp/stubs
mkdir -p "$ssl/mail.thonbecker.biz"
printf 'SKIP_LETS_ENCRYPT=n\n' > "$root/mailcow.conf"
echo old-certificate > "$ssl/cert.pem"
echo old-key > "$ssl/key.pem"
echo old-sni-certificate > "$ssl/mail.thonbecker.biz/cert.pem"
echo old-key > "$ssl/mail.thonbecker.biz/key.pem"
cp "$root/mailcow.conf" "$backup/mailcow.conf"
cp "$ssl/cert.pem" "$backup/cert.pem"
cp "$ssl/key.pem" "$backup/key.pem"
cp "$ssl/mail.thonbecker.biz/cert.pem" "$backup/sni-cert.pem"
cp "$ssl/mail.thonbecker.biz/key.pem" "$backup/sni-key.pem"
cat > /tmp/stubs/systemctl <<'STUB'
#!/bin/bash
echo "$*" >> /tmp/systemctl.log
case "$1" in
  is-enabled) case "$2" in mailcow-dane-renew.timer) echo disabled;; *) echo enabled;; esac ;;
  is-active) if [ "$2" = "--quiet" ]; then exit 3; else echo active; fi ;;
esac
STUB
cat > /tmp/stubs/docker <<'STUB'
#!/bin/bash
echo "$*" >> /tmp/docker.log
if [ "$SCENARIO" = compose-failure ] && [ ! -e /tmp/compose-failed ]; then
  touch /tmp/compose-failed
  exit 1
fi
STUB
cat > /tmp/stubs/python3 <<'STUB'
#!/bin/bash
if [[ " $* " == *" --force "* ]]; then
  echo new-certificate > /opt/mailcow-dockerized/data/assets/ssl/cert.pem
  echo new-sni-certificate > /opt/mailcow-dockerized/data/assets/ssl/mail.thonbecker.biz/cert.pem
  if [ "$SCENARIO" = issue-failure ]; then exit 1; fi
fi
STUB
chmod +x /tmp/stubs/*
export PATH="/tmp/stubs:$PATH"
if [ "$SCENARIO" = existing-override ]; then echo original > "$root/compose.override.yaml"; fi
set +e
bash /cutover.sh
rc=$?
set -e
if [ "$SCENARIO" = success ]; then
  [ "$rc" -eq 0 ]
  grep -qx 'SKIP_LETS_ENCRYPT=y' "$root/mailcow.conf"
  grep -qx new-certificate "$ssl/cert.pem"
  grep -q 'read_only: true' "$root/compose.override.yaml"
  grep -q '^enable --now mailcow-dane-renew.timer$' /tmp/systemctl.log
  [ -f /var/lib/mailcow-dane/external-acme-enabled ]
else
  [ "$rc" -ne 0 ]
  [ ! -e /var/lib/mailcow-dane/external-acme-enabled ]
  grep -qx 'SKIP_LETS_ENCRYPT=n' "$root/mailcow.conf"
  grep -qx old-certificate "$ssl/cert.pem"
  grep -qx old-sni-certificate "$ssl/mail.thonbecker.biz/cert.pem"
  if [ "$SCENARIO" = existing-override ]; then
    grep -qx original "$root/compose.override.yaml"
  else
    [ ! -e "$root/compose.override.yaml" ]
    grep -q '^disable --now mailcow-dane-renew.timer$' /tmp/systemctl.log
    grep -q '^start mailcow-apply.timer mailcow-hardening.timer$' /tmp/systemctl.log
  fi
fi
echo "$SCENARIO verified"
CONTAINER
done
