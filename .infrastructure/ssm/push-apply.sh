#!/bin/bash
# Send an SSM apply document to all online hybrid nodes matching a Name tag
# and HomewebSsmHost=yes, then wait for completion. Session Manager is not
# used. Any instance id other than an mi-* hybrid node is refused.
set -euo pipefail

if [ "$#" -lt 2 ] || [ "$#" -gt 3 ]; then
  echo "Usage: $0 <instance-name> <document-name> [comment]" >&2
  exit 2
fi

instance_name="$1"
document="$2"
comment="${3:-Install ${instance_name}-apply from the repository}"
region="${AWS_REGION:-us-east-1}"

raw=$(aws ssm describe-instance-information \
  --region "$region" \
  --filters "Key=tag:Name,Values=${instance_name}" "Key=tag:HomewebSsmHost,Values=yes" \
  --output json)

online=$(printf '%s' "$raw" | python3 -c '
import json, sys
instance_name = sys.argv[1]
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
    print(f"No online hybrid node tagged Name={instance_name} and HomewebSsmHost=yes.", file=sys.stderr)
    print(f"Register it with .infrastructure/ssm/print-paste.sh {instance_name}, then rerun the deploy.", file=sys.stderr)
    sys.exit(1)
print(" ".join(online))
' "$instance_name")

read -r -a online_ids <<< "$online"

echo "Sending ${document} to ${online_ids[*]}"
command_id=""
for attempt in 1 2 3 4 5 6; do
  set +e
  send_out=$(aws ssm send-command \
    --region "$region" \
    --document-name "$document" \
    --instance-ids "${online_ids[@]}" \
    --comment "$comment" \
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

for id in "${online_ids[@]}"; do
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
