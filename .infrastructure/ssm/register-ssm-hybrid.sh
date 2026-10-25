#!/bin/bash
# Register this Ubuntu 24.04 LTS Lightsail host with SSM as a hybrid node.
# Standard tier. Run Command over the agent's outbound HTTPS. Idempotent.
#
# Does not open ports. Does not enable ufw. Does not change iptables,
# nftables, Lightsail public ports, or mail ports.
#
# Usage (root), after create-activations.sh has filled the secret:
#   register-ssm-hybrid <personal-web|opencloud|onlyoffice|vaultwarden|mailcow|homeassistant>
# HOMEWEB_SSM_SOFT=1 exits 0 when the activation secret is not filled yet
# so first boot is not blocked. The activation code is not printed.
set -euo pipefail
umask 077

name=${1:?instance name}
region=us-east-1
secret_id="ssm/activation/${name}"
marker_key=HomewebSsmHost
marker_value=yes
log=/var/log/homeweb-ssm-register.log
run_dir=/run/homeweb-ssm
agent=""
unit=""

say() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$log" >&2
}

die() {
  say "$*"
  if [ "${HOMEWEB_SSM_SOFT:-}" = "1" ]; then
    exit 0
  fi
  exit 1
}

cleanup() {
  rm -f "${run_dir}/code" "${run_dir}/id" "${run_dir}/aws.err"
  unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN || true
}
trap cleanup EXIT

if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash -s -- ${name} <<'EOF' ... EOF" >&2
  exit 1
fi

case "$name" in
  personal-web|opencloud|onlyoffice|vaultwarden|mailcow|homeassistant) ;;
  *)
    echo "unsupported instance: ${name}" >&2
    exit 1
    ;;
esac

# shellcheck disable=SC1091
. /etc/os-release
if [ "${VERSION_ID:-}" != "24.04" ]; then
  die "Ubuntu 24.04 LTS required, found ${VERSION_ID:-unknown}"
fi

key_id_file="/etc/${name}/reader-access-key-id"
secret_file="/etc/${name}/reader-secret-access-key"
if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  die "reader credentials are not on disk yet"
fi

if ! command -v aws >/dev/null 2>&1; then
  snap install aws-cli --classic
fi
export AWS_PAGER=""

install -d -m 700 "$run_dir"

export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
AWS_DEFAULT_REGION="$region"

set +e
activation_json=$(aws secretsmanager get-secret-value \
  --secret-id "$secret_id" \
  --region "$region" \
  --query SecretString \
  --output text 2>"${run_dir}/aws.err")
aws_rc=$?
set -e
if [ "$aws_rc" -ne 0 ]; then
  die "cannot read ${secret_id}: $(tr '\n' ' ' <"${run_dir}/aws.err")"
fi

printf '%s' "$activation_json" | python3 -c '
import json, sys
data = json.load(sys.stdin)
code = (data.get("activationCode") or "").strip()
ident = (data.get("activationId") or "").strip()
open("/run/homeweb-ssm/code", "w").write(code)
open("/run/homeweb-ssm/id", "w").write(ident)
sys.exit(0 if code and ident else 2)
' || die "activation secret ${secret_id} has no code yet; run create-activations.sh"
unset activation_json
chmod 600 "${run_dir}/code" "${run_dir}/id"

# Drop the reader keys before registration. The agent uses the activation
# code, not these keys. They are loaded again only to tag the node.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

use_snap=0
if [ -x /snap/amazon-ssm-agent/current/amazon-ssm-agent ]; then
  use_snap=1
elif [ -x /usr/bin/amazon-ssm-agent ]; then
  agent=/usr/bin/amazon-ssm-agent
  unit=amazon-ssm-agent.service
elif [ -x /usr/sbin/amazon-ssm-agent ]; then
  agent=/usr/sbin/amazon-ssm-agent
  unit=amazon-ssm-agent.service
