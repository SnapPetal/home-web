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
  --subject "Mailcow DANE renewal verification succeeded" \
  --message "Mailcow completed a forced same-key certificate renewal and checked the served certificates and DNSSEC TLSA records." \
  --query MessageId --output text
