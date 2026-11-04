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

- `CdnWebStack -> IamStack`: `CdnWebStack` exports the processed-media bucket ARN. `IamStack` imports it to scope access for Bedrock, Polly, S3, MediaConvert, and SES. `IamStack` exposes the `homeweb-services-user` IAM user for the PersonalWeb runtime.
- `IamStack -> S3VectorsStack`: `S3VectorsStack` grants the PersonalWeb service user vector-store management access and creates the separate `cloudflare-s3v-explorer` IAM user with scoped read/query/delete-vector access. Its generated credentials are retained in the `cloudflare/s3v-explorer/credentials` Secrets Manager secret for controlled handoff to the Cloudflare Worker.
- `VaultwardenStack`, `OnlyofficeStack`, `OpencloudStack`, `MailcowStack`, `PersonalSiteStack`, and `HomeassistantStack` -> `SsmStack`: those instances read their own `ssm/activation/<instance>` secret and the shared `ssm/register-script` secret. The secret names are in `CONFIG`. There is no cross-stack export.
- The hourly Lightsail recovery Lambda and the Operations Alerts SNS topic lived in `nextcloud-monitoring-stack` (export `homeweb:OperationsAlertsTopicArn`). Health checks stay on the status page. The deploy workflow deletes that stack after `organization-stack` stops importing the export. Before the delete, AWS Budgets notifications other than Personal Budget are switched to a direct email to `thon.becker@gmail.com`. Personal Budget is `budget-stack`: $135 a month, with ACTUAL email alerts at 60% and 100%. That stack does not use `AWS::Budgets::Budget`, because CloudFormation replaces the budget when its notifications change and this budget already exists. Do not recreate the topic or the Lambda.

### Independent Stacks

The retired Server Bot stack is no longer in the CDK app. Its existing account and stack remain deployed pending separate cleanup. Keep the explicit `exportValue` calls in the app while that stack imports them. Do not delete service instances as part of the bot cleanup.

