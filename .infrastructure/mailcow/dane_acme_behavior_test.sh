#!/usr/bin/env bash
# Runs the production ACME image without network access or host mounts.
set -euo pipefail

image=ghcr.io/mailcow/acme@sha256:ebbd0e6a7d5313189f847d0d6219507a693f6d77d257c1671ebab9656680a5ba
docker run --rm --network none -i --entrypoint /bin/bash "$image" <<'CONTAINER'
set -euo pipefail
export PATH="/tmp/stubs:$PATH" REDIS_CMDLINE=true MAILCOW_HOSTNAME=mail.example.test
export DOMAINS=mail.example.test ACME_DNS_CHALLENGE=n LE_STAGING=n DIRECTORY_URL=
base=/var/lib/acme
domain="$base/mail.example.test"
mkdir -p "$base/acme" "$domain" /var/www/acme /tmp/stubs

cat > /tmp/stubs/dig <<'STUB'
#!/bin/sh
exit 0
STUB
cat > /tmp/stubs/acme-tiny <<'STUB'
#!/bin/sh
exec openssl x509 -req -in /var/lib/acme/mail.example.test/acme.csr \
  -signkey /var/lib/acme/mail.example.test/key.pem -days 90
STUB
chmod +x /tmp/stubs/dig /tmp/stubs/acme-tiny

openssl genrsa -out "$domain/key.pem" 2048 2>/dev/null
openssl genrsa -out "$base/acme/key.pem" 2048 2>/dev/null
openssl req -x509 -new -key "$domain/key.pem" -subj /CN=mail.example.test \
  -days 90 -out "$domain/cert.pem" 2>/dev/null
printf '%s' "$DOMAINS" > "$domain/domains"

key_hash() {
  openssl pkey -in "$1" -pubout -outform DER | openssl dgst -sha256
}
cert_hash() {
  openssl x509 -in "$1" -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256
}
current=$(key_hash "$domain/key.pem")
shared=$(key_hash "$base/acme/key.pem")
[ "$current" != "$shared" ]

touch "$base/force_renew"
set +e
/srv/obtain-certificate.sh rsa >/dev/null 2>&1
rc=$?
set -e
[ "$rc" -eq 1 ]
[ "$(key_hash "$domain/key.pem")" = "$current" ]
[ "$(cert_hash "$domain/cert.pem")" = "$current" ]
echo "Normal renewal reused the existing per-domain key."

rm "$domain/key.pem"
set +e
/srv/obtain-certificate.sh rsa >/dev/null 2>&1
rc=$?
set -e
[ "$rc" -eq 1 ]
[ "$(key_hash "$domain/key.pem")" = "$shared" ]
[ "$(cert_hash "$domain/cert.pem")" = "$shared" ]
echo "Missing per-domain key caused renewal with the shared key."
CONTAINER

ssl_test_dir=$(mktemp -d)
trap 'rmdir "$ssl_test_dir"' EXIT
docker run --rm --network none -i \
  --mount "type=bind,src=$ssl_test_dir,dst=/var/lib/acme,readonly" \
  --entrypoint /bin/bash "$image" <<'CONTAINER'
set -euo pipefail
mkdir -p /tmp/stubs /var/lib/acme
cat > /tmp/stubs/redis-cli <<'STUB'
#!/bin/sh
echo PONG
STUB
chmod +x /tmp/stubs/redis-cli
export PATH="/tmp/stubs:$PATH" REDISPASS=unused SKIP_LETS_ENCRYPT=y
export REDIS_SLAVEOF_IP= MAILCOW_HOSTNAME=mail.example.test
set +e
timeout 3 /srv/acme.sh >/tmp/acme-skip.log 2>&1
rc=$?
set -e
# The image's timeout returns 143 when it terminates the sleeping process.
[ "$rc" -eq 124 ] || [ "$rc" -eq 143 ]
grep -q "SKIP_LETS_ENCRYPT=y, skipping Let's Encrypt" /tmp/acme-skip.log
[ ! -e /var/lib/acme/cert.pem ]
[ ! -e /var/lib/acme/key.pem ]
[ ! -e /var/lib/acme/acme/key.pem ]
echo "Disabled internal ACME starts with a read-only SSL mount and creates no fallback files."
CONTAINER
