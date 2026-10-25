#!/bin/bash
# Create one standard-tier SSM hybrid activation per Lightsail host and store
# the code in Secrets Manager. Run this with admin credentials in account
# 664759038511, region us-east-1, after ssm-stack has been deployed.
#
# server-bot-operator cannot run this. It is denied CreateActivation,
# UpdateServiceSetting, and GetSecretValue on ssm/activation/*.
#
# This script does not call UpdateServiceSetting. If the account tier is
# already advanced, it stops. Re-running keeps a code that expires more
# than a day from now. Pass --force to mint a replacement before then.
# The activation code is not printed. Already-registered nodes keep working
# when a code expires; only new registrations need a fresh code.
set -euo pipefail

region=us-east-1
account=664759038511
role=homeweb-ssm-hybrid
limit=4
hosts=(personal-web opencloud onlyoffice vaultwarden mailcow homeassistant)
force=no
if [ "${1:-}" = "--force" ]; then
  force=yes
elif [ -n "${1:-}" ]; then
  echo "usage: create-activations.sh [--force]" >&2
  exit 1
fi

export AWS_PAGER=""
export AWS_DEFAULT_REGION="$region"

caller=$(aws sts get-caller-identity --query Account --output text)
if [ "$caller" != "$account" ]; then
  echo "expected account ${account}, caller is ${caller}" >&2
  exit 1
fi

setting_id="arn:aws:ssm:${region}:${account}:servicesetting/ssm/managed-instance/activation-tier"
tier=$(aws ssm get-service-setting \
  --setting-id "$setting_id" \
  --region "$region" \
  --query 'ServiceSetting.SettingValue' \
  --output text)
case "$tier" in
  standard) ;;
  *)
    echo "SSM hybrid activation tier is '${tier}'. Refusing to register nodes. This script does not change the tier." >&2
    exit 1
    ;;
esac

aws iam get-role --role-name "$role" --query 'Role.RoleName' --output text >/dev/null

expires=$(python3 -c 'from datetime import datetime, timedelta, timezone; print((datetime.now(timezone.utc)+timedelta(days=29)).strftime("%Y-%m-%dT%H:%M:%S"))')

umask 077
for name in "${hosts[@]}"; do
  secret_id="ssm/activation/${name}"
  if [ "$force" != "yes" ]; then
    set +e
    current=$(aws secretsmanager get-secret-value \
      --secret-id "$secret_id" \
      --region "$region" \
      --query SecretString \
      --output text 2>/dev/null)
    current_rc=$?
    set -e
    if [ "$current_rc" -eq 0 ]; then
      if printf '%s' "$current" | python3 -c '
import json, sys
from datetime import datetime, timedelta, timezone
data = json.load(sys.stdin)
code = (data.get("activationCode") or "").strip()
exp = (data.get("expiresAt") or "").strip()
if not code or not exp:
    sys.exit(1)
when = datetime.strptime(exp, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc)
remain = when - datetime.now(timezone.utc)
sys.exit(0 if remain >= timedelta(days=1) else 1)
'; then
        exp_show=$(printf '%s' "$current" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("expiresAt",""))')
        unset current
        echo "${name} activation kept, expires ${exp_show}"
        continue
      fi
    fi
    unset current
  fi

  created=$(aws ssm create-activation \
    --iam-role "$role" \
    --registration-limit "$limit" \
    --expiration-date "$expires" \
    --default-instance-name "$name" \
    --description "HomeWeb Lightsail ${name} standard-tier hybrid activation" \
    --tags "Key=Name,Value=${name}" "Key=HomewebSsmHost,Value=yes" \
    --region "$region" \
    --output json)
  tmp=$(mktemp "${TMPDIR:-/tmp}/ssm-activation.XXXXXX")
  printf '%s' "$created" | python3 -c '
import json, sys
src = json.load(sys.stdin)
out = {
    "activationId": src["ActivationId"],
    "activationCode": src["ActivationCode"],
    "expiresAt": sys.argv[1],
    "registrationLimit": sys.argv[2],
    "iamRole": sys.argv[3],
}
with open(sys.argv[4], "w") as handle:
    json.dump(out, handle)
' "$expires" "$limit" "$role" "$tmp"
  unset created
  aws secretsmanager put-secret-value \
    --secret-id "$secret_id" \
    --region "$region" \
    --secret-string "file://${tmp}" \
    >/dev/null
  rm -f "$tmp"
  echo "${name} activation stored, expires ${expires}, registration limit ${limit}"
done
