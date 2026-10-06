#!/bin/bash
# One-time OS security updates for the running nextcloud Lightsail instance.
# User data does not re-run. A new instance configures this at first boot.
# Lightsail browser SSH logs in as ubuntu. Paste this file, then:
#   sudo bash install-os-updates.sh
# Idempotent. Does not reboot now. Does not enable ufw. Does not run
# unattended-upgrade now.
# America/Chicago: package lists 02:45, unattended-upgrade 02:50,
# reboot if /var/run/reboot-required at 03:10.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash install-os-updates.sh" >&2
  exit 1
fi
# America/Chicago is the host zone for the reboot window. Glacier stays UTC.
# nextcloud-apply rewrites the cron file on a full apply, so patch that too.
# Backup log lines and archive names stay UTC.
apply=/usr/local/sbin/nextcloud-apply
if [ -f "$apply" ] && ! grep -q '^CRON_TZ=UTC$' "$apply"; then
  if ! grep -q "cat >/etc/cron.d/nextcloud-glacier <<'CRON'" "$apply"; then
    echo "nextcloud-apply has no glacier cron block" >&2
    exit 1
  fi
  sed -i "/cat >\\/etc\\/cron.d\\/nextcloud-glacier <<'CRON'/a CRON_TZ=UTC" "$apply"
fi
cron=/etc/cron.d/nextcloud-glacier
if [ -f "$cron" ] && ! grep -q '^CRON_TZ=' "$cron"; then
  sed -i '1i CRON_TZ=UTC' "$cron"
  chmod 644 "$cron"
fi
glacier=/usr/local/sbin/nextcloud-glacier-backup
if [ -f "$glacier" ] && ! grep -q '^export TZ=UTC$' "$glacier"; then
  if ! grep -q '^set -euo pipefail$' "$glacier"; then
    echo "nextcloud-glacier-backup has no set -euo pipefail line" >&2
    exit 1
  fi
  sed -i '/^set -euo pipefail$/a export TZ=UTC' "$glacier"
fi
bash -s -- 03:10 02:50 02:45 <<'OS_UPDATES_EOF'
#!/bin/bash
# Security-pocket unattended-upgrades only.
# Args: REBOOT_TIME UPGRADE_TIME LIST_TIME (HH:MM, America/Chicago).
# Reboot time is 03:00-04:00. unattended-upgrades reboots only when
# /var/run/reboot-required exists. Does not reboot now or enable ufw.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root" >&2
  exit 1
fi
reboot_time=${1:?reboot time HH:MM}
upgrade_time=${2:?upgrade time HH:MM}
list_time=${3:?package-list time HH:MM}
hhmm='^(0[0-9]|1[0-9]|2[0-3]):[0-5][0-9]$'
if [[ ! "$reboot_time" =~ $hhmm || ! "$upgrade_time" =~ $hhmm || ! "$list_time" =~ $hhmm ]]; then
  echo "times must be HH:MM" >&2
  exit 1
fi
case "$reboot_time" in
  03:[0-5][0-9]|04:00) ;;
  *) echo "Automatic-Reboot-Time must be 03:00-04:00" >&2; exit 1 ;;
esac
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l APT_LISTCHANGES_FRONTEND=none
if ! timedatectl set-timezone America/Chicago; then
  ln -sfn /usr/share/zoneinfo/America/Chicago /etc/localtime
  printf '%s\n' America/Chicago >/etc/timezone
fi
apt-get update
apt-get install -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold \
  unattended-upgrades apt-listchanges
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'EOF'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
APT::Periodic::RandomSleep "0";
EOF
# ${distro_id}:${distro_codename}-security only. -updates and backports are off.
# Automatic-Reboot schedules shutdown at REBOOT_TIME; it does not reboot
# unless /var/run/reboot-required is present.
cat >/etc/apt/apt.conf.d/50unattended-upgrades <<EOF
Unattended-Upgrade::Allowed-Origins {
    "\${distro_id}:\${distro_codename}-security";
};
Unattended-Upgrade::Package-Blacklist {
};
Unattended-Upgrade::AutoFixInterruptedDpkg "true";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "true";
Unattended-Upgrade::Remove-Unused-Dependencies "false";
Unattended-Upgrade::Automatic-Reboot "true";
Unattended-Upgrade::Automatic-Reboot-WithUsers "true";
Unattended-Upgrade::Automatic-Reboot-Time "${reboot_time}";
Unattended-Upgrade::SyslogEnable "true";
Dpkg::Options { "--force-confdef"; "--force-confold"; };
EOF
cat >/etc/apt/listchanges.conf <<'EOF'
[apt]
frontend=text
confirm=false
save_seen=/var/lib/apt/listchanges.db
which=both
EOF
write_timer() {
  install -d "/etc/systemd/system/${1}.timer.d"
  cat >"/etc/systemd/system/${1}.timer.d/os-maintenance.conf" <<EOF
[Timer]
OnCalendar=
OnCalendar=*-*-* ${2}
RandomizedDelaySec=0
AccuracySec=1min
Persistent=false
EOF
}
# Persistent=false so the first enable does not run a missed slot immediately.
# The empty OnCalendar= clears the package calendar.
write_timer apt-daily "$list_time"
write_timer apt-daily-upgrade "$upgrade_time"
systemctl daemon-reload
systemctl enable apt-daily.timer apt-daily-upgrade.timer
systemctl restart apt-daily.timer apt-daily-upgrade.timer
zone=$(timedatectl show -p Timezone --value 2>/dev/null || cat /etc/timezone)
printf '%s %s lists=%s upgrade=%s reboot=%s\n' "$(date -Is)" "$zone" "$list_time" "$upgrade_time" "$reboot_time" >>/var/log/os-maintenance.log
echo "Security pocket only. Reboot if /var/run/reboot-required at ${reboot_time} ${zone}."
echo "Nightly log: /var/log/unattended-upgrades/unattended-upgrades.log"
OS_UPDATES_EOF
