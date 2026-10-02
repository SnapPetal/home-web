# AGENTS.md

This file provides guidance to coding agents working in this repository.

## Project Overview

HomeWeb is an AWS CDK project written in TypeScript. The infrastructure code lives under `.infrastructure/`.

## Working Rules

- Run infrastructure commands from `.infrastructure/`.
- Use `pnpm` only. Do not use `npm install`, `npm update`, or any command that creates `package-lock.json`.
- Use Node.js 24 to match `.mise.toml` and CI.
- Prefer editing the TypeScript sources in `.infrastructure/lib/`, `.infrastructure/bin/`, and `.infrastructure/functions/`.
- Do not hand-edit generated `.js` and `.d.ts` files under `.infrastructure/lib/` unless there is a specific reason to update build artifacts.

## Commands

Run these from `.infrastructure/`:

```bash
pnpm install
pnpm build
pnpm watch
pnpm format
pnpm cdk

pnpm cdk synth
pnpm cdk diff
pnpm cdk deploy --all
pnpm cdk deploy StackName
```

There are no tests configured in this project.

Deployment is automated by GitHub Actions on pushes to `main` using `.github/workflows/deploy.yml`. The target AWS account is `664759038511` in `us-east-1`.

## AWS Credentials

Use the default AWS credential chain for local AWS and CDK access:

```bash
aws sts get-caller-identity
pnpm cdk deploy
aws cloudformation describe-stacks
```

## Architecture

The CDK app entry point is `.infrastructure/bin/homeweb.ts`. Stack definitions live in `.infrastructure/lib/`.

### Stack Dependencies

- `CdnWebStack -> IamStack`: `CdnWebStack` exports the processed-media bucket ARN. `IamStack` imports it to scope access for Bedrock, Polly, S3, MediaConvert, and SES. `IamStack` exposes the `homeweb-services-user` IAM user and creates the `personalweb/admin-credentials` secret for the PersonalWeb runtime.
- `IamStack -> S3VectorsStack`: `S3VectorsStack` grants the PersonalWeb service user vector-store management access and creates the separate `cloudflare-s3v-explorer` IAM user with scoped read/query/delete-vector access. Its generated credentials are retained in the `cloudflare/s3v-explorer/credentials` Secrets Manager secret for controlled handoff to the Cloudflare Worker.
- `NextcloudMonitoringStack -> NetdataStack`: `NextcloudMonitoringStack` creates and exposes the shared operations SNS topic. `NetdataStack` receives that topic and grants the `netdata-sns-user` permission to publish alarms to it.

### Independent Stacks

- `NextcloudMonitoringStack`: Node.js 22.x Lambda in `.infrastructure/functions/nextcloud-monitor/index.ts`, triggered every hour to check Lightsail health, perform auto-recovery, and send SNS alerts to the shared `Operations Alerts` topic.
- `NetdataStack`: IAM user plus Secrets Manager secret for Netdata SNS publishing.
- `EnteStack`: Retained S3 bucket `ente-photos-thonbecker` and IAM user `ente-s3-user`. Museum (`photos-api.thonbecker.biz`) runs on Lightsail container service `ente` (Micro: 0.25 vCPU, 1 GB, scale 1). The photos web app (`photos.thonbecker.biz`) is a static export on bucket `ente-photos-web-thonbecker` and CloudFront. Image and deploy script live in `.infrastructure/ente/`.
- `DbBackupStack`: Deep Archive backup bucket (`nextcloud-glacier-backups-thonbecker`, 190-day expiration) for the Lightsail server's `backup-to-glacier.sh`, plus a dedicated IAM user for backup scripts.
- `SearxngStack`: Lightsail container service `searxng` (Nano: 0.25 vCPU, 512 MB, scale 1) for SearXNG at `search.thonbecker.biz`. The image and settings live in `.infrastructure/searxng/`. Limiter and Valkey are off because Cloudflare Access already restricts the site.
- `VaultwardenStack`: Lightsail container service `vaultwarden` (Nano: 0.25 vCPU, 512 MB, scale 1) at `vault.thonbecker.biz`. Database `vaultwarden` on the existing Lightsail Postgres `personal-database`. Attachments, Sends, and the RSA key are in S3 bucket `vaultwarden-data-thonbecker`. Deploy script: `.infrastructure/vaultwarden/deploy.sh`.

### Patterns

- Prefer CDK cross-stack outputs/imports for stack integration.
- Use IAM users with access keys for external services that need long-lived credentials.
- Rotate the Cloudflare explorer access key by creating the replacement key, updating the Cloudflare Worker secrets, verifying access, then disabling and deleting the old key.
- Use IAM roles for AWS-managed workloads such as Lambda.

### SearXNG image and deployment

`CfnContainer` creates the Lightsail service (Nano, scale 1), the Lightsail certificate, the `searxng/secret` secret, and the private ECR repository `searxng`. It does not set `containerServiceDeployment` or `publicDomainNames`.

The container service registry (`aws lightsail push-container-image`) needs the `lightsailctl` plugin, which GitHub-hosted runners do not have. CI instead builds `linux/amd64` (Lightsail container services are x86_64) and pushes to the private ECR repository. The container service pulls that image with the Lightsail ECR image-puller role granted on the repository.

`.github/workflows/deploy.yml` runs `.infrastructure/searxng/deploy.sh` after `cdk deploy`:

