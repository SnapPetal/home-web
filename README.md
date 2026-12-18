# HomeWeb

AWS CDK infrastructure for the HomeWeb and PersonalWeb services.

## OpenCloud retirement

OpenCloud was retired on November 27, 2026. Its instance, static IP and stack
are removed; the separate OnlyOffice server is also retired. Booking now uses
Google Calendar instead of OpenCloud CalDAV. Earlier OpenCloud setup instructions
below are historical and must not be used to redeploy it.

The retained bucket `opencloud-files-thonbecker` transitions current objects
to S3 Glacier Deep Archive immediately and old versions after one day.
Current objects expire on February 26, 2027 UTC. The separate
`opencloud-archive-stack` schedules lifecycle expiration of all remaining
versions after that date; S3 processes expiry asynchronously. The bucket
itself is retained. Deep Archive has a 180-day minimum storage duration, so
deletion after 90 days incurs early-deletion charges. The independent Lightsail
snapshot `opencloud-retirement-20261127` retains instance metadata, calendars
and contacts; archived S3 versions must also be restored to recover files.
Retained OpenCloud secrets and this snapshot require separate cleanup after
the recovery period. See `.infrastructure/opencloud/README.md`.

## Retired bot infrastructure

The Server Bot stack is no longer deployed by this repository. Its existing AWS account and stack remain in place pending separate cleanup. Shared stack exports are preserved while that stack still imports them. This change does not delete service instances or close any AWS account.

## Systems Manager

`ssm-stack` is the standard-tier hybrid registration for the Ubuntu 24.04 LTS Lightsail instances `personal-web`, `vaultwarden`, `mailcow`, `homeassistant`, and `n8n`. The agent uses outbound HTTPS. No inbound port is opened, and SSH stays `lightsail-connect`. Session Manager and the advanced instance tier are not enabled.

The role `homeweb-ssm-hybrid` trusts `ssm.amazonaws.com` and has `AmazonSSMManagedInstanceCore`. Activation codes are written by `.infrastructure/ssm/create-activations.sh` into the retained secrets `ssm/activation/<instance>`. They are not in git and they are not stack outputs. The registration script itself is in the retained secret `ssm/register-script` (the repo file, not a code) because inlining it exceeds Lightsail's 16 KB user-data cap on `mailcow`. A new instance copies that secret and registers from user data. User data does not re-run on a host that is already up, and changing it does not replace the instance. The one-time paste for each existing host is in `.infrastructure/ssm/README.md`. On `mailcow` that script does not change the firewall or the mail ports.

The same stack creates maintenance window `homeweb-weekly-ubuntu-2404`. It opens Sunday at 04:15 America/Chicago, after the nightly security reboot slot, and patches one tagged host at a time (`n8n`, `homeassistant`, `vaultwarden`, `personal-web`, `mailcow`). The command installs 24.04 security updates only and reboots only when `/var/run/reboot-required` exists. It does not move a host to 26.04. That move is a per-server rebuild, written up in `docs/ubuntu-26.04-migration.md`. Command output is stored in `homeweb-ssm-patch-logs-thonbecker` for 14 days. Deploying the stack does not run the patch.

## Budget alerts

AWS Budgets notifications go straight to `thon.becker@gmail.com`. `budget-stack` keeps Personal Budget at $135 a month, with ACTUAL spend alerts at 60% and 100%. The Operations Alerts SNS topic and the hourly restart Lambda lived in `nextcloud-monitoring-stack`. Health checks stay on the status page. The deploy workflow deletes that stack after `organization-stack` stops importing `homeweb:OperationsAlertsTopicArn`. Do not recreate the topic or the Lambda.

## Cloudflare S3V Explorer credentials

The `s3-vectors-stack` creates a dedicated `cloudflare-s3v-explorer` IAM user for the Cloudflare-hosted vector explorer. It is limited to the `thonbecker-vectors` bucket and can read, query, and delete individual vectors; it cannot create indexes, write vectors, or list other vector buckets.

Its generated credentials are retained in the Secrets Manager secret `cloudflare/s3v-explorer/credentials`. Copy them into the Cloudflare Worker secrets only through a controlled local operation. After rotating the Worker secrets and verifying the explorer, disable and delete the previous IAM access key.

## SearXNG

