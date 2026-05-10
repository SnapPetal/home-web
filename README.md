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
aws-vault exec thonbecker --no-session -- aws secretsmanager put-secret-value \
  --secret-id personalweb/openai-api-key \
  --secret-string "$PERSONAL_OPENAI_API_KEY" \
  --region us-east-1
```

The PersonalWeb container still reads `PERSONAL_OPENAI_API_KEY`; the secret is the production source of truth.
