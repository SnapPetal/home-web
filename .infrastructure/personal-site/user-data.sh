#!/bin/bash
# First boot for the PersonalWeb Lightsail instance. Installs nginx, aws-cli,
# Adoptium Temurin 25 JRE, swap, systemd units, and cloudflared. A timer reads
# personal-web/runtime and starts the Spring Boot jar once cutoverReady=yes.
# There is no container. Before a new jar replaces the current one, the current
# jar is copied to personal-web.jar.previous. If the new jar fails its local
# startup health check, personal-web-apply rolls back automatically.
#
# Lightsail prepends its own commands and runs user data with /bin/sh, so the
# stack writes this file out and runs it with bash. The reader access key is
# appended by the CDK stack. It is not in git.
# This script does not run again. Do not enable ufw.
# reconcile-host.sh, install-cloudflared.sh, and personal-web-apply.sh are
# copied here on first boot; the deploy workflow sends SSM document
# Homeweb-PersonalWebApply to reconcile them on the running host.
# It also enables security-only unattended-upgrades. The host zone becomes
# America/Chicago.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/personal-web-user-data.log) 2>&1

apt-get update
# The audio libraries match the Aptfile the old buildpack image installed.
apt-get install -y nginx python3 ca-certificates curl gnupg apt-transport-https \
  libgomp1 libglib2.0-0t64 libpulse0 libsndfile1 libasound2t64
# Ubuntu 24.04 has no awscli package. systemd's PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws

cat >/usr/local/sbin/personal-web-apply <<'PERSONAL_WEB_APPLY_EOF'
__PERSONAL_WEB_APPLY_SCRIPT__
PERSONAL_WEB_APPLY_EOF
chmod 755 /usr/local/sbin/personal-web-apply

bash -s <<'RECONCILE_HOST_EOF'
__RECONCILE_HOST_SCRIPT__
RECONCILE_HOST_EOF

# The reader keys are written after this script, so the first apply finds
# no credentials and exits. The launch wrapper starts the timer again.
bash -s <<'CLOUDFLARED_EOF'
__CLOUDFLARED_SCRIPT__
CLOUDFLARED_EOF

# Security pocket only. Lists 03:15, upgrade 03:20, reboot 03:40 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 03:40 03:20 03:15 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
