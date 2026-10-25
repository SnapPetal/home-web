#!/bin/bash
# Weekly security patch for Ubuntu 24.04 LTS.
# The SSM document Homeweb-Ubuntu2404SecurityPatch embeds this file.
# It is not user data and it is not the registration script.
# Security pocket only, through unattended-upgrade. The host's
# 50unattended-upgrades file allows ${distro_id}:${distro_codename}-security
# and leaves -updates and backports off. This script does not change
# sources.list and does not change the Ubuntu release.
# A reboot is scheduled only when /var/run/reboot-required exists, and only
# for one minute after this command exits, so the next host in the window
# can start. Docker's unless-stopped policy and enabled systemd units come
# back on their own. Do not stop containers here.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
export APT_LISTCHANGES_FRONTEND=none
export NEEDRESTART_MODE=l

# shellcheck disable=SC1091
. /etc/os-release
if [ "${VERSION_ID:-}" != "24.04" ] || [ "${VERSION_CODENAME:-}" != "noble" ]; then
  echo "Refusing to patch ${PRETTY_NAME:-unknown}. This job stays on Ubuntu 24.04 LTS (noble)." >&2
  exit 1
fi

if ! command -v unattended-upgrade >/dev/null 2>&1; then
  echo "unattended-upgrade is not installed" >&2
  exit 1
fi

echo "Patching ${PRETTY_NAME} on $(hostname -s). Security pocket only."

# The nightly unattended-upgrades run ends by 04:00. Wait out a late lock
# instead of failing the week. flock releases the lock before apt runs.
if ! flock -w 1200 /var/lib/dpkg/lock-frontend -c true; then
  echo "Timed out waiting for the apt lock" >&2
  exit 1
fi

apt-get update -qq
unattended-upgrade -v

reboot=no
if [ -f /var/run/reboot-required ]; then
  reboot=yes
  echo "Reboot required:"
  if [ -f /var/run/reboot-required.pkgs ]; then
    cat /var/run/reboot-required.pkgs
  fi
  sync
  # unattended-upgrade may already have scheduled the nightly clock time.
  # Cancel that and reboot once, after this command has recorded success.
  shutdown -c >/dev/null 2>&1 || true
  shutdown -r +1 "homeweb weekly security patch"
  echo "Reboot scheduled in 1 minute."
else
  echo "No reboot required."
fi
printf '%s weekly-ssm security reboot=%s\n' "$(date -Is)" "$reboot" >>/var/log/os-maintenance.log
