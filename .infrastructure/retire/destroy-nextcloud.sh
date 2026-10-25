#!/usr/bin/env bash
# Delete the retired Nextcloud CloudFormation stacks and the resources they
# retain. Removing the stacks from the CDK app does not delete them.
# `cdk destroy` only sees stacks still defined in the app, so this uses
# `aws cloudformation delete-stack`.
#
# nextcloud-stack and db-backup-stack set DeletionPolicy Retain on the
# instance, IAM users, access keys, secrets, and the backup bucket. Stack
# deletion leaves those in the account. This script deletes those exact
# names after the stacks are gone, and each step is a no-op when the object
# is already gone.
#
# The backup bucket has no versioning. Objects are Deep Archive. DeleteObject
# removes them without a restore. Objects younger than 180 days are billed
# an early-deletion fee. That is the cost of deleting the bucket.
#
# Lightsail deletes automatic snapshots when it deletes the instance. Manual
# snapshots stay. This script never deletes nextcloud-final-2026-10-21, and
# it deletes any automatic snapshot of instance nextcloud that is still
# present. It does not delete any other manual snapshot.
#
# Do not reuse these resource names while this step remains in the deploy
# workflow. A later run deletes them again if they reappear.
set -euo pipefail

export AWS_DEFAULT_REGION=us-east-1
export AWS_REGION=us-east-1
export AWS_PAGER=""

ACCOUNT=664759038511
REGION=us-east-1
INSTANCE=nextcloud
KEEP_SNAPSHOT=nextcloud-final-2026-10-21
STATIC_IP=nextcloud-ip
BUCKET=nextcloud-glacier-backups-thonbecker
STACKS=(nextcloud-stack db-backup-stack)
USERS=(nextcloud-instance nextcloud-db-backup-user)
SECRETS=(nextcloud/runtime nextcloud/images nextcloud-db-backup-user-secret-key)

if [ "$BUCKET" != "nextcloud-glacier-backups-thonbecker" ] ||
  [ "$INSTANCE" != "nextcloud" ] ||
  [ "$KEEP_SNAPSHOT" != "nextcloud-final-2026-10-21" ] ||
  [ "$ACCOUNT" != "664759038511" ]; then
  echo "Refusing to run: a hardcoded Nextcloud name was changed." >&2
  exit 1
fi

caller=$(aws sts get-caller-identity --query Account --output text)
if [ "$caller" != "$ACCOUNT" ]; then
  echo "Refusing to run in account ${caller}." >&2
  exit 1
fi

not_found() {
  echo "$1" | grep -Eq "NotFoundException|DoesNotExist|NoSuchEntity|NoSuchBucket|ResourceNotFoundException|404|Not Found"
}

stack_status() {
  local name="$1" out rc
  set +e
  out=$(aws cloudformation describe-stacks \
    --stack-name "$name" \
    --region "$REGION" \
    --query "Stacks[0].StackStatus" \
    --output text 2>&1)
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    printf "%s" "$out"
    return 0
  fi
  if not_found "$out"; then
    printf "ABSENT"
    return 0
  fi
  echo "$out" >&2
  exit "$rc"
}

wait_until_settled() {
  local name="$1" status attempt
  for attempt in $(seq 1 40); do
    status=$(stack_status "$name")
    case "$status" in
      *IN_PROGRESS)
        echo "${name} is ${status}. Waiting." >&2
        sleep 15
        ;;
      *)
        printf "%s" "$status"
        return 0
        ;;
    esac
  done
  echo "${name} is still in progress." >&2
  exit 1
}

assert_stack_name() {
  case "$1" in
    nextcloud-stack | db-backup-stack) ;;
    *)
      echo "Refusing to delete stack ${1}." >&2
      exit 1
      ;;
  esac
}

clear_termination_protection() {
  local name="$1" attempt out rc
  for attempt in $(seq 1 10); do
    set +e
    out=$(aws cloudformation update-termination-protection \
      --stack-name "$name" \
      --region "$REGION" \
      --no-enable-termination-protection 2>&1)
    rc=$?
    set -e
    if [ "$rc" -eq 0 ]; then
      echo "Termination protection is off for ${name}."
      return 0
    fi
    echo "Attempt ${attempt}: could not clear termination protection on ${name}."
    echo "$out"
    if [ "$attempt" -eq 10 ]; then
      exit "$rc"
    fi
    sleep 15
  done
}