`searxng-stack` runs SearXNG on a Lightsail container service named `searxng` (Nano, scale 1: 0.25 vCPU, 512 MB, $7/month). While `searxng/tunnel-serving` is `no`, the public endpoint forwards HTTPS to container port 8080 and health-checks `/healthz`. The hostname is `search.thonbecker.biz`, with a Lightsail-managed certificate kept for rollback. Cloudflare Access app `search` stays in front of the site, so the limiter and Valkey are off.

The container image is `.infrastructure/searxng/` (the `FROM` line pins `searxng/searxng` by digest, `settings.yml` baked in). A second container runs official `cloudflare/cloudflared` `2026.10.3` (stable release, no LTS channel, not FIPS), pinned in `.infrastructure/searxng/cloudflared/Dockerfile`. Its entrypoint is `cloudflared --no-autoupdate tunnel run`. Lightsail container services are x86_64. Nano stays 512 MB. cloudflared's steady RSS is about 30–50 MB on top of SearXNG. Move the power to Micro (1 GB, $10/month) only if the node is OOM-killed.

`cdk deploy` creates the service, certificate, ECR repository, and the Secrets Manager secrets `searxng/secret`, `searxng/cloudflare-tunnel`, and `searxng/tunnel-serving` (`{"serving":"no"}`). `.infrastructure/searxng/deploy.sh` builds the image for `linux/amd64`, pushes it to ECR, and creates the Lightsail container deployment. `SEARXNG_SECRET` and `TUNNEL_TOKEN` are not in git. Lightsail keeps container environment variables in plaintext in the deployment configuration (`get-container-services` and CloudTrail can both show them).

The deploy script attaches `search.thonbecker.biz` only once the Lightsail certificate is `ISSUED`, and only while `serving` is `no`. Public DNS is a proxied CNAME to `<tunnel-uuid>.cfargotunnel.com`. The tunnel origin is `http://localhost:8080` inside the deployment. `.infrastructure/searxng/create-tunnel.sh` creates that remotely managed tunnel and stores the token. It does not change DNS. Run it from the Deploy workflow with `create_searxng_tunnel` after the production environment has `CLOUDFLARE_API_TOKEN` (Account / Cloudflare Tunnel / Edit) and `CLOUDFLARE_ACCOUNT_ID`.

## Ente Photos

`ente-stack` keeps the bucket `ente-photos-thonbecker`, the IAM user `ente-s3-user`, and the secret `ente-s3-user-secret-key`.

Museum runs on a Lightsail container service named `ente` (Micro, scale 1: 0.25 vCPU, 1 GB, $10/month). The public endpoint forwards HTTPS to container port 8080 and health-checks `/ping`. The hostname is `photos-api.thonbecker.biz`, with a Lightsail-managed certificate. The image is `.infrastructure/ente/` (the `FROM` line pins `ghcr.io/ente/server` by digest, built `linux/amd64`, pushed to ECR repository `ente-museum`). The same ECR path as SearXNG is used because GitHub-hosted runners do not include `lightsailctl`.

Museum connects to the Lightsail Postgres database `personal-database` (`ente_db`, `sslmode: require`) through the same-Region endpoint. Database public mode stays off. The three S3 datacenter names in `museum.yaml` (`b2-eu-cen`, `wasabi-eu-central-2-v3`, `scw-eu-fr-v3`) all point at `ente-photos-thonbecker`.

`.infrastructure/ente/deploy.sh` renders `museum.yaml` from the secret `ente/runtime` (database, JWT, key encryption, key hash, and SMTP fields). Never regenerate the JWT, encryption, or hash keys. Existing libraries cannot be decrypted with different keys. The deploy script rejects `REPLACE_ME` placeholders and Ente's public sample keys. Lightsail stores the rendered `museum.yaml` in plaintext in the deployment configuration.

The photos site is not a container. `ghcr.io/ente/web` is a static export (`output: "export"`). The deploy script extracts `/out/photos`, replaces `ENTE_API_ORIGIN_PLACEHOLDER` with `https://photos-api.thonbecker.biz`, and syncs the files to `ente-photos-web-thonbecker`. CloudFront serves `photos.thonbecker.biz` and rewrites extensionless paths to `.html`, matching the upstream nginx `try_files`.

The web certificate is ACM in us-east-1, validated by a DNS-only CNAME in Cloudflare. There is no Route53 record. Both `photos-api` and `photos` are proxied CNAMEs (to the Lightsail hostname and the CloudFront domain) with SSL mode Full (strict).

## Vaultwarden

