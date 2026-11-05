#!/bin/bash
# Reconcile only the image on the existing host. Python owns the shared lock,
# staging, health deadline, durable recovery journal and failed-pin suppression.
set -euo pipefail
exec python3 /usr/local/lib/onlyoffice/image_apply.py \
  --secret-id __IMAGE_SECRET_ID__ --region __AWS_REGION__