else
  if snap install amazon-ssm-agent --classic --channel=stable; then
    use_snap=1
  else
    say "snap install failed; installing the regional deb package"
    deb="${run_dir}/amazon-ssm-agent.deb"
    curl -fsSL -o "$deb" \
      "https://amazon-ssm-us-east-1.s3.us-east-1.amazonaws.com/latest/debian_amd64/amazon-ssm-agent.deb"
    DEBIAN_FRONTEND=noninteractive dpkg -i "$deb"
    rm -f "$deb"
    if [ -x /usr/bin/amazon-ssm-agent ]; then
      agent=/usr/bin/amazon-ssm-agent
    else
      agent=/usr/sbin/amazon-ssm-agent
    fi
    unit=amazon-ssm-agent.service
  fi
fi

if [ "$use_snap" -eq 1 ]; then
  # awk's exit closes the pipe. snap then dies with SIGPIPE, and pipefail
  # aborts the script before registration. Read the whole report first.
  info=$(snap info amazon-ssm-agent)
  tracking=$(awk '/^tracking:/ {print $2; exit}' <<<"$info")
  case "$tracking" in
    *candidate*|*edge*|*beta*)
      snap switch --channel=stable amazon-ssm-agent
      ;;
  esac
  agent=/snap/amazon-ssm-agent/current/amazon-ssm-agent
  unit=snap.amazon-ssm-agent.amazon-ssm-agent.service
fi

if [ ! -x "$agent" ]; then
  die "amazon-ssm-agent is not installed"
fi

read_mi() {
  python3 -c '
import json, sys
path = sys.argv[1]
try:
    data = json.load(open(path))
except Exception:
    sys.exit(0)
print(data.get("ManagedInstanceID") or "")
' "$1"
}

reg_file=/var/lib/amazon/ssm/registration
mi=""
if [ -f "$reg_file" ]; then
  mi=$(read_mi "$reg_file")
fi

case "$mi" in
  mi-*)
    say "already registered as ${mi}"
    systemctl enable "$unit"
    systemctl start "$unit" || die "amazon-ssm-agent did not start"
    ;;
  *)
    systemctl stop "$unit" 2>/dev/null || true
    # Do not pass -tags. The current agent parses flags with flag.ExitOnError
    # and its -register path does not define -tags, so an unknown flag aborts
    # registration. add-tags-to-resource below sets Name and HomewebSsmHost.
    code=$(cat "${run_dir}/code")
    ident=$(cat "${run_dir}/id")
    set +e
    reg_out=$("$agent" -register -code "$code" -id "$ident" -region "$region" -y 2>&1)
    reg_rc=$?
    set -e
    if [ "$reg_rc" -ne 0 ]; then
      printf '%s\n' "$reg_out" | python3 -c '
import sys
code, ident = sys.argv[1], sys.argv[2]
text = sys.stdin.read()
if code:
    text = text.replace(code, "[redacted]")
if ident:
    text = text.replace(ident, "[redacted]")
sys.stdout.write(text)
' "$code" "$ident" >&2 || true
      code=""
      ident=""
      rm -f "${run_dir}/code" "${run_dir}/id"
      die "amazon-ssm-agent -register failed"
    fi
    code=""
    ident=""
    rm -f "${run_dir}/code" "${run_dir}/id"
    # head closes the pipe after one line. A second match makes sed die with
    # SIGPIPE, and pipefail aborts after a successful registration.
    mi_lines=$(printf '%s\n' "$reg_out" | sed -n 's/.*Managed instance-id: \(mi-[0-9A-Fa-f][0-9A-Fa-f]*\).*/\1/p')
    mi=$(awk 'NR==1 {print; exit}' <<<"$mi_lines")
    if [ -z "$mi" ] && [ -f "$reg_file" ]; then
      mi=$(read_mi "$reg_file")
    fi
    case "$mi" in
      mi-*) ;;
      *) die "registration did not return a managed instance id" ;;
    esac
    systemctl enable "$unit"
    systemctl restart "$unit" || die "amazon-ssm-agent did not start"
    say "registered ${mi}"
    ;;
esac

export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
AWS_DEFAULT_REGION="$region"
aws ssm add-tags-to-resource \
  --resource-type ManagedInstance \
  --resource-id "$mi" \
  --region "$region" \
  --tags "Key=Name,Value=${name}" "Key=${marker_key},Value=${marker_value}" \
  >/dev/null
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
say "tagged ${mi} Name=${name} ${marker_key}=${marker_value}"
