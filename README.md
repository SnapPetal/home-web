# HomeWeb

AWS CDK infrastructure for the HomeWeb and PersonalWeb services.

## Operations Alerts

The `nextcloud-monitoring-stack` owns the shared SNS alert topic. Its display name is `Operations Alerts`, and it has a confirmed email subscription to `thon.becker@gmail.com`.

Current publishers include:

- Nextcloud monitoring Lambda
- Netdata via `netdata-sns-user`
- Faith Home Aplos sync CloudWatch alarm

The topic also allows AWS Budgets to publish, so billing notifications can be moved to the same alert channel.

## PersonalWeb OpenAI Secret

The `iam-stack` creates a Secrets Manager secret named `personalweb/openai-api-key`.
After GitHub deploys the CDK update, set the real key value without committing it:

```bash
aws secretsmanager put-secret-value \
  --secret-id personalweb/openai-api-key \
  --secret-string "$PERSONAL_OPENAI_API_KEY" \
  --region us-east-1
```

The PersonalWeb container still reads `PERSONAL_OPENAI_API_KEY`; the secret is the production source of truth.

## PersonalWeb Booking Administrator

The `iam-stack` creates `personalweb/admin-credentials` with a generated password and grants the PersonalWeb service user permission to read it. The `nextcloud-aws` deployment synchronizes its JSON `username` and `password` fields into the container environment as `PERSONAL_ADMIN_USERNAME` and `PERSONAL_ADMIN_PASSWORD`.

PersonalWeb no longer uses Cognito. Retire the old stack and its retained user pool with:

```bash
CONFIRM_DELETE_COGNITO=yes ./scripts/retire-cognito.sh
```
