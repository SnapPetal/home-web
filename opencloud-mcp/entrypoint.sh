#!/bin/sh
set -eu
if [ -s /run/secrets/aws-access-key-id ]; then
  AWS_ACCESS_KEY_ID=$(cat /run/secrets/aws-access-key-id)
  export AWS_ACCESS_KEY_ID
fi
if [ -s /run/secrets/aws-secret-access-key ]; then
  AWS_SECRET_ACCESS_KEY=$(cat /run/secrets/aws-secret-access-key)
  export AWS_SECRET_ACCESS_KEY
fi
exec node dist/index.js
