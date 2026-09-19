# HomeWeb

AWS CDK infrastructure for the HomeWeb and PersonalWeb services.

## Operations Alerts

The `nextcloud-monitoring-stack` owns the shared SNS alert topic. Its display name is `Operations Alerts`, and it has a confirmed email subscription to `thon.becker@gmail.com`.

Current publishers include:

- Nextcloud monitoring Lambda
- Netdata via `netdata-sns-user`
- Faith Home Aplos sync CloudWatch alarm

The topic also allows AWS Budgets to publish, so billing notifications can be moved to the same alert channel.

## PersonalWeb Booking Administrator

The `iam-stack` creates `personalweb/admin-credentials` with a generated password and grants the PersonalWeb service user permission to read it. The `nextcloud-aws` deployment synchronizes its JSON `username` and `password` fields into the container environment as `PERSONAL_ADMIN_USERNAME` and `PERSONAL_ADMIN_PASSWORD`.

PersonalWeb no longer uses Cognito. Retire the old stack and its retained user pool with:

```bash
CONFIRM_DELETE_COGNITO=yes ./scripts/retire-cognito.sh
```

## Cloudflare S3V Explorer credentials

The `s3-vectors-stack` creates a dedicated `cloudflare-s3v-explorer` IAM user for the Cloudflare-hosted vector explorer. It is limited to the `thonbecker-vectors` bucket and can read, query, and delete individual vectors; it cannot create indexes, write vectors, or list other vector buckets.

Its generated credentials are retained in the Secrets Manager secret `cloudflare/s3v-explorer/credentials`. Copy them into the Cloudflare Worker secrets only through a controlled local operation. After rotating the Worker secrets and verifying the explorer, disable and delete the previous IAM access key.
