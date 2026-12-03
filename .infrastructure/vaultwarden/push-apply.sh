#!/bin/bash
# Copy the repo's vaultwarden-apply onto the running vaultwarden host.
# User data does not re-run, so the copy from first boot stays until this
# command. The document is Homeweb-VaultwardenApply. Session Manager is not
# used. Any instance id other than an mi-* hybrid node is refused.
set -euo pipefail
script_dir=$(cd "$(dirname "$0")" && pwd)
exec "${script_dir}/../ssm/push-apply.sh" \
  "vaultwarden" \
  "Homeweb-VaultwardenApply" \
  "Install vaultwarden-apply from the repository"