1. Build and push `${repository}:${GITHUB_SHA}`.
2. Read `SEARXNG_SECRET` from Secrets Manager. It is not in git. The script passes it to `create-container-service-deployment`.
3. Publish a public endpoint on container port 8080 with health check `/healthz`.
4. When the Lightsail certificate is `ISSUED`, attach `search.thonbecker.biz`.

Lightsail stores container environment variables in plaintext. `get-container-services` returns `SEARXNG_SECRET`, and `CreateContainerServiceDeployment` records it in CloudTrail. The secret stays out of the CloudFormation template and out of git, which is as far as Lightsail container services can isolate it. The secret's removal policy is `RETAIN`, so deleting the stack leaves `searxng/secret` behind and a recreate must import or delete that secret first.

The upstream image declares a volume at `/etc/searxng`, so `settings.yml` is copied to `/opt/searxng/settings.yml` and selected with `SEARXNG_SETTINGS_PATH`. Do not set `SEARXNG_VALKEY_URL`. Dependabot's docker ecosystem tracks the pinned `searxng/searxng` tag.

### Ente museum and photos web

Museum is Lightsail container service `ente` (Micro, scale 1). The image is `.infrastructure/ente/` (pinned `ghcr.io/ente/server`). Lightsail cannot mount `museum.yaml`, so the entrypoint writes `/museum.yaml` from `ENTE_MUSEUM_YAML_B64`. `.infrastructure/ente/deploy.sh` builds that YAML from `ente/runtime` and the existing `ente-s3-user-secret-key`, then calls `create-container-service-deployment`. Health check path is `/ping` on port 8080.

`ente/runtime` is created with `REPLACE_ME` placeholders. Fill it from the current server `.env` (`ENTE_POSTGRES_*`, `ENTE_JWT_SECRET`, `ENTE_KEY_ENCRYPTION`, `ENTE_KEY_HASH`, `ENTE_SMTP_*`) before the container can roll. Do not generate new JWT, encryption, or hash keys. The deploy script exits if those placeholders or Ente's public sample keys are still present. `GenerateSecretString` is applied only when the secret is created, so a later stack update does not overwrite the filled values. The secret's removal policy is `RETAIN`.

The container uses the existing Lightsail Postgres `personal-database`, database `ente_db`, `sslmode: require`. AWS's container-to-database guide connects with the database endpoint in the same Region and does not enable public mode. Leave public mode off. S3 stays on the existing bucket `ente-photos-thonbecker` (three datacenter aliases, same bucket). The bucket logical ID `EntePhotosBucket` must not change.

The photos site is the static `/out/photos` export from the pinned `ghcr.io/ente/web` image, not a second container. Deploy publishes it to `ente-photos-web-thonbecker` and invalidates the CloudFront distribution. A viewer-request function appends `.html` or `index.html` the way the upstream nginx `try_files` does. The GitHub deploy role can write that web bucket only. It cannot delete objects in the photos bucket.

`photos.thonbecker.biz` is validated with an ACM certificate in us-east-1. There is no Route53 record for that name. The first deploy waits until the DNS-only ACM validation CNAME is in Cloudflare. The Lightsail certificate for `photos-api.thonbecker.biz` is attached by the deploy script only after it is `ISSUED`.

Lightsail stores `ENTE_MUSEUM_YAML_B64` in plaintext, the same constraint as `SEARXNG_SECRET`. Dependabot's docker ecosystem tracks both pinned images.

### Vaultwarden

Vaultwarden is Lightsail container service `vaultwarden` (Nano, scale 1). There is no persistent disk, so nothing important stays in `/data`.

The published `vaultwarden/server:1.37.3` image is compiled with `sqlite,mysql,postgresql` only. `.infrastructure/vaultwarden/deploy.sh` clones that tag and builds `docker/Dockerfile.debian` with `--build-arg DB=sqlite,mysql,postgresql,s3`. The image tag is `1.37.3-s3`. Later deploys reuse it. Bump `CONFIG.vaultwarden.version` to compile again.

`DATABASE_URL` points at database `vaultwarden` on Lightsail Postgres `personal-database` with `sslmode=require`. The same container-to-database path as Ente: same Region, database endpoint, public mode stays off. `DATA_FOLDER`, `ATTACHMENTS_FOLDER`, and `SENDS_FOLDER` are `s3://` URLs. `TMP_FOLDER` and `TEMPLATES_FOLDER` are local paths under `/tmp` because OpenDAL cannot store those. The RSA key uses the S3 data prefix. The icon cache is disposable.

`vaultwarden/runtime` starts with `REPLACE_ME` and `cutoverReady=no`. The deploy script exits before it rolls a container until `cutoverReady` is `yes` and the admin token is the existing Argon2 PHC string. Do not generate a new admin token. Lightsail stores `DATABASE_URL`, `ADMIN_TOKEN`, and the S3 secret in plaintext. Both secrets are `RETAIN`.

`nextcloud-db-backup-user` can `GetObject` this bucket so `backup-to-glacier.sh` can archive the files after they leave the server. The script itself still lives in nextcloud-aws and must grow a `pg_dump` of database `vaultwarden` in the same maintenance window. Until that edit, a stopped `vaultwarden` container makes the script skip the vault.

The Cloudflare WAF rule on `vault.thonbecker.biz/admin` stays in front of the proxied CNAME. The default `*.cs.amazonlightsail.com` URL does not pass through that rule.
