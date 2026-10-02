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

## SearXNG

`searxng-stack` runs SearXNG on a Lightsail container service named `searxng` (Nano, scale 1: 0.25 vCPU, 512 MB, $7/month). The public endpoint forwards HTTPS to container port 8080 and health-checks `/healthz`. The hostname is `search.thonbecker.biz`, with a Lightsail-managed certificate. Cloudflare Access app `search` stays in front of the site, so the limiter and Valkey are off.

The container image is `.infrastructure/searxng/` (pinned `searxng/searxng` tag, `settings.yml` baked in). Lightsail container services are x86_64, so the deploy builds `--platform linux/amd64` and pushes to the private ECR repository `searxng`. GitHub-hosted runners do not include `lightsailctl`, which `aws lightsail push-container-image` requires, so the workflow does not push to the container service's own registry.

`cdk deploy` creates the service, certificate, ECR repository, and the Secrets Manager secret `searxng/secret`. `.infrastructure/searxng/deploy.sh` then pushes the image and calls `create-container-service-deployment`. `SEARXNG_SECRET` is not in git. Lightsail keeps container environment variables in plaintext in the deployment configuration (`get-container-services` and CloudTrail can both show it).

The certificate has to exist before its validation CNAME can be created, and the domain cannot be attached until the certificate is `ISSUED`. The first deploy prints the validation records and leaves the default `*.cs.amazonlightsail.com` URL in the `ServiceUrl` stack output. After the DNS-only validation CNAME is in Cloudflare, the next deploy attaches `search.thonbecker.biz`. Point the proxied `search` CNAME at the service hostname (no scheme, no trailing slash) only after that attachment, with SSL mode Full (strict).
