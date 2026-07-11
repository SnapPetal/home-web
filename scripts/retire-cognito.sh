#!/usr/bin/env bash
set -euo pipefail

if [[ "${CONFIRM_DELETE_COGNITO:-}" != "yes" ]]; then
  echo "Set CONFIRM_DELETE_COGNITO=yes to permanently delete cognito-stack and its retained user pool." >&2
  exit 1
fi

AWS_REGION="${AWS_REGION:-us-east-1}"
STACK_NAME="${COGNITO_STACK_NAME:-cognito-stack}"

user_pool_id="$(aws cloudformation describe-stacks \
  --stack-name "$STACK_NAME" \
  --region "$AWS_REGION" \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue | [0]" \
  --output text)"

if [[ -z "$user_pool_id" || "$user_pool_id" == "None" ]]; then
  echo "Could not find the Cognito user pool ID in $STACK_NAME." >&2
  exit 1
fi

aws cloudformation delete-stack --stack-name "$STACK_NAME" --region "$AWS_REGION"
aws cloudformation wait stack-delete-complete --stack-name "$STACK_NAME" --region "$AWS_REGION"
aws cognito-idp delete-user-pool --user-pool-id "$user_pool_id" --region "$AWS_REGION"

echo "Deleted $STACK_NAME and retained Cognito user pool $user_pool_id"
