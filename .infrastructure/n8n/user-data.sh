#!/bin/bash
# First-boot launch script for the n8n Lightsail instance.
#
# Installs Docker and cloudflared, prepares /n8n-data (local SQLite, decoupled
# from personal-database so database outages do not stop monitoring), and
# starts timers. The container listens only on 127.0.0.1:5678. cloudflared
# stays stopped until n8n/cloudflare-tunnel holds a real token.
#
# The reader access key is appended by the CDK stack. It is not in git.
# This script runs only on the first boot. Later edits here do not re-run
# and do not replace the instance.
# Do not enable ufw. The Lightsail firewall is the network boundary.
# Security-only unattended-upgrades run after install. The host zone becomes
# America/Chicago.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/n8n-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io python3 ca-certificates curl
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker

# 1 GB swap for short spikes. The 2 GB bundle is the working set.
if [ ! -f /swapfile ]; then
  fallocate -l 1G /swapfile || dd if=/dev/zero of=/swapfile bs=1M count=1024
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  printf '%s\n' '/swapfile none swap sw 0 0' >> /etc/fstab
fi
sysctl -w vm.swappiness=10
printf '%s\n' 'vm.swappiness=10' >/etc/sysctl.d/99-n8n-swap.conf

install -d -m 700 /etc/n8n
install -d -m 700 -o 1000 -g 1000 /n8n-data
install -d -m 755 /usr/local/sbin

cat >/usr/local/sbin/n8n-apply <<'APPLY_EOF'
__APPLY_SCRIPT__
APPLY_EOF
chmod 755 /usr/local/sbin/n8n-apply

cat >/etc/systemd/system/n8n-apply.service <<'EOF'
[Unit]
Description=Apply the n8n image pin and localhost container config
After=docker.service network-online.target
Wants=network-online.target
[Service]
Type=oneshot
TimeoutStartSec=900
ExecStart=/usr/local/sbin/n8n-apply
EOF
cat >/etc/systemd/system/n8n-apply.timer <<'EOF'
[Unit]
Description=Keep n8n on the pinned image
[Timer]
OnBootSec=20s
OnUnitInactiveSec=60s
AccuracySec=10s
[Install]
WantedBy=timers.target
EOF

# Retries registration until create-activations.sh has filled the secret.
cat >/usr/local/sbin/n8n-ssm-register <<'EOF'
#!/bin/bash
set -euo pipefail
reg=/var/lib/amazon/ssm/registration
script=/usr/local/sbin/register-ssm-hybrid
if [ -f "$reg" ] && grep -q 'mi-' "$reg"; then
  systemctl disable --now n8n-ssm-register.timer || true
  exit 0
fi
if [ ! -x "$script" ]; then
  echo "register-ssm-hybrid is not on disk yet"
  exit 0
fi
HOMEWEB_SSM_SOFT=1 "$script" n8n || true
if [ -f "$reg" ] && grep -q 'mi-' "$reg"; then
  systemctl disable --now n8n-ssm-register.timer || true
fi
exit 0
EOF
chmod 755 /usr/local/sbin/n8n-ssm-register
cat >/etc/systemd/system/n8n-ssm-register.service <<'EOF'
[Unit]
Description=Register n8n with SSM when the activation code exists
After=network-online.target
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/n8n-ssm-register
EOF
cat >/etc/systemd/system/n8n-ssm-register.timer <<'EOF'
[Unit]
Description=Retry SSM hybrid registration for n8n
[Timer]
OnBootSec=45s
OnUnitInactiveSec=120s
AccuracySec=15s
[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable n8n-apply.timer
systemctl enable n8n-ssm-register.timer

bash -s <<'CLOUDFLARED_EOF'
__CLOUDFLARED_SCRIPT__
CLOUDFLARED_EOF

# Security pocket only. Lists 02:15, upgrade 02:20, reboot 03:00 America/Chicago.
# configure-unattended-upgrades.sh requires reboot time within 03:00-04:00.
bash -s -- 03:00 02:20 02:15 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
