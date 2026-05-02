# HomeWeb

AWS CDK infrastructure for the HomeWeb and PersonalWeb services.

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