`vaultwarden-stack` runs the official Vaultwarden image (the `FROM` line in `.infrastructure/images/vaultwarden/Dockerfile`, currently `vaultwarden/server:1.37.3`) on a Lightsail instance named `vaultwarden` (Ubuntu 24.04, bundle `micro_3_0`: 2 vCPU, 1 GB RAM, 40 GB SSD, $7/month). The instance has static IP `vaultwarden-ip` and automatic snapshots at 08:00 UTC. Lightsail keeps 7 daily snapshots and bills snapshot storage at $0.05/GB-month. The attached static IP is free.

The database is `vaultwarden` on the Lightsail Postgres `personal-database` (`sslmode=require`, public mode off). Attachments, Sends, the icon cache, and `rsa_key.pem` stay on `/vw-data`. Automatic snapshots cover that disk. Lightsail keeps the 7 most recent.

Nginx on the instance terminates TLS and proxies to `127.0.0.1:8080`, where Vaultwarden answers `/alive`. The certificate is a Cloudflare Origin CA certificate for `vault.thonbecker.biz`, stored as `originCert` and `originKey` in `vaultwarden/runtime`. The proxied A record points at the static IP with SSL mode Full (strict). The WAF rule on `/admin` stays on that proxied hostname. Ports 80 and 443 allow Cloudflare's IP ranges only. SSH allows the Lightsail browser client only (`lightsail-connect`).

The apply timer starts Vaultwarden only while `cutoverReady` in `vaultwarden/runtime` is `yes`, `adminToken` is an Argon2 hash, and `/vw-data/rsa_key.pem` is present. Setting `cutoverReady` to `no` keeps it stopped. Never generate a new admin token or RSA key. The launch script contains an IAM access key that can read only this secret. That key is not in git.

## Euro Office

OnlyOffice was retired on November 27, 2026. Its instance, static IP, and
stack were removed. The `onlyoffice-retirement-20261127` snapshot and retained
runtime, image, and SSM activation secrets remain for recovery and incur
storage charges. Its historical configuration remains in `.infrastructure/onlyoffice/`.

## Personal site

`personal-site-stack` serves `thonbecker.biz` from versioned bucket `personal-site-thonbecker` and CloudFront (`www.thonbecker.biz` 301-redirects to apex; 403/404 render `/404.html`; custom HSTS preload, `Permissions-Policy`, and enforced `Content-Security-Policy` headers; DNS-only CNAMEs in Cloudflare), and runs the Spring Boot jar on Lightsail instance `personal-web` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month, plus a 1 GB swap file). Adoptium APT `temurin-25-jre` is the runtime under a hardened systemd unit. There is no container. `app.thonbecker.biz` and `booking.thonbecker.biz` are published exclusively by a remotely managed Cloudflare Tunnel on that instance (no static IP; firewall is Lightsail browser SSH only). SearXNG stays on the Lightsail container service `searxng` and publishes `search.thonbecker.biz` from its own tunnel. Remove the search hostname from the personal-web tunnel after `searxng/tunnel-serving` is `yes`. The apex and `www` stay on CloudFront. Automatic snapshots run at 08:00 UTC (7 daily snapshots, $0.05/GB-month). S3 and CloudFront for this site are request and transfer charges.

The database is `dbmaster` on the Lightsail Postgres `personal-database`, over `sslmode=require` with public mode off.

CloudFront uses an ACM certificate for the apex and `www`, validated by DNS-only CNAMEs in Cloudflare. Nginx on the instance listens only on loopback HTTP `127.0.0.1:8088` (Cloudflare Tunnel terminates public TLS and forwards `app.thonbecker.biz` and `booking.thonbecker.biz` to `http://127.0.0.1:8088`, so Origin CA certs are retired). SSH is the Lightsail browser client only. `e.thonbecker.biz` is the PostHog proxy and is not part of this stack. Deploy sends SSM document `Homeweb-PersonalWebApply` to the online hybrid node when personal-site files change (or when `push_personal_web_apply` is checked on `workflow_dispatch`), reconciling swap, `temurin-25-jre`, nginx, systemd units/timers (15-minute reconciliation), pinned `cloudflared`, and `/usr/local/sbin/personal-web-apply`. That command does not open Session Manager. The host has to be registered first.

`personal-web/runtime` holds the database credentials, the `homeweb-services-user` access key, the Cloudflare Access issuer and audience, the Perenual API key, and the PostHog settings. `nextcloudUsername` and `nextcloudAppPassword` stay in `SecretStringTemplate` so CloudFormation does not publish a new version. The jar starts only while `cutoverReady` is `yes`. Booking syncs with Google Calendar.

