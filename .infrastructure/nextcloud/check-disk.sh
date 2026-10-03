#!/bin/bash
# Report the Nextcloud payload on the Lightsail instance and fail if it will
# not fit. Defaults to the directories under /nc.
#
# The system disk is 80 GB. About 16 GB stays reserved for Ubuntu, the
# official images, and ClamAV definitions, so the payload budget is 64 GiB.
# Pass --data-disk-gib when a Lightsail block disk holds /nc instead.
set -euo pipefail

NC_ROOT=/nc
SYSTEM_DISK_GIB=80
RESERVE_GIB=16
DATA_DISK_GIB=""

while [ $# -gt 0 ]; do
  case "$1" in
    --nc-root)
      NC_ROOT=$2
      shift 2
      ;;
    --data-disk-gib)
      DATA_DISK_GIB=$2
      shift 2
      ;;
    *)
      echo "Unknown argument: $1" >&2
      echo "Usage: $0 [--nc-root DIR] [--data-disk-gib N]" >&2
      exit 2
      ;;
  esac
done

paths=(
  "$NC_ROOT/data"
  "$NC_ROOT/cloud-storage"
  "$NC_ROOT/config"
  "$NC_ROOT/custom_apps"
  "$NC_ROOT/themes"
)

echo "Nextcloud payload"
missing=0
for path in "${paths[@]}"; do
  if [ ! -e "$path" ]; then
    echo "  MISSING  $path"
    missing=1
  else
    bytes=$(du -sb "$path" | awk '{print $1}')
    printf '  %8.2f GiB  %s\n' "$(awk -v b="$bytes" 'BEGIN { printf "%.2f", b/1024/1024/1024 }')" "$path"
  fi
done

if [ "$missing" -ne 0 ]; then
  echo "FAIL: a required path is missing, so the size is not known." >&2
  exit 1
fi

total=$(du -sbc "${paths[@]}" | tail -n 1 | awk '{print $1}')
total_gib=$(awk -v b="$total" 'BEGIN { printf "%.2f", b/1024/1024/1024 }')
echo "  ${total_gib} GiB  total"

if [ -f "$NC_ROOT/html/version.php" ]; then
  version=$(sed -n "s/.*OC_VersionString = '\\([^']*\\)'.*/\\1/p" "$NC_ROOT/html/version.php" | head -n 1)
  echo "Installed version: ${version:-unknown}"
  case "$version" in
    35.*) ;;
    *)
      echo "FAIL: the instance runs nextcloud:35.0.1-apache. ${version:-unknown} is not 35.x." >&2
      exit 1
      ;;
  esac
else
  echo "WARNING: $NC_ROOT/html/version.php is missing, so the installed major version was not checked."
fi

if [ -n "$DATA_DISK_GIB" ]; then
  limit_gib=$((DATA_DISK_GIB - 10))
  if [ "$limit_gib" -lt 1 ]; then
    echo "FAIL: --data-disk-gib must leave 10 GiB free." >&2
    exit 1
  fi
  target="a ${DATA_DISK_GIB} GiB Lightsail block disk (10 GiB left free)"
else
  limit_gib=$((SYSTEM_DISK_GIB - RESERVE_GIB))
  target="the ${SYSTEM_DISK_GIB} GiB system disk (${RESERVE_GIB} GiB reserved for the OS and images)"
fi

over=$(awk -v t="$total" -v limit="$limit_gib" 'BEGIN { print (t > limit * 1024 * 1024 * 1024) ? 1 : 0 }')
echo "Budget: ${limit_gib} GiB on ${target}."
if [ "$over" -ne 1 ]; then
  echo "PASS: ${total_gib} GiB fits."
  exit 0
fi

cat >&2 <<EOF
FAIL: ${total_gib} GiB does not fit in ${limit_gib} GiB.

Attach a Lightsail block disk in us-east-1a before the instance's first boot,
then rerun with --data-disk-gib. The launch script formats an empty /dev/xvdf
and mounts it at /nc only on first boot. Attaching the disk later does not
rerun that script; format and mount it from the Lightsail browser SSH client.

  aws lightsail create-disk \\
    --region us-east-1 --availability-zone us-east-1a \\
    --disk-name nextcloud-data --size-in-gb DISK_GB
  aws lightsail attach-disk \\
    --region us-east-1 --disk-name nextcloud-data \\
    --instance-name nextcloud --disk-path /dev/xvdf

Block disk storage is \$0.10/GB-month. A disk snapshot is extra.
EOF
exit 1
