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
- `VaultwardenStack`: Lightsail instance `vaultwarden` (Ubuntu 24.04, `micro_3_0`: 2 vCPU, 1 GB, 40 GB SSD) at `vault.thonbecker.biz`. Official image `vaultwarden/server:1.37.3`. Database `vaultwarden` on the existing Lightsail Postgres `personal-database`. Attachments, Sends, the icon cache, and the RSA key stay on `/vw-data`. Launch script: `.infrastructure/vaultwarden/user-data.sh`.
- `NextcloudStack`: Lightsail instance `nextcloud` (Ubuntu 24.04, `medium_3_0`: 2 vCPU, 4 GB, 80 GB SSD) at `cloud.thonbecker.biz`. Official image `nextcloud:35.0.1-apache`, with Valkey and ClamAV on the same instance. Database `nextcloud` on the existing Lightsail Postgres `personal-database`. Files stay on `/nc`. Launch script: `.infrastructure/nextcloud/user-data.sh`.
- `PersonalSiteStack`: Phase 2. Static site and Godot export on bucket `personal-site-thonbecker` and CloudFront for `thonbecker.biz` and `www.thonbecker.biz`. Spring Boot runs as a systemd service on Lightsail instance `personal-web` (Ubuntu 24.04, `small_3_0`, Temurin 25, no container) for `app.thonbecker.biz` and `booking.thonbecker.biz`. Database `dbmaster` on `personal-database`. Launch script: `.infrastructure/personal-site/user-data.sh`.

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

Vaultwarden is Lightsail instance `vaultwarden` (Ubuntu 24.04, bundle `micro_3_0`, 1 GB). It runs the official `vaultwarden/server:1.37.3` image. There is no custom build and no S3 data bucket.

The instance has a static IP and automatic snapshots at 08:00 UTC. Lightsail keeps the 7 most recent daily snapshots. Ports 80 and 443 accept Cloudflare's published ranges only. Port 22 accepts the `lightsail-connect` alias only, which is the Lightsail browser SSH client. Do not enable ufw on the instance.

`DATABASE_URL` points at database `vaultwarden` on Lightsail Postgres `personal-database` with `sslmode=require`. Same Region, database endpoint, public mode stays off. `DATA_FOLDER` is `/data` inside the container, mounted from `/vw-data` on the instance. That directory holds attachments, Sends, the icon cache, and `rsa_key.pem`.

`.infrastructure/vaultwarden/user-data.sh` runs on first boot only. A later change to that script does not re-execute and does not replace the instance. It installs Docker and nginx and enables `vaultwarden-apply.timer`. The timer reads `vaultwarden/runtime` with IAM user `vaultwarden-instance`, which can call `GetSecretValue` on that secret and nothing else. The reader's access key is written into the launch script by CloudFormation. It is not in git. Anyone who can read the instance launch script can read the runtime secret. The admin token, database password, SMTP password, and Origin CA key stay in Secrets Manager.

`vaultwarden/runtime` starts with `REPLACE_ME` and `cutoverReady=no`. The apply script does not start Vaultwarden until `cutoverReady` is `yes`, the admin token is the existing Argon2 PHC string, the Origin CA material is PEM, and `/vw-data/rsa_key.pem` is already on disk. Do not generate a new admin token or a new RSA key. `GenerateSecretString` is applied only when the secret is created. The secret, instance, static IP, and reader user are `RETAIN`.

TLS is a Cloudflare Origin CA certificate, terminated by nginx, with the hostname proxied in Full (strict). Create the certificate in the Cloudflare dashboard for `vault.thonbecker.biz` and store the PEM pair in `originCert` and `originKey`. The certificate is not publicly trusted. The firewall only allows Cloudflare to connect, and Full (strict) accepts Origin CA certificates.

The Nextcloud instance cron `pg_dump`s database `vaultwarden` once those fields in `nextcloud/runtime` are filled. Attachments and Sends are not in that archive. They rely on the automatic snapshots.

The Cloudflare WAF rule on `vault.thonbecker.biz/admin` stays on the proxied hostname. The static IP is not reachable from the public internet on 80 or 443.

### Nextcloud

Nextcloud is Lightsail instance `nextcloud` (Ubuntu 24.04, bundle `medium_3_0`, 4 GB, 80 GB). It runs the official `nextcloud:35.0.1-apache` image, plus `valkey/valkey:8-alpine`, `clamav/clamav:1.4`, and a second container using `/cron.sh`. `notify_push` runs from the rsynced `custom_apps` binary when that binary is present. The old host has no Collabora, OnlyOffice, or imaginary service. The custom image's ffmpeg, ghostscript, and imagemagick packages are not in the official image.

The instance has a static IP and automatic snapshots at 08:00 UTC. Lightsail keeps the 7 most recent daily snapshots. Ports 80 and 443 accept Cloudflare's published ranges only. Port 22 accepts the `lightsail-connect` alias only. Do not enable ufw.

The database stays `nextcloud` on Lightsail Postgres `personal-database`. Public mode stays off. `/nc/data` is the Nextcloud data directory. `/nc/cloud-storage` is the local external storage mount at `/var/www/cloud-storage`. `/nc/config/config.php` is the copied config. Valkey data is `/nc/valkey`.