delete_cfn_stack() {
  local name="$1" status
  assert_stack_name "$name"
  status=$(wait_until_settled "$name")
  if [ "$status" = "ABSENT" ] || [ "$status" = "DELETE_COMPLETE" ]; then
    echo "${name} is already gone."
    return 0
  fi
  case "$status" in
    CREATE_COMPLETE | UPDATE_COMPLETE | UPDATE_ROLLBACK_COMPLETE | ROLLBACK_COMPLETE | IMPORT_COMPLETE | IMPORT_ROLLBACK_COMPLETE) ;;
    *)
      echo "Refusing to delete ${name} while its status is ${status}." >&2
      exit 1
      ;;
  esac
  clear_termination_protection "$name"
  echo "Deleting ${name}. Retain leaves the instance, users, secrets, and bucket for the cleanup below."
  aws cloudformation delete-stack --stack-name "$name" --region "$REGION"
  aws cloudformation wait stack-delete-complete --stack-name "$name" --region "$REGION"
  echo "${name} is deleted."
}

snapshot_exists() {
  local name="$1" out rc
  if [ "$name" != "$KEEP_SNAPSHOT" ]; then
    echo "Refusing to look up snapshot ${name}." >&2
    exit 1
  fi
  set +e
  out=$(aws lightsail get-instance-snapshot \
    --instance-snapshot-name "$name" \
    --region "$REGION" \
    --query "instanceSnapshot.name" \
    --output text 2>&1)
  rc=$?
  set -e
  if [ "$rc" -eq 0 ] && [ "$out" = "$name" ]; then
    return 0
  fi
  if not_found "$out"; then
    return 1
  fi
  echo "$out" >&2
  exit "$rc"
}

detach_nextcloud_disks() {
  local names name attached attempt
  names=$(python3 - <<'PY'
import json
import subprocess

token = None
while True:
    cmd = [
        "aws", "lightsail", "get-disks",
        "--region", "us-east-1",
        "--output", "json",
    ]
    if token:
        cmd += ["--page-token", token]
    data = json.loads(subprocess.check_output(cmd, text=True))
    for disk in data.get("disks", []):
        attached = disk.get("attachedTo")
        name = disk.get("name") or ""
        if attached == "nextcloud":
            if not name.replace("-", "").isalnum():
                raise SystemExit("Refusing disk name %r" % name)
            print(name)
        elif attached and "nextcloud" in str(attached):
            raise SystemExit(
                "Refusing to detach disk %r attachedTo=%r" % (name, attached)
            )
    token = data.get("nextPageToken")
    if not token:
        break
PY
)
  if [ -z "$names" ]; then
    echo "No Lightsail disk is attached to ${INSTANCE}."
    return 0
  fi
  for name in $names; do
    echo "Detaching disk ${name} from ${INSTANCE}. The disk is not deleted."
    aws lightsail detach-disk --disk-name "$name" --region "$REGION"
    for attempt in $(seq 1 30); do
      attached=$(aws lightsail get-disk \
        --disk-name "$name" \
        --region "$REGION" \
        --query "disk.isAttached" \
        --output text)
      if [ "$attached" = "False" ] || [ "$attached" = "false" ]; then
        echo "Disk ${name} is detached and left in the account."
        break
      fi
      if [ "$attempt" -eq 30 ]; then
        echo "Disk ${name} is still attached." >&2
        exit 1
      fi
      sleep 10
    done
  done
}

delete_instance() {
  local out rc attempt
  set +e
  out=$(aws lightsail get-instance \
    --instance-name "$INSTANCE" \
    --region "$REGION" \
    --query "instance.name" \
    --output text 2>&1)
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if not_found "$out"; then
      echo "Lightsail instance ${INSTANCE} is already gone."
      return 0
    fi
    echo "$out" >&2
    exit "$rc"
  fi
  if [ "$out" != "$INSTANCE" ]; then
    echo "Refusing to delete Lightsail instance ${out}." >&2
    exit 1
  fi
  echo "Deleting Lightsail instance ${INSTANCE}. Automatic snapshots are deleted with it. Manual snapshot ${KEEP_SNAPSHOT} is not."
  # The automatic-snapshot add-on blocks DeleteInstance until it is removed.
  aws lightsail delete-instance \
    --instance-name "$INSTANCE" \
    --region "$REGION" \
    --force-delete-add-ons
  for attempt in $(seq 1 60); do
    set +e
    out=$(aws lightsail get-instance \
      --instance-name "$INSTANCE" \
      --region "$REGION" \
      --query "instance.name" \
      --output text 2>&1)
    rc=$?
    set -e
    if [ "$rc" -ne 0 ]; then
      if not_found "$out"; then
        echo "Lightsail instance ${INSTANCE} is gone."
        return 0
      fi
      echo "$out" >&2
      exit "$rc"
    fi
    if [ "$attempt" -eq 60 ]; then
      echo "Lightsail instance ${INSTANCE} is still present." >&2
      exit 1
    fi
    sleep 15
  done
}