- `SsmStack`: Standard-tier SSM hybrid role `homeweb-ssm-hybrid` (trust `ssm.amazonaws.com`, `AmazonSSMManagedInstanceCore`), empty secrets `ssm/activation/<instance>` for `personal-web`, `opencloud`, `onlyoffice`, `vaultwarden`, `mailcow`, and `homeassistant`, and `ssm/register-script` holding `.infrastructure/ssm/register-ssm-hybrid.sh`. Activation codes are written by `.infrastructure/ssm/create-activations.sh` and are not in git. The script secret is the repo file, not a code; user data copies it because Mailcow's launch script is at the 16 KB cap. The registration script does not open ports and does not change the Mailcow firewall or mail ports. Do not enable Session Manager. User data does not re-run, so an existing host needs the one paste in `.infrastructure/ssm/README.md`. `homeassistant` retries that script from a timer until the activation secret is filled, so a new instance does not need the paste. The same stack owns maintenance window `homeweb-weekly-ubuntu-2404` (Sunday 04:15 America/Chicago, one tagged host at a time) and command document `Homeweb-Ubuntu2404SecurityPatch`. The document runs `.infrastructure/ssm/weekly-security-patch.sh`: Ubuntu 24.04 security updates only, reboot only when `/var/run/reboot-required` exists. It does not change the release. Stdout goes to bucket `homeweb-ssm-patch-logs-thonbecker` under `weekly/`, SSE-S3, 14-day expiration. There is no CloudWatch log group. See the nightly section for how this sits next to unattended-upgrades.
- `PersonalDatabaseStack`: Imported Lightsail Postgres `personal-database` (`postgres_18`, bundle `micro_2_0`, `us-east-1a`). `DeletionPolicy` and `UpdateReplacePolicy` are `Retain`, the stack has termination protection, and the deploy workflow denies replace and delete of logical ID `Database`. Do not remove those. The master password is not in the template. Do not rename logical ID `Database`.
- `EnteStack`: Retained S3 bucket `ente-photos-thonbecker` and IAM user `ente-s3-user`. Museum (`photos-api.thonbecker.biz`) runs on Lightsail container service `ente` (Micro: 0.25 vCPU, 1 GB, scale 1). The photos web app (`photos.thonbecker.biz`) is a static export on bucket `ente-photos-web-thonbecker` and CloudFront. Image and deploy script live in `.infrastructure/ente/`.
- `SearxngStack`: Lightsail container service `searxng` (Nano: 0.25 vCPU, 512 MB, scale 1) for SearXNG at `search.thonbecker.biz`. The image and settings live in `.infrastructure/searxng/`. A `cloudflared` container on that service runs remotely managed tunnel `searxng` once `searxng/cloudflare-tunnel` has a token. `searxng/tunnel-serving` stays `no` until DNS is on that tunnel; the deploy then omits the public endpoint. Power stays Nano. cloudflared adds about 30–50 MB on top of SearXNG. Limiter and Valkey are off because Cloudflare Access already restricts the site.
- `VaultwardenStack`: Lightsail instance `vaultwarden` (Ubuntu 24.04, `micro_3_0`: 2 vCPU, 1 GB, 40 GB SSD) at `vault.thonbecker.biz`. Official image pin: `.infrastructure/images/vaultwarden/Dockerfile`. Database `vaultwarden` on the Lightsail Postgres `personal-database`. Attachments, Sends, the icon cache, and the RSA key stay on `/vw-data`. Launch script: `.infrastructure/vaultwarden/user-data.sh`.
- `OpencloudStack`: separate Lightsail instance `opencloud` (Ubuntu 24.04, `small_3_0`: 2 vCPU, 2 GB, 60 GB SSD) at `files.thonbecker.biz`. Stable image pin `.infrastructure/images/opencloud/Dockerfile` (`opencloudeu/opencloud`, not rolling) plus Radicale. File contents use the decomposeds3 driver in bucket `opencloud-files-thonbecker`. Metadata stays on `/oc`. Launch script: `.infrastructure/opencloud/user-data.sh`. Euro Office collaboration is written by `opencloud-apply`; that script change does not replace the instance.
- `OnlyofficeStack`: Lightsail instance `onlyoffice` (Ubuntu 24.04, `small_3_0`: 2 vCPU, 2 GB, 60 GB SSD, 2 GB swap) at `office.thonbecker.biz`. Image pin `.infrastructure/images/onlyoffice/Dockerfile` (`ghcr.io/euro-office/documentserver`). nginx proxies to the container with WebSocket upgrade. `jwtSecret` in `onlyoffice/runtime` is shared with OpenCloud. Launch script: `.infrastructure/onlyoffice/user-data.sh`. DNS is not created in code. This stack does not replace the OpenCloud instance.
- `MailcowStack`: separate Lightsail instance `mailcow` (Ubuntu 24.04, `large_3_0`: 2 vCPU, 8 GB, 160 GB SSD) at `mail.thonbecker.biz` for `thon@thonbecker.biz` and `wendy@thonbecker.biz`, plus the aliases `bookings@thonbecker.biz` and `tlsrpt@thonbecker.biz`, both delivered to `thon@thonbecker.biz`. `mail.thonbecker.biz` is the SMTP hostname. The SES identity of that same name is left alone. Inbound mail hits this host. All outbound mail relays through SES. DNS is not created in code; see `.infrastructure/mailcow/README.md`. Launch script: `.infrastructure/mailcow/user-data.sh`. The IMAP MCP server in `mailcow-mcp/` runs as a container on this host at `mcp-mail.thonbecker.biz` (Cloudflare proxied, Origin CA, Access Managed OAuth). The MCP server verifies the Access assertion signature, issuer, application audience, and explicit email allowlist. `/etc/mailcow-mcp/access.json` holds the non-secret settings for the installed apply script. `MAILCOW_MCP_OAUTH_READY=yes` gates both publication of the OAuth-only image and removal of legacy token resources/read permission from CDK; until that flag is set the deployed legacy resources stay in place. The old token secret is retained but unused after cutover. `mailcow/mcp-app-password` is not rotated. User data does not install the container. The running host needs `.infrastructure/mailcow/install-mcp.sh` once. `mailcow-hardening.timer` adds the low-false-positive Sanesecurity databases Mailcow does not already rsync, the `tlsrpt@` alias, and the MTA-STS testing policy. The running host needs `.infrastructure/mailcow/install-hardening.sh` once. Lightsail ports 143 and 4190 stay closed. PTR is not a CloudFormation property. DNS is not created in code. Do not replace the instance.
- `HomeassistantStack`: Lightsail instance `homeassistant` (Ubuntu 24.04, `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month, 1 GB swap) at `ha.thonbecker.biz`. Official stable image pin `.infrastructure/images/homeassistant/Dockerfile` (`ghcr.io/home-assistant/home-assistant`, not beta, dev, or rc). Config stays on `/ha/config`, covered by automatic snapshots. No static IP. Public firewall is SSH (`lightsail-connect`) only. cloudflared on the host reads `homeassistant/cloudflare-tunnel` and stays stopped until that token is real. Do not put an `http` block in `configuration.yaml`. Home Assistant 2026.10 ignores it and 2027.2.0 will stop loading it. `homeassistant-http-proxy.py` removes that block and writes trusted proxies into `.storage/http`. Launch script: `.infrastructure/homeassistant/user-data.sh`. The running host picks up that script from `.infrastructure/homeassistant/ensure-http-proxy.sh` because user data does not re-run. DNS is not created in code. The tunnel script is `.infrastructure/homeassistant/create-tunnel.sh` and does not change DNS.
- `PersonalSiteStack`: Static site and Godot export on bucket `personal-site-thonbecker` and CloudFront for `thonbecker.biz` and `www.thonbecker.biz`. Spring Boot runs as a systemd service on Lightsail instance `personal-web` (Ubuntu 24.04, `small_3_0`, Temurin 25, no container) for `app.thonbecker.biz` and `booking.thonbecker.biz`. Those two names are published by a remotely managed Cloudflare Tunnel whose connector runs on this instance. `search.thonbecker.biz` stays on that tunnel until its CNAME points at the SearXNG tunnel; remove that ingress only after `searxng/tunnel-serving` is `yes`. `thonbecker.biz` and `www` stay on CloudFront. The static IP `personal-web-ip` stays until `personal-web/tunnel-serving` is `serving=yes`; the deploy workflow then releases it and closes public 80/443. Database `dbmaster` on `personal-database`. Launch script: `.infrastructure/personal-site/user-data.sh`. The running host needs `.infrastructure/personal-site/install-cloudflared.sh` once.

### Patterns

- Prefer CDK cross-stack outputs/imports for stack integration.
- Use IAM users with access keys for external services that need long-lived credentials.
- Rotate the Cloudflare explorer access key by creating the replacement key, updating the Cloudflare Worker secrets, verifying access, then disabling and deleting the old key.
- Use IAM roles for AWS-managed workloads such as Lambda.

### Nightly OS maintenance

`vaultwarden`, `personal-web`, `opencloud`, `onlyoffice`, `mailcow`, and `homeassistant` are Ubuntu 24.04 Lightsail instances. First boot installs `unattended-upgrades` and `apt-listchanges` and allows only `${distro_id}:${distro_codename}-security`. `${distro_codename}-updates` and backports stay off. Lightsail Ubuntu comes up in UTC. User data sets the host timezone to `America/Chicago` so the reboot clock is local. `unattended-upgrades` sets `Automatic-Reboot` and reboots only when `/var/run/reboot-required` exists. A logged-in session does not block that reboot. ufw stays off.

| Instance | Package lists | unattended-upgrade | Reboot if required |
| --- | --- | --- | --- |
| homeassistant | 02:30 | 02:35 | 03:05 |
| vaultwarden | 03:00 | 03:05 | 03:25 |
| personal-web | 03:15 | 03:20 | 03:40 |
| opencloud | 03:30 | 03:35 | 03:55 |
| onlyoffice | 03:42 | 03:47 | 03:58 |
| mailcow | 03:45 | 03:50 | 04:00 |

Times are America/Chicago. Package install starts before the reboot time so `shutdown` can still land that same night. If the upgrade is still running at the reboot time, the reboot waits until that clock time the next night. After a reboot, Docker's `unless-stopped` policy and the existing apply timers (`vaultwarden-apply`, `personal-web-apply`, `personal-web-cloudflared-apply` after its one-time install, `opencloud-apply`, `onlyoffice-apply`, `mailcow-apply`, `mailcow-hardening` after its one-time install, `mailcow-mcp-apply` after its one-time install, and `homeassistant-apply` plus `homeassistant-cloudflared-apply`, both installed at first boot) bring services back. `personal-web` is systemd, not Docker: `personal-web.service` is enabled with `Restart=on-failure`. The nightly log is `/var/log/unattended-upgrades/unattended-upgrades.log`. Configuration runs append one line to `/var/log/os-maintenance.log`.

Sunday's SSM window is the weekly pass, and it starts at 04:15 so it does not share the apt lock or the 03:05–04:00 shutdowns. Order is `homeassistant`, `onlyoffice`, `vaultwarden`, `opencloud`, `personal-web`, `mailcow`. The next host starts after the previous command exits. A required reboot is `shutdown -r +1`, so the machines do not reboot together. The script refuses any OS that is not Ubuntu 24.04 (`noble`). Moving a host to 26.04 is a CDK blueprint replacement, documented in `docs/ubuntu-26.04-migration.md`, not this job. Maintenance windows have no charge. One hybrid Run Command per host is $0.002 (since 2026-09-30), about $0.05 a month for these six. Session Manager, Automation, OpsCenter, KMS, and CloudWatch Logs are not used. The window targets `Name=<instance>` and `HomewebSsmHost=yes`. A rebuilt host gets a new `mi-*` id; deregister the old id or Sunday's task also selects it.

User data does not re-run, and a user-data change does not replace the instance. The instances already running need one paste over Lightsail browser SSH: `.infrastructure/vaultwarden/install-os-updates.sh` and `.infrastructure/personal-site/install-os-updates.sh`.

Lightsail container services `searxng` and `ente` (museum) are not full Ubuntu hosts. This maintenance does not apply to them. The managed Postgres `personal-database` is not patched from these instances.

### SearXNG image and deployment

`CfnContainer` creates the Lightsail service (Nano, scale 1), the Lightsail certificate, the `searxng/secret`, `searxng/cloudflare-tunnel`, and `searxng/tunnel-serving` secrets, and the private ECR repository `searxng`. It does not set `containerServiceDeployment` or `publicDomainNames`.

The container service registry (`aws lightsail push-container-image`) needs the `lightsailctl` plugin, which GitHub-hosted runners do not have. CI instead builds `linux/amd64` (Lightsail container services are x86_64) and pushes to the private ECR repository. The container service pulls that image with the Lightsail ECR image-puller role granted on the repository.

`.github/workflows/deploy.yml` runs `.infrastructure/searxng/deploy.sh` after `cdk deploy`:

1. Build and push `${repository}:${GITHUB_SHA}`.
2. Read `SEARXNG_SECRET` from Secrets Manager. It is not in git. The script passes it to `create-container-service-deployment`.
3. Read `searxng/cloudflare-tunnel`. A placeholder token leaves the connector out. A real token adds a `cloudflared` container. The image is the official `cloudflare/cloudflared` pin in `.infrastructure/searxng/cloudflared/Dockerfile` (`2026.10.3`, stable release, `--no-autoupdate`), built `linux/amd64` and pushed to the same ECR repository as `cloudflared-<version>`. The container runs `tunnel run` with `TUNNEL_TOKEN`. Ingress is the remotely managed tunnel config: `search.thonbecker.biz` -> `http://localhost:8080`.
4. While `searxng/tunnel-serving` is not `yes`, publish a public endpoint on container port 8080 with health check `/healthz`, and attach `search.thonbecker.biz` once the Lightsail certificate is `ISSUED`.
5. When `serving` is `yes`, the deployment has no public endpoint and the script clears the Lightsail public domain. It refuses to do that until the tunnel token is set.

There is no SearXNG Lightsail instance. `search.thonbecker.biz` stays on the personal-web tunnel until DNS is a proxied CNAME to `<searxng-tunnel-uuid>.cfargotunnel.com`. The container service public endpoint stays up until `searxng/tunnel-serving` is `yes`, which is the rollback path. `.infrastructure/searxng/create-tunnel.sh` creates remotely managed tunnel `searxng` and stores the token. It does not change DNS. The Deploy workflow runs it only on `workflow_dispatch` with `create_searxng_tunnel` set. Removing the `search.thonbecker.biz` hostname from personal-web tunnel `748595ab-d33a-4a87-9196-fe6f42999ecb` is a follow-up after that CNAME answers. Nano stays 512 MB. cloudflared's steady RSS is about 30–50 MB on top of SearXNG. Move the service to Micro only if the node is OOM-killed.

Lightsail stores container environment variables in plaintext. `get-container-services` returns `SEARXNG_SECRET` and `TUNNEL_TOKEN`, and `CreateContainerServiceDeployment` records them in CloudTrail. The secrets stay out of the CloudFormation template and out of git, which is as far as Lightsail container services can isolate them. Removal policy on `searxng/secret`, `searxng/cloudflare-tunnel`, and `searxng/tunnel-serving` is `RETAIN`, so deleting the stack leaves them behind and a recreate must import or delete them first. The GitHub deploy role can read the tunnel token because it injects it, and it can put that secret for the create script. It can read `searxng/tunnel-serving` and cannot write it. `server-bot-operator` can read and write both searxng tunnel secrets.

The upstream image declares a volume at `/etc/searxng`, so `settings.yml` is copied to `/opt/searxng/settings.yml` and selected with `SEARXNG_SETTINGS_PATH`. Do not set `SEARXNG_VALKEY_URL`. Dependabot's docker ecosystem tracks the `FROM` lines. Upstream SearXNG tags carry a commit suffix Dependabot does not compare, so that pin is `latest` plus the digest of the image currently in production. The cloudflared pin is the stable version plus its digest.

### Ente museum and photos web

Museum is Lightsail container service `ente` (Micro, scale 1). The image is `.infrastructure/ente/` (pinned `ghcr.io/ente/server`). Lightsail cannot mount `museum.yaml`, so the entrypoint writes `/museum.yaml` from `ENTE_MUSEUM_YAML_B64`. `.infrastructure/ente/deploy.sh` builds that YAML from `ente/runtime` and the existing `ente-s3-user-secret-key`, then calls `create-container-service-deployment`. Health check path is `/ping` on port 8080.

`ente/runtime` holds the database, JWT, key encryption, key hash, and SMTP fields. Do not generate new JWT, encryption, or hash keys. The deploy script exits if those placeholders or Ente's public sample keys are still present. `GenerateSecretString` is applied only when the secret is created, so a later stack update does not overwrite the filled values. The secret's removal policy is `RETAIN`.

The container uses the existing Lightsail Postgres `personal-database`, database `ente_db`, `sslmode: require`. AWS's container-to-database guide connects with the database endpoint in the same Region and does not enable public mode. Leave public mode off. S3 stays on the existing bucket `ente-photos-thonbecker` (three datacenter aliases, same bucket). The bucket logical ID `EntePhotosBucket` must not change.

The photos site is the static `/out/photos` export from the pinned `ghcr.io/ente/web` image, not a second container. Deploy publishes it to `ente-photos-web-thonbecker` and invalidates the CloudFront distribution. A viewer-request function appends `.html` or `index.html` the way the upstream nginx `try_files` does. The GitHub deploy role can write that web bucket only. It cannot delete objects in the photos bucket.

`photos.thonbecker.biz` is validated with an ACM certificate in us-east-1. There is no Route53 record for that name. The DNS-only ACM validation CNAME is in Cloudflare. The Lightsail certificate for `photos-api.thonbecker.biz` is attached by the deploy script only after it is `ISSUED`.

Lightsail stores `ENTE_MUSEUM_YAML_B64` in plaintext, the same constraint as `SEARXNG_SECRET`. Dependabot's docker ecosystem tracks both `FROM` lines. `ghcr.io/ente/server` and `ghcr.io/ente/web` publish commit SHAs and `latest`, not semver tags, so each pin is `latest` plus the digest of the image currently in production.

### Vaultwarden

Vaultwarden is Lightsail instance `vaultwarden` (Ubuntu 24.04, bundle `micro_3_0`, 1 GB). It runs the official image pinned in `.infrastructure/images/vaultwarden/Dockerfile`. There is no custom build and no S3 data bucket. User data does not re-run. `vaultwarden-image-apply` reads `vaultwarden/images` and recreates the container when the pin changes. The instances already running need `.infrastructure/vaultwarden/install-image-updater.sh` once. Do not replace the instance to pick up an image pin.

The instance has a static IP and automatic snapshots at 08:00 UTC. Lightsail keeps the 7 most recent daily snapshots. Ports 80 and 443 accept Cloudflare's published ranges only. Port 22 accepts the `lightsail-connect` alias only, which is the Lightsail browser SSH client. Do not enable ufw on the instance.

`DATABASE_URL` points at database `vaultwarden` on Lightsail Postgres `personal-database` with `sslmode=require`. Same Region, database endpoint, public mode stays off. `DATA_FOLDER` is `/data` inside the container, mounted from `/vw-data` on the instance. That directory holds attachments, Sends, the icon cache, and `rsa_key.pem`.

`.infrastructure/vaultwarden/user-data.sh` runs on first boot only. A later change to that script does not re-execute and does not replace the instance. It installs Docker and nginx and enables `vaultwarden-apply.timer`. The timer reads `vaultwarden/runtime` with IAM user `vaultwarden-instance`, which can call `GetSecretValue` on that secret and nothing else. The reader's access key is written into the launch script by CloudFormation. It is not in git. Anyone who can read the instance launch script can read the runtime secret. The admin token, database password, SMTP password, and Origin CA key stay in Secrets Manager.

The apply script starts Vaultwarden only while `cutoverReady` is `yes`, the admin token is the existing Argon2 PHC string, the Origin CA material is PEM, and `/vw-data/rsa_key.pem` is already on disk. Do not generate a new admin token or a new RSA key. `GenerateSecretString` is applied only when the secret is created. The secret, instance, static IP, and reader user are `RETAIN`.

TLS is a Cloudflare Origin CA certificate for `vault.thonbecker.biz`, terminated by nginx, with the hostname proxied in Full (strict). The PEM pair is in `originCert` and `originKey`. The certificate is not publicly trusted. The firewall only allows Cloudflare to connect, and Full (strict) accepts Origin CA certificates.

Attachments and Sends rely on the automatic snapshots. Lightsail keeps the 7 most recent.

The Cloudflare WAF rule on `vault.thonbecker.biz/admin` stays on the proxied hostname. The static IP is not reachable from the public internet on 80 or 443.

### Personal site

`thonbecker.biz` and `www.thonbecker.biz` are the static site plus the Godot web export on bucket `personal-site-thonbecker` and CloudFront. A viewer-request function appends `index.html` or `.html`, and redirects `/tankgame` to `/tankgame/`. The certificate is ACM in us-east-1. There is no Route53 record. The DNS-only validation CNAMEs are in Cloudflare.

`app.thonbecker.biz` and `booking.thonbecker.biz` are Lightsail instance `personal-web` (Ubuntu 24.04, bundle `small_3_0`, 2 GB). It runs the Spring Boot jar with Temurin 25 under systemd. There is no container and no custom JDK build. Nginx terminates a Cloudflare Origin CA certificate and proxies to `127.0.0.1:8080`. `app` redirects `/` to the apex and proxies everything else, including WebSockets. `booking` proxies only booking and shared asset paths. cloudflared (`2026.10.3`, `--no-autoupdate`) reads `personal-web/cloudflare-tunnel` and runs a remotely managed tunnel. Public hostnames are configured in Cloudflare, not in this repo. `search.thonbecker.biz` remains a published hostname on this tunnel until the SearXNG tunnel is serving. Remove that hostname in Cloudflare after `searxng/tunnel-serving` is `yes` and `https://search.thonbecker.biz/healthz` answers through the SearXNG tunnel. This repo does not edit that remote ingress. Until `personal-web/tunnel-serving` is `serving=yes`, ports 80 and 443 still accept Cloudflare ranges and `personal-web-ip` stays attached. After that, the deploy workflow releases the static IP and the firewall is SSH (`lightsail-connect`) only. Do not enable ufw. Do not point `thonbecker.biz`, `www`, or `e.thonbecker.biz` at this tunnel. Mailcow DNS stays as it is.

The database is `dbmaster` on Lightsail Postgres `personal-database`. Public mode stays off. The apply script sets `SPRING_DATASOURCE_URL` with `sslmode=require`. The jar is not on the instance disk until CI uploads it to `personal-site-releases-thonbecker`. The timer pulls that object. Before it replaces the running jar it copies the current file to `/opt/personal-web/personal-web.jar.previous`. It then restarts `personal-web`. A health failure does not restore the previous jar. Port 22 is not open to GitHub Actions, so the deploy does not SSH.

Manual rollback of a bad jar: `systemctl stop personal-web-apply.timer`, copy `personal-web.jar.previous` over `personal-web.jar`, and `systemctl restart personal-web`. Leave the timer stopped until the release bucket again holds the jar you want. The next timer tick downloads the current S3 object and installs it again.

`.infrastructure/personal-site/user-data.sh` runs on first boot only. Lightsail runs user data with `/bin/sh`, so the stack writes the script and runs it with bash, then shreds it. Ubuntu 24.04 has no `awscli` package; the script installs the `aws-cli` snap. The apply script is `.infrastructure/personal-site/personal-web-apply.sh`. A user-data change does not re-run, so the deploy workflow sends SSM document `Homeweb-PersonalWebApply` to the online `personal-web` hybrid node. That overwrites `/usr/local/sbin/personal-web-apply` and starts `personal-web-apply.service`. It does not open Session Manager. The host has to be registered first (`.infrastructure/ssm/print-paste.sh personal-web`).

`personal-web/runtime` is created with `GenerateSecretString`. Do not change `SecretStringTemplate`. That publishes a new version and replaces `dbPassword`, `originCert`, and `originKey`. `nextcloudUsername` and `nextcloudAppPassword` stay in the template for that reason. The deploy workflow deletes only those two keys from the live JSON after `github-oidc-stack` is deployed.

The timer starts Spring Boot only while `cutoverReady` is `yes`, the Origin CA material is PEM, the required secret fields are set, and the jar is on disk. IAM user `personal-web-instance` can read `personal-web/runtime`, `personal-web/cloudflare-tunnel`, and the release bucket, and nothing else. It cannot read `personal-web/tunnel-serving`. The reader's access key is written into the launch script. It is not in git. The GitHub deploy role can read the serving secret and cannot read the tunnel token.

The GitHub role `GitHubActionsPersonalWebProdDeploy` can publish the web bucket, upload the jar, and invalidate this distribution. `e.thonbecker.biz` stays the PostHog proxy and is not part of this stack.

### Application SES mail

Ente and Vaultwarden use `SesSmtpRuntime` to update only SMTP fields in their existing runtime secrets. Each has a dedicated SES SMTP IAM user, limited to its From address (`photos@thonbecker.biz` and `vault@thonbecker.biz`). Do not modify their `GenerateSecretString` templates or regenerate database passwords, Ente crypto keys, or Vaultwarden's admin token/RSA key. `Homeweb-VaultwardenApply` updates the running server's apply script through SSM; user data still runs only on first boot. No instance replacement is needed.

### OpenCloud MCP

`OpencloudMcpStack` owns ECR `opencloud-mcp`, `opencloud/mcp-image` (image digest), and the dedicated `opencloud-mcp` token reader and `opencloud/mcp-aws` credential secret. The app token `opencloud/mcp-app-token` is manually provisioned and imported, never overwritten by CDK. GitHub Actions publishes the image. `.infrastructure/opencloud/install-mcp.sh` installs a separate container and updater on the existing OpenCloud host; loopback port 8081 is proxied by a separate nginx vhost at `mcp-files.thonbecker.biz`. Cloudflare Access MCP OAuth restricts it to the owner. The Origin CA private key stays root-only under `/etc/ssl/opencloud-mcp/`, covered by host snapshots. No OpenCloud or Radicale restart or instance replacement is needed. The plugin source and official icon are in `plugins/opencloud/`.

### Prepared private limiter rollout

The isolated SearXNG-only rollout uses `.github/workflows/searxng-limiter-rollout.yml`. It never runs CDK, changes IAM, touches other servers, or alters DNS/Access/domain mappings. See `.infrastructure/searxng/SCOPED_ROLLOUT.md`. Preserve current rotated credentials on rollback; never replay a pre-rotation deployment wholesale.