The retained `personal-web/google-calendar-oauth-client` secret holds the downloaded Google desktop OAuth client JSON. To authorize or reauthorize the Google account that owns the `Booking` calendar, run `python3 .infrastructure/personal-site/authorize-google-calendar.py` on a computer with a browser and AWS CLI credentials allowed to read that secret and write `personal-web/google-calendar-authorization`. Open the printed link on that same computer. The script saves the refresh token and selected calendar ID in that second retained secret. The application service user may read both secrets.

The OAuth app is in Production. Its previous refresh token was rejected, so the existing client was reauthorized on November 29, 2026; the new token and writable Booking calendar access were verified, and a test booking worked. A new client ID and secret were not needed. External apps in Testing generally receive refresh tokens that expire after seven days when requesting Calendar scopes. Production refresh tokens can still be revoked or otherwise expire; if authorization fails again, reauthorize with the existing client. The application verifies authorization every five minutes and reports failures to the server error tracker. The Google Calendar integration is deployed from the PersonalWeb repository.

SnapPetal/personal-web publishes `static-site/`, the portrait and favicon, and `build/tankgame/` to `personal-site-thonbecker`, invalidates the distribution, uploads the jar to versioned bucket `personal-site-releases-thonbecker` (either an immutable `releases/<sha>/personal-web.jar` + `current.json` manifest or legacy `personal-web.jar` + `personal-web.sha256`), and triggers SSM document `Homeweb-PersonalWebDeploy` so `personal-web-apply` runs synchronously under a `flock` lock and reports health or rollback status back to CI (the 15-minute timer remains as a background reconciler). Before replacing the jar it copies the current file to `/opt/personal-web/personal-web.jar.previous`, restarts the service, and verifies `http://127.0.0.1:8080/actuator/health` (`200` + `"status":"UP"`) and `http://127.0.0.1:8080/booking` (`2xx`/`3xx`) for up to 90 seconds. If the new jar fails that startup check, `personal-web-apply` automatically restores `personal-web.jar.previous`, restarts `personal-web`, records the bad SHA in `/var/lib/personal-web-failed.sha`, and exits non-zero. Config/env restarts are also health-checked; Origin CA rotation reloads nginx without restarting Spring Boot. To roll back a healthy jar, point `current.json` (or restore a previous S3 version) and trigger `Homeweb-PersonalWebDeploy`.

## Home Assistant

`homeassistant-stack` runs Home Assistant Container on Lightsail instance `homeassistant` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month, plus a 1 GB swap file). There is no static IP. The $5 bundle is `nano_3_0` (512 MB) and the $7 bundle is `micro_3_0` (1 GB). Home Assistant's own Green appliance is 2 GB, and this host also runs Docker, cloudflared, and the SSM agent. `small_3_0` is the smallest bundle already used in this account that matches that working set.

The hostname is `ha.thonbecker.biz`, published only by a remotely managed Cloudflare Tunnel. cloudflared `2026.10.3` (`--no-autoupdate`) runs on the host and reads `homeassistant/cloudflare-tunnel`. The container uses host networking and listens on `127.0.0.1` and `::1`. `use_x_forwarded_for` and `trusted_proxies` (loopback, the IPv4-mapped loopback address, and `172.17.0.0/16`) are written to `.storage/http`. `configuration.yaml` has no `http` block: Home Assistant 2026.10 ignores that block and 2027.2.0 will stop loading it. The public firewall is SSH (`lightsail-connect`) only. Port 8123 is not open.

The image pin is the `FROM` line in `.infrastructure/images/homeassistant/Dockerfile` (`ghcr.io/home-assistant/home-assistant:2026.10.4`, a stable release, not beta, dev, or rc). `homeassistant/images` holds that pin. The apply timer on the instance reads it. A new instance installs the timer at first boot.

Automatic snapshots run at 08:00 UTC (7 daily snapshots, $0.05/GB-month of stored snapshot data). `/ha/config` is on that disk, so the snapshots are the backup. An off-instance copy of `/ha/config` is a follow-up.

Honeywell Total Connect Comfort, Ring, and Schlage (Wi-Fi Encode) are added in the Home Assistant UI after onboarding. They are not in `configuration.yaml`.

DNS is not created in this repo. `.infrastructure/homeassistant/create-tunnel.sh` creates the tunnel and stores the token. It does not change DNS. Run it from the Deploy workflow with `create_homeassistant_tunnel`. The cutover steps are in the pull request that added this stack.