`.infrastructure/nextcloud/user-data.sh` runs on first boot only. Lightsail runs user data with `/bin/sh` and caps it at 16 KB, so CloudFormation writes a gzipped bash script to disk, runs it with bash, and shreds it. Ubuntu 24.04 has no `awscli` package; the script installs the `aws-cli` snap and links it into `/usr/local/bin`. A later change does not re-execute and does not replace the instance. If `/dev/xvdf` exists on that first boot and has no filesystem, the script formats it and mounts it at `/nc`. `.infrastructure/nextcloud/check-disk.sh` reports the payload size and fails when it will not fit in the 64 GiB budget on the 80 GB system disk.

`nextcloud/runtime` starts with `REPLACE_ME` and `cutoverReady=no`. The apply script does not start Nextcloud until `cutoverReady` is `yes`, the Origin CA material is PEM, `/nc/config/config.php` is present, and `/nc/data` is not empty. IAM user `nextcloud-instance` can read that secret and `nextcloud-db-backup-user-secret-key`, and nothing else. The reader's access key is written into the launch script by CloudFormation. It is not in git. Anyone who can read the launch script can read both secrets.

After the containers are up, the apply script sets `overwritehost`, `overwriteprotocol`, `overwrite.cli.url`, and `trusted_domains` to `cloud.thonbecker.biz`. `trusted_proxies` stays the Docker ranges (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) because nginx on this host is the proxy Nextcloud sees. nginx restores the visitor address from `CF-Connecting-IP`. It runs `occ maintenance:repair` once and `occ background:cron`. It does not run `files:scan`. It tries `notify_push:setup` until that succeeds.

The Glacier job moves onto this instance. Cron is Mon–Sat 02:00 `daily` and Sunday 01:00 `full`, matching the old crontab. `daily` dumps `nextcloud`, `ente_db`, and `vaultwarden` with `postgres:18-alpine` and uploads to `nextcloud-glacier-backups-thonbecker`. `full` adds `/nc/data`, `/nc/cloud-storage`, and `/nc/config` under maintenance mode. A database whose secret fields are still `REPLACE_ME` is skipped with a warning. Nextcloud's own dump is required. Remove the old server's backup crontab in the same window so the two jobs do not both toggle maintenance mode.

The hourly health lambda still watches `selfhosted-stack`. Do not point it at `nextcloud` until that old instance is stopped. The Cloudflare WAF rule on `cloud.thonbecker.biz/login` stays on the proxied hostname.

### Personal site (phase 2)

`thonbecker.biz` and `www.thonbecker.biz` are the static site plus the Godot web export on bucket `personal-site-thonbecker` and CloudFront. A viewer-request function appends `index.html` or `.html`, and redirects `/tankgame` to `/tankgame/`. The certificate is ACM in us-east-1. There is no Route53 record. The first deploy waits until the DNS-only validation CNAMEs are in Cloudflare. Do not point DNS at the distribution in this phase.

`app.thonbecker.biz` and `booking.thonbecker.biz` are Lightsail instance `personal-web` (Ubuntu 24.04, bundle `small_3_0`, 2 GB). It runs the Spring Boot jar with Temurin 25 under systemd. There is no container and no custom JDK build. Nginx terminates a Cloudflare Origin CA certificate and proxies to `127.0.0.1:8080`. `app` redirects `/` to the apex and proxies everything else, including WebSockets. `booking` proxies only booking and shared asset paths. Ports 80 and 443 accept Cloudflare ranges only. Port 22 accepts `lightsail-connect` only. Do not enable ufw. Do not point those names at the static IP until the phase 3 cutover.

The database stays `dbmaster` on Lightsail Postgres `personal-database`. Public mode stays off. The apply script sets `SPRING_DATASOURCE_URL` with `sslmode=require`. The jar is not on the instance disk until CI uploads it to `personal-site-releases-thonbecker`. The timer pulls that object. Before it replaces the running jar it copies the current file to `/opt/personal-web/personal-web.jar.previous`. It then restarts `personal-web`. A health failure does not restore the previous jar. Port 22 is not open to GitHub Actions, so the deploy does not SSH.

Manual rollback of a bad jar: `systemctl stop personal-web-apply.timer`, copy `personal-web.jar.previous` over `personal-web.jar`, and `systemctl restart personal-web`. Leave the timer stopped until the release bucket again holds the jar you want. The next timer tick downloads the current S3 object and installs it again. Leave `cutoverReady=no` until the cutover window so this instance does not write `dbmaster` while the old server is still serving.

`.infrastructure/personal-site/user-data.sh` runs on first boot only. Lightsail runs user data with `/bin/sh`, so the stack writes the script and runs it with bash, then shreds it. Ubuntu 24.04 has no `awscli` package; the script installs the `aws-cli` snap.

`personal-web/runtime` starts with `REPLACE_ME` and `cutoverReady=no`. The timer does not start Spring Boot until `cutoverReady` is `yes`, the Origin CA material is PEM, the required secret fields are set, and the jar is on disk. IAM user `personal-web-instance` can read that secret and the release bucket, and nothing else. The reader's access key is written into the launch script. It is not in git.

The GitHub role `GitHubActionsPersonalWebProdDeploy` keeps its ECR Public permissions and can also publish the web bucket, upload the jar, and invalidate this distribution. The hourly health lambda still watches `selfhosted-stack`. `e.thonbecker.biz` stays the PostHog proxy and is not part of this stack.