release_static_ip() {
  local out rc attached
  set +e
  out=$(aws lightsail get-static-ip \
    --static-ip-name "$STATIC_IP" \
    --region "$REGION" \
    --output json 2>&1)
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if not_found "$out"; then
      echo "Static IP ${STATIC_IP} is already gone."
      return 0
    fi
    echo "$out" >&2
    exit "$rc"
  fi
  attached=$(printf "%s" "$out" | python3 -c 'import json,sys; print(json.load(sys.stdin)["staticIp"].get("attachedTo") or "")')
  if [ -n "$attached" ] && [ "$attached" != "$INSTANCE" ]; then
    echo "Refusing to release ${STATIC_IP}: it is attached to ${attached}." >&2
    exit 1
  fi
  if [ -n "$attached" ]; then
    echo "Detaching ${STATIC_IP} from ${INSTANCE}."
    aws lightsail detach-static-ip --static-ip-name "$STATIC_IP" --region "$REGION"
    for attempt in $(seq 1 20); do
      attached=$(aws lightsail get-static-ip \
        --static-ip-name "$STATIC_IP" \
        --region "$REGION" \
        --query "staticIp.isAttached" \
        --output text)
      if [ "$attached" = "False" ] || [ "$attached" = "false" ]; then
        break
      fi
      if [ "$attempt" -eq 20 ]; then
        echo "Static IP ${STATIC_IP} is still attached." >&2
        exit 1
      fi
      sleep 5
    done
  fi
  echo "Releasing static IP ${STATIC_IP}."
  aws lightsail release-static-ip --static-ip-name "$STATIC_IP" --region "$REGION"
}

delete_auto_snapshots() {
  local action name out rc list
  list=$(mktemp)
  # get-instance-snapshots is paginated. One call can omit an automatic
  # snapshot, so the classifier walks nextPageToken itself.
  if ! python3 - >"$list" <<'PY'
import json
import subprocess
import sys

keep = "nextcloud-final-2026-10-21"
token = None
while True:
    cmd = [
        "aws", "lightsail", "get-instance-snapshots",
        "--region", "us-east-1",
        "--output", "json",
    ]
    if token:
        cmd += ["--page-token", token]
    completed = subprocess.run(cmd, check=False, text=True, capture_output=True)
    if completed.returncode != 0:
        sys.stderr.write(completed.stderr)
        sys.exit(completed.returncode)
    data = json.loads(completed.stdout)
    for snap in data.get("instanceSnapshots", []):
        if snap.get("fromInstanceName") != "nextcloud":
            continue
        name = snap.get("name") or ""
        if name == keep or snap.get("isFromAutoSnapshot") is not True:
            flag = snap.get("isFromAutoSnapshot")
            print("keep\t%s\t%s" % (name, flag))
        else:
            print("delete\t%s" % name)
    token = data.get("nextPageToken")
    if not token:
        break
PY
  then
    rm -f "$list"
    echo "Could not list instance snapshots." >&2
    exit 1
  fi
  while IFS=$'\t' read -r action name _; do
    [ -n "${action:-}" ] || continue
    if [ "$name" = "$KEEP_SNAPSHOT" ]; then
      echo "Leaving manual snapshot ${name}."
      continue
    fi
    if [ "$action" != "delete" ]; then
      echo "Leaving snapshot ${name} (not an automatic snapshot of ${INSTANCE})."
      continue
    fi
    if ! printf "%s" "$name" | grep -Eq '^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$'; then
      rm -f "$list"
      echo "Refusing snapshot name ${name}." >&2
      exit 1
    fi
    echo "Deleting automatic snapshot ${name}."
    set +e
    out=$(aws lightsail delete-instance-snapshot \
      --instance-snapshot-name "$name" \
      --region "$REGION" 2>&1)
    rc=$?
    set -e
    if [ "$rc" -ne 0 ] && ! not_found "$out"; then
      rm -f "$list"
      echo "$out" >&2
      exit "$rc"
    fi
  done <"$list"
  rm -f "$list"
}

