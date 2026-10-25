#!/bin/bash
# First-boot launch script for the Home Assistant Lightsail instance.
#
# Installs Docker and cloudflared, seeds /ha/config on first apply, and
# starts timers. The container listens on localhost. cloudflared stays
# stopped until homeassistant/cloudflare-tunnel holds a real token.
# homeassistant-http-proxy.py removes a YAML http block and writes the
# reverse-proxy settings into .storage/http. A later edit to this file
# does not re-run. The host that is already up needs
# ensure-http-proxy.sh once over Lightsail browser SSH.
#
# The reader access key is appended by the CDK stack. It is not in git.
# This script runs only on the first boot. Later edits here do not re-run
# and do not replace the instance. Lightsail prepends its own commands and
# runs user data with /bin/sh, so the stack writes this file out and runs
# it with bash.
# Do not enable ufw. The Lightsail firewall is the network boundary.
# Security-only unattended-upgrades run after install. The host zone becomes
# America/Chicago.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/homeassistant-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io python3 ca-certificates curl
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker

# 1 GB swap for short spikes. The 2 GB bundle is the working set.
# swappiness 10 keeps Home Assistant in RAM unless the box is actually full.
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10
printf '%s\n' 'vm.swappiness=10' >/etc/sysctl.d/99-homeassistant-swap.conf

install -d -m 700 /etc/homeassistant
install -d -m 755 /ha/config
install -d -m 755 /usr/local/sbin

cat >/usr/local/sbin/homeassistant-http-proxy.py <<'HTTP_PROXY_PY_EOF'
__HTTP_PROXY_PY__
HTTP_PROXY_PY_EOF
chmod 755 /usr/local/sbin/homeassistant-http-proxy.py

cat >/usr/local/sbin/homeassistant-apply <<'APPLY_EOF'
__APPLY_SCRIPT__
APPLY_EOF
chmod 755 /usr/local/sbin/homeassistant-apply

cat >/etc/systemd/system/homeassistant-apply.service <<'EOF'
[Unit]
Description=Apply the Home Assistant image pin and localhost config
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
TimeoutStartSec=900
ExecStart=/usr/local/sbin/homeassistant-apply
EOF
cat >/etc/systemd/system/homeassistant-apply.timer <<'EOF'
[Unit]
Description=Keep Home Assistant on the pinned image
[Timer]
OnBootSec=20s
OnUnitInactiveSec=60s
AccuracySec=10s
[Install]
WantedBy=timers.target
EOF

# Retries registration until create-activations.sh has filled the secret.
# The one-shot in user data exits 0 while that secret is empty, and user
# data does not run again. This timer is the path that avoids a paste.
cat >/usr/local/sbin/homeassistant-ssm-register <<'EOF'
#!/bin/bash
set -euo pipefail
reg=/var/lib/amazon/ssm/registration
script=/usr/local/sbin/register-ssm-hybrid
if [ -f "$reg" ] && grep -q 'mi-' "$reg"; then
  systemctl disable --now homeassistant-ssm-register.timer || true
  exit 0
fi
if [ ! -x "$script" ]; then
  echo "register-ssm-hybrid is not on disk yet"
  exit 0
fi
HOMEWEB_SSM_SOFT=1 "$script" homeassistant || true
if [ -f "$reg" ] && grep -q 'mi-' "$reg"; then
  systemctl disable --now homeassistant-ssm-register.timer || true
fi
exit 0
EOF
chmod 755 /usr/local/sbin/homeassistant-ssm-register
cat >/etc/systemd/system/homeassistant-ssm-register.service <<'EOF'
[Unit]
Description=Register homeassistant with SSM when the activation code exists
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/homeassistant-ssm-register
EOF
cat >/etc/systemd/system/homeassistant-ssm-register.timer <<'EOF'
[Unit]
Description=Retry SSM hybrid registration for homeassistant
[Timer]
OnBootSec=45s
OnUnitInactiveSec=120s
AccuracySec=15s
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable homeassistant-apply.timer
systemctl enable homeassistant-ssm-register.timer

bash -s <<'CLOUDFLARED_EOF'
__CLOUDFLARED_SCRIPT__
CLOUDFLARED_EOF

# Security pocket only. Lists 02:30, upgrade 02:35, reboot 03:05 America/Chicago.
bash -s -- 03:05 02:35 02:30 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
