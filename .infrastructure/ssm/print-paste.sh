#!/bin/bash
# Print the one Lightsail browser-SSH paste for an existing host.
# Copy the output and paste it into that instance's browser SSH session.
set -euo pipefail
name=${1:?instance name}
case "$name" in
  personal-web|opencloud|onlyoffice|vaultwarden|mailcow|homeassistant) ;;
  *)
    echo "unsupported instance: ${name}" >&2
    exit 1
    ;;
esac
dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
printf "sudo bash -s -- %s <<'EOF'\n" "$name"
cat "${dir}/register-ssm-hybrid.sh"
printf "EOF\n"
