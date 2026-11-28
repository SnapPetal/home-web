#!/bin/bash
set -euo pipefail

key_id_file=/etc/mailcow/reader-access-key-id
secret_file=/etc/mailcow/reader-secret-access-key
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "Mailcow alert credentials are missing" >&2
  exit 1
fi

export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION=us-east-1
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
/usr/local/bin/aws sns publish \
  --topic-arn arn:aws:sns:us-east-1:664759038511:personal-server-alerts \
  --subject "Mailcow certificate renewal or verification failed" \
  --message "Mailcow certificate renewal or the one-time verification failed. Inspect journalctl -u mailcow-dane-renew.service and -u mailcow-dane-verify-renewal.service on the Mailcow host. The verification may have renewed successfully but failed to send its success notification. Do not change certificate keys or delete TLSA records without checking DNS caches." \
  --query MessageId --output text