## n8n

`n8n-stack` runs official n8n (`.infrastructure/images/n8n/Dockerfile`) on Lightsail instance `n8n` (Ubuntu 24.04, `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month, plus a 1 GB swap file) at `n8n.thonbecker.biz` behind a remotely managed Cloudflare Tunnel (`n8n/cloudflare-tunnel`, SSH `lightsail-connect` only, no static IP). SQLite stays on `/n8n-data` (covered by daily 08:00 UTC snapshots) so n8n stays independent of `personal-database`. `n8n/runtime` holds the persistent `encryptionKey` (`RETAIN`). Dedicated IAM identities strictly separate Server Ops (`n8n-recovery` -> `n8n/recovery-credentials` for Lightsail reboot, container logs, and read-only SSM `Homeweb-CollectDiagnostics`, plus `n8n-ops-bedrock` -> `n8n/ops-bedrock-credentials` for log diagnostics) from Repo Work (`n8n-triage-bedrock` -> `n8n/triage-bedrock-credentials` for multi-repo triage excluding `status`, OIDC role `GitHubActionsCodingAgentBedrock` for `.github/workflows/agent-code.yml`, and OIDC role `GitHubActionsReviewAgentBedrock` for `.github/workflows/agent-review.yml`). Exported workflows live in `.infrastructure/n8n/workflows/` (`server-monitor.json` for `SnapPetal/status` ops and `github-issue-triage.json` for non-status repo work). See `.infrastructure/n8n/README.md`.

## Image pins

Dependabot reads Docker `FROM` lines, GitHub Actions, and the pnpm lockfile under `.infrastructure/`. It does not read TypeScript or shell. Active instance image pins live in `.infrastructure/images/*/Dockerfile`. CDK reads the Vaultwarden and Home Assistant pins at synth time and writes them into their launch scripts and image secrets. SearXNG, the SearXNG cloudflared pin, and both Ente images keep their `FROM` lines in the Dockerfiles the deploy scripts already build.

A merged pin follows the normal deploy on `main`:

- Ente museum and SearXNG are rebuilt and rolled onto their Lightsail container services.
- The Ente photos site is the static export from the pinned web image. Deploy publishes it and invalidates CloudFront.
- Vaultwarden and Home Assistant update the image secret and the launch-script copy of the pin. CloudFormation does not replace the instance, and user data does not run again. The containers stay on the image they already pulled until the image-apply timer is on the instance.

New instances install that timer at first boot. The Vaultwarden instance already running does not have it until the one-time paste. Open the Lightsail browser SSH session for `vaultwarden` (user `ubuntu`) and run:

```bash
sudo tee /root/install-image-updater.sh >/dev/null
```

Paste the contents of `.infrastructure/vaultwarden/install-image-updater.sh`, press Enter, then Ctrl-D. Then:

```bash
sudo bash /root/install-image-updater.sh
sudo shred -u /root/install-image-updater.sh
```

Port 22 is not open to the public, so this is a browser SSH paste, not an scp from CI.

The timer reads the image secret every 15 minutes. It rewrites the compose file and recreates containers only when the running image id differs from the pin. It does not replace the instance. If the health check fails, that pin is not retried.

Ente (`ghcr.io/ente/server` and `ghcr.io/ente/web`) and SearXNG publish tags Dependabot cannot compare as versions (commit SHAs, or a calendar tag with a commit suffix). Those Dockerfiles pin `latest` by digest. Dependabot opens a digest pull request when `latest` moves, and merging rolls out the update.

## Application email

Ente and Vaultwarden send through Amazon SES in us-east-1, with separate IAM SMTP users restricted to `photos@thonbecker.biz` and `vault@thonbecker.biz`. Their runtime secrets hold `smtpHost`, `smtpPort`, `smtpFrom`, `smtpUsername`, and the derived `smtpPassword`. A custom resource updates only those fields and preserves all database, encryption, admin, and TLS settings. Do not edit the runtime secrets' `GenerateSecretString` templates to migrate SMTP: that can regenerate unrelated values.

Ente reads the SMTP fields when its container is deployed. Vaultwarden uses STARTTLS on port 587. The deploy workflow sends `Homeweb-VaultwardenApply` to the existing tagged hybrid node to install the current apply script and reconcile its configuration. This does not replace the instance, change `/vw-data`, or regenerate its RSA key.
