#!/bin/bash
# Copy the repo's personal-web-apply onto the running personal-web host.
# User data does not re-run, so the copy from first boot stays until this
# command. The document is Homeweb-PersonalWebApply. Session Manager is not
# used. Any instance id other than an mi-* hybrid node is refused.
set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
exec "${script_dir}/../ssm/push-apply.sh" \
  "personal-web" \
  "Homeweb-PersonalWebApply" \
  "Install personal-web-apply from the repository"