delete_iam_user() {
  local user="$1" out rc attempt keys key policies policy groups group
  case "$user" in
    nextcloud-instance | nextcloud-db-backup-user) ;;
    *)
      echo "Refusing to delete IAM user ${user}." >&2
      exit 1
      ;;
  esac
  set +e
  out=$(aws iam get-user --user-name "$user" --query "User.UserName" --output text 2>&1)
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if not_found "$out"; then
      echo "IAM user ${user} is already gone."
      return 0
    fi
    echo "$out" >&2
    exit "$rc"
  fi
  if [ "$out" != "$user" ]; then
    echo "Refusing to delete IAM user ${out}." >&2
    exit 1
  fi
  echo "Deleting IAM user ${user}."
  set +e
  out=$(aws iam delete-login-profile --user-name "$user" 2>&1)
  rc=$?
  set -e
  if [ "$rc" -ne 0 ] && ! not_found "$out"; then
    echo "$out" >&2
    exit "$rc"
  fi
  keys=$(aws iam list-access-keys --user-name "$user" --query "AccessKeyMetadata[].AccessKeyId" --output text)
  if [ -n "$keys" ] && [ "$keys" != "None" ]; then
    for key in $keys; do
      aws iam delete-access-key --user-name "$user" --access-key-id "$key"
    done
  fi
  policies=$(aws iam list-user-policies --user-name "$user" --query "PolicyNames[]" --output text)
  if [ -n "$policies" ] && [ "$policies" != "None" ]; then
    for policy in $policies; do
      aws iam delete-user-policy --user-name "$user" --policy-name "$policy"
    done
  fi
  policies=$(aws iam list-attached-user-policies --user-name "$user" --query "AttachedPolicies[].PolicyArn" --output text)
  if [ -n "$policies" ] && [ "$policies" != "None" ]; then
    for policy in $policies; do
      aws iam detach-user-policy --user-name "$user" --policy-arn "$policy"
    done
  fi
  groups=$(aws iam list-groups-for-user --user-name "$user" --query "Groups[].GroupName" --output text)
  if [ -n "$groups" ] && [ "$groups" != "None" ]; then
    for group in $groups; do
      aws iam remove-user-from-group --user-name "$user" --group-name "$group"
    done
  fi
  for attempt in $(seq 1 10); do
    set +e
    out=$(aws iam delete-user --user-name "$user" 2>&1)
    rc=$?
    set -e
    if [ "$rc" -eq 0 ] || not_found "$out"; then
      echo "IAM user ${user} is gone."
      return 0
    fi
    if echo "$out" | grep -q "DeleteConflict" && [ "$attempt" -lt 10 ]; then
      echo "Attempt ${attempt}: ${user} still has credentials or policies."
      sleep 5
      continue
    fi
    echo "$out" >&2
    exit "$rc"
  done
}

delete_secret() {
  local name="$1" out rc
  case "$name" in
    nextcloud/runtime | nextcloud/images | nextcloud-db-backup-user-secret-key) ;;
    *)
      echo "Refusing to delete secret ${name}." >&2
      exit 1
      ;;
  esac
  set +e
  out=$(aws secretsmanager describe-secret \
    --secret-id "$name" \
    --region "$REGION" \
    --query "Name" \
    --output text 2>&1)
  rc=$?
  set -e
  if [ "$rc" -ne 0 ]; then
    if not_found "$out"; then
      echo "Secret ${name} is already gone."
      return 0
    fi
    echo "$out" >&2
    exit "$rc"
  fi
  if [ "$out" != "$name" ]; then
    echo "Refusing to delete secret ${out}." >&2
    exit 1
  fi
  echo "Deleting secret ${name}."
  aws secretsmanager delete-secret \
    --secret-id "$name" \
    --region "$REGION" \
    --force-delete-without-recovery
}

bucket_exists() {
  local out rc
  set +e
  out=$(aws s3api head-bucket --bucket "$BUCKET" --region "$REGION" 2>&1)
  rc=$?
  set -e
  if [ "$rc" -eq 0 ]; then
    return 0
  fi
  if not_found "$out"; then
    return 1
  fi
  echo "$out" >&2
  exit "$rc"
}

