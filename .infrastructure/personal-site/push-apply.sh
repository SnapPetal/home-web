#!/bin/bash
# Copy the repo's personal-web-apply onto the running personal-web host.
# User data does not re-run, so the copy from first boot stays until this
# command. The document is Homeweb-PersonalWebApply. Session Manager is not
# used. Any instance id other than an mi-* hybrid node is refused.
set -euo pipefail
region="${AWS_REGION:-us-east-1}"
document="Homeweb-PersonalWebApply"

raw=$(aws ssm describe-instance-information \
  --region "$region" \
  --filters "Key=tag:Name,Values=personal-web" "Key=tag:HomewebSsmHost,Values=yes" \
  --output json)

online=$(printf '%s' "$raw" | python3 -c '
import json, sys
data = json.load(sys.stdin)
rows = data.get("InstanceInformationList") or []
online = []
for row in rows:
    iid = row.get("InstanceId") or ""
    ping = row.get("PingStatus") or ""
    print(f"{iid} ping={ping}", file=sys.stderr)
    if not iid.startswith("mi-"):
        print(f"Refusing instance id {iid}", file=sys.stderr)
        sys.exit(1)
    if ping == "Online":
        online.append(iid)
if not online:
    print("No online hybrid node tagged Name=personal-web and HomewebSsmHost=yes.", file=sys.stderr)
    print("Register it with .infrastructure/ssm/print-paste.sh personal-web, then rerun the deploy.", file=sys.stderr)
    sys.exit(1)
print(" ".join(online))
')

echo "Sending ${document} to ${online}"
command_id=""
for attempt in 1 2 3 4 5 6; do
  set +e
  send_out=$(aws ssm send-command \
    --region "$region" \
    --document-name "$document" \
    --instance-ids $online \
    --comment "Install personal-web-apply from the repository" \
    --query "Command.CommandId" \
    --output text 2>&1)
  send_rc=$?
  set -e
  if [ "$send_rc" -eq 0 ]; then
    command_id="$send_out"
    break
  fi
  if echo "$send_out" | grep -Eq "AccessDenied|InvalidDocument|Throttling"; then
    echo "Attempt ${attempt}: send-command failed."
    echo "$send_out"
    if [ "$attempt" -eq 6 ]; then
      exit "$send_rc"
    fi
    sleep 10
    continue
  fi
  echo "$send_out"
  exit "$send_rc"
done

for id in $online; do
  echo "Waiting for ${command_id} on ${id}"
  status=""
  for attempt in $(seq 1 60); do
    set +e
    status=$(aws ssm get-command-invocation \
      --region "$region" \
      --command-id "$command_id" \
      --instance-id "$id" \
      --query "Status" \
      --output text 2>/dev/null)
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
      status="Pending"
    fi
    case "$status" in
      Success)
        echo "${id} Success"
        break
        ;;
      Failed|Cancelled|TimedOut|Cancelling)
        echo "${id} ${status}"
        aws ssm get-command-invocation \
          --region "$region" \
          --command-id "$command_id" \
          --instance-id "$id" \
          --output text
        exit 1
        ;;
      *)
        if [ "$attempt" -eq 60 ]; then
          echo "Timed out waiting for ${id} (last status ${status})"
          exit 1
        fi
        sleep 5
        ;;
    esac
  done
done