empty_and_delete_bucket() {
  local versioning
  if [ "$BUCKET" != "nextcloud-glacier-backups-thonbecker" ]; then
    echo "Refusing to delete bucket ${BUCKET}." >&2
    exit 1
  fi
  if ! bucket_exists; then
    echo "Bucket ${BUCKET} is already gone."
    return 0
  fi
  versioning=$(aws s3api get-bucket-versioning \
    --bucket "$BUCKET" \
    --region "$REGION" \
    --query "Status" \
    --output text)
  if [ "$versioning" != "None" ] && [ -n "$versioning" ]; then
    echo "Refusing to empty ${BUCKET}: versioning status is ${versioning}." >&2
    exit 1
  fi
  echo "Emptying ${BUCKET}. Deep Archive objects are deleted in place. Objects stored fewer than 180 days incur the early-deletion fee."
  python3 - "$BUCKET" "$REGION" <<'PY'
import json
import subprocess
import sys

bucket, region = sys.argv[1], sys.argv[2]
if bucket != "nextcloud-glacier-backups-thonbecker" or region != "us-east-1":
    sys.exit("refusing bucket or region")

def run(args):
    completed = subprocess.run(
        ["aws", "--region", region, "--output", "json", *args],
        check=False,
        text=True,
        capture_output=True,
    )
    if completed.returncode != 0:
        sys.stderr.write(completed.stderr)
        sys.exit(completed.returncode)
    if not completed.stdout.strip():
        return {}
    return json.loads(completed.stdout)

while True:
    page = run(["s3api", "list-objects-v2", "--bucket", bucket, "--max-keys", "1000"])
    contents = page.get("Contents") or []
    if not contents:
        break
    payload = {"Objects": [{"Key": obj["Key"]} for obj in contents], "Quiet": False}
    path = "/tmp/nextcloud-glacier-delete.json"
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle)
    try:
        result = run(
            [
                "s3api",
                "delete-objects",
                "--bucket",
                bucket,
                "--delete",
                "file:///tmp/nextcloud-glacier-delete.json",
            ]
        )
    finally:
        subprocess.run(["rm", "-f", path], check=False)
    errors = result.get("Errors") or []
    if errors:
        sys.stderr.write(json.dumps(errors) + "\n")
        sys.exit("object delete failed")
    print(f"deleted {len(contents)} objects", flush=True)

key_marker = None
upload_marker = None
while True:
    args = ["s3api", "list-multipart-uploads", "--bucket", bucket]
    if key_marker:
        args += ["--key-marker", key_marker]
    if upload_marker:
        args += ["--upload-id-marker", upload_marker]
    page = run(args)
    for upload in page.get("Uploads") or []:
        run(
            [
                "s3api",
                "abort-multipart-upload",
                "--bucket",
                bucket,
                "--key",
                upload["Key"],
                "--upload-id",
                upload["UploadId"],
            ]
        )
        print(f"aborted multipart upload {upload['Key']}", flush=True)
    if not page.get("IsTruncated"):
        break
    key_marker = page.get("NextKeyMarker")
    upload_marker = page.get("NextUploadIdMarker")
    if not key_marker:
        break
PY
  aws s3api delete-bucket --bucket "$BUCKET" --region "$REGION"
  echo "Deleted bucket ${BUCKET}."
}

echo "Retiring Nextcloud in ${ACCOUNT} / ${REGION}."

# Stacks first. Retain does not delete the resources. Cleanup below does,
# including on a re-run after the stacks are already gone.
for stack in "${STACKS[@]}"; do
  delete_cfn_stack "$stack"
done

keep_before=no
if snapshot_exists "$KEEP_SNAPSHOT"; then
  keep_before=yes
  echo "Manual snapshot ${KEEP_SNAPSHOT} is present and will be kept."
else
  echo "WARNING: manual snapshot ${KEEP_SNAPSHOT} was not found."
fi

detach_nextcloud_disks
delete_instance
release_static_ip
delete_auto_snapshots

if [ "$keep_before" = yes ]; then
  if snapshot_exists "$KEEP_SNAPSHOT"; then
    echo "Manual snapshot ${KEEP_SNAPSHOT} is still present."
  else
    echo "Manual snapshot ${KEEP_SNAPSHOT} disappeared. Stopping." >&2
    exit 1
  fi
fi

for user in "${USERS[@]}"; do
  delete_iam_user "$user"
done

for secret in "${SECRETS[@]}"; do
  delete_secret "$secret"
done

empty_and_delete_bucket

echo "Nextcloud retirement step finished."
