# HomeWeb

AWS CDK infrastructure for the HomeWeb and PersonalWeb services.

## Server Bot account

`organization-stack` creates the AWS Organizations member account Server Bot (`thon.becker+serverbot@gmail.com`) in organization `o-u1lpjbo1c7`. The management account stays `664759038511`. ParentIds is omitted, so the account is created in the organization root.

The account is retained. `DeletionPolicy` and `UpdateReplacePolicy` are `Retain`, the stack has termination protection, and the deploy workflow denies `Update:Replace` and `Update:Delete` on logical ID `ServerBotAccount`. Removing the resource from the template, or deleting the stack, does not close the account. The operator role is also denied `organizations:CloseAccount` and `account:CloseAccount`.

Two roles in the management account trust only the new account's root. The session limit on both is one hour.

- `server-bot-readonly` has the AWS managed policies `ReadOnlyAccess` and `AWSBillingReadOnlyAccess`.
- `server-bot-operator` has those same managed policies plus customer managed policies split so each stays under IAM's size limit: `server-bot-operator-lightsail`, `server-bot-operator-data`, `server-bot-operator-monitor`, `server-bot-operator-deploy`, `server-bot-operator-edge`, `server-bot-operator-guardrails`, and `server-bot-operator-ssm`. Together they can operate the Lightsail instances, container services, database, snapshots, static IPs, and certificates this repo uses, the repo's S3 buckets (including the S3 Vectors bucket), secrets, the `searxng` and `ente-museum` ECR repositories, CloudWatch alarms and the monitor log group, the Operations Alerts topic, the monitor Lambda, ACM certificates, and CloudFront distributions. The role can update CloudFormation stacks and assume the CDK bootstrap roles `cdk-hnb659fds-*`. The guardrails policy denies Organizations writes other than describe and list, account closure, billing and payment writes, creating IAM users or access keys, and any change to the `server-bot-*` roles or those policies. It also denies stack updates that would change `organization-stack` itself. The operator may call `cloudformation:SetStackPolicy` on `personal-database-stack` only. The GitHub deploy role sets that stack's replace and delete deny, and the operator remains denied `SetStackPolicy` on `organization-stack`. `server-bot-operator-ssm` allows `ssm:SendCommand` for `AWS-RunShellScript` only, and only on managed instances tagged `Name` as `personal-web`, `opencloud`, `onlyoffice`, `vaultwarden`, `mailcow`, or `homeassistant` and `HomewebSsmHost=yes`. It also allows `ssm:GetCommandInvocation`, `ssm:ListCommandInvocations`, and `ssm:DescribeInstanceInformation`. It denies Session Manager, changing the hybrid activation tier, creating activations, and reading `ssm/activation/*`.

Assuming `cdk-hnb659fds-deploy-role-*` uses that role's own permissions, so the denies above do not apply to the assumed session. `DeletionPolicy: Retain` still keeps the account if the stack is deleted.

After the stack is deployed, create the bot's user or role in the new account. This repo does not create it. From the management account, assume `OrganizationAccountAccessRole` in the Server Bot account, then create an IAM role or user whose identity policy allows `sts:AssumeRole` on `server-bot-readonly` or `server-bot-operator`. Check `thon.becker+serverbot@gmail.com` for the AWS welcome mail.

`server-bot-readonly` may call `ssm:DescribeInstanceInformation`. It is denied Run Command, Session Manager, activation changes, and `GetSecretValue` on `ssm/activation/*`. Both roles also have `ReadOnlyAccess`, which already includes `ssm:Describe*`, `ssm:Get*`, and `ssm:List*`. This repo does not remove that managed policy, so the readonly role can still call `ssm:GetCommandInvocation` and `ssm:ListCommandInvocations` through it.

## Systems Manager

`ssm-stack` is the standard-tier hybrid registration for the Ubuntu 24.04 LTS Lightsail instances `personal-web`, `opencloud`, `onlyoffice`, `vaultwarden`, `mailcow`, and `homeassistant`. `nextcloud` is not included. The agent uses outbound HTTPS. No inbound port is opened, and SSH stays `lightsail-connect`. Session Manager and the advanced instance tier are not enabled.

The role `homeweb-ssm-hybrid` trusts `ssm.amazonaws.com` and has `AmazonSSMManagedInstanceCore`. Activation codes are written by `.infrastructure/ssm/create-activations.sh` into the retained secrets `ssm/activation/<instance>`. They are not in git and they are not stack outputs. The registration script itself is in the retained secret `ssm/register-script` (the repo file, not a code) because inlining it exceeds Lightsail's 16 KB user-data cap on `mailcow`. A new instance copies that secret and registers from user data. User data does not re-run on a host that is already up, and changing it does not replace the instance. The one-time paste for each existing host is in `.infrastructure/ssm/README.md`. On `mailcow` that script does not change the firewall or the mail ports.

## Operations Alerts

The `nextcloud-monitoring-stack` owns the shared SNS alert topic. Its display name is `Operations Alerts`, and it has a confirmed email subscription to `thon.becker@gmail.com`.

Current publishers include:

- The hourly Lightsail monitoring Lambda, which checks `nextcloud`, `vaultwarden`, and `personal-web` and restarts an instance after failed status checks

The topic also allows AWS Budgets to publish, so billing notifications can be moved to the same alert channel.

## Cloudflare S3V Explorer credentials

The `s3-vectors-stack` creates a dedicated `cloudflare-s3v-explorer` IAM user for the Cloudflare-hosted vector explorer. It is limited to the `thonbecker-vectors` bucket and can read, query, and delete individual vectors; it cannot create indexes, write vectors, or list other vector buckets.

Its generated credentials are retained in the Secrets Manager secret `cloudflare/s3v-explorer/credentials`. Copy them into the Cloudflare Worker secrets only through a controlled local operation. After rotating the Worker secrets and verifying the explorer, disable and delete the previous IAM access key.

## SearXNG

`searxng-stack` runs SearXNG on a Lightsail container service named `searxng` (Nano, scale 1: 0.25 vCPU, 512 MB, $7/month). While `searxng/tunnel-serving` is `no`, the public endpoint forwards HTTPS to container port 8080 and health-checks `/healthz`. The hostname is `search.thonbecker.biz`, with a Lightsail-managed certificate kept for rollback. Cloudflare Access app `search` stays in front of the site, so the limiter and Valkey are off.

The container image is `.infrastructure/searxng/` (the `FROM` line pins `searxng/searxng` by digest, `settings.yml` baked in). A second container runs official `cloudflare/cloudflared` `2026.10.3` (stable release, no LTS channel, not FIPS), pinned in `.infrastructure/searxng/cloudflared/Dockerfile`. Its entrypoint is `cloudflared --no-autoupdate tunnel run`. Lightsail container services are x86_64, so the deploy builds both images `--platform linux/amd64` and pushes them to the private ECR repository `searxng`. GitHub-hosted runners do not include `lightsailctl`, which `aws lightsail push-container-image` requires, so the workflow does not push to the container service's own registry. Nano stays 512 MB. cloudflared's steady RSS is about 30–50 MB on top of SearXNG. Move the power to Micro (1 GB, $10/month) only if the node is OOM-killed.

`cdk deploy` creates the service, certificate, ECR repository, and the Secrets Manager secrets `searxng/secret`, `searxng/cloudflare-tunnel`, and `searxng/tunnel-serving` (`{"serving":"no"}`). `.infrastructure/searxng/deploy.sh` then pushes the image and calls `create-container-service-deployment`. `SEARXNG_SECRET` and `TUNNEL_TOKEN` are not in git. Lightsail keeps container environment variables in plaintext in the deployment configuration (`get-container-services` and CloudTrail can both show them). The connector is added only after the tunnel token is a real token. When `serving` is `yes`, the deployment has no public endpoint.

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

The database is `vaultwarden` on the Lightsail Postgres `personal-database` (`sslmode=require`, public mode off). Attachments, Sends, the icon cache, and `rsa_key.pem` stay on `/vw-data`. Snapshots cover that disk. The Glacier backup does not.

Nginx on the instance terminates TLS and proxies to `127.0.0.1:8080`, where Vaultwarden answers `/alive`. The certificate is a Cloudflare Origin CA certificate for `vault.thonbecker.biz`, stored as `originCert` and `originKey` in `vaultwarden/runtime`. The proxied A record points at the static IP with SSL mode Full (strict). The WAF rule on `/admin` stays on that proxied hostname. Ports 80 and 443 allow Cloudflare's IP ranges only. SSH allows the Lightsail browser client only (`lightsail-connect`).

The apply timer starts Vaultwarden only while `cutoverReady` in `vaultwarden/runtime` is `yes`, `adminToken` is an Argon2 hash, and `/vw-data/rsa_key.pem` is present. Setting `cutoverReady` to `no` keeps it stopped. Never generate a new admin token or RSA key. The launch script contains an IAM access key that can read only this secret. That key is not in git.

The Nextcloud instance cron dumps database `vaultwarden`. The files on `/vw-data` are not in that dump. They rely on the automatic snapshots, which Lightsail deletes after 7 days.

## Nextcloud

`nextcloud-stack` runs Nextcloud on a Lightsail instance named `nextcloud` (Ubuntu 24.04, bundle `medium_3_0`: 2 vCPU, 4 GB RAM, 80 GB SSD, $24/month). The official image pins are the `FROM` lines under `.infrastructure/images/` (`nextcloud`, `valkey`, `clamav`, and the `postgres` client the Glacier job uses for `pg_dump`). Cron is the image's `/cron.sh`. Client Push uses the `notify_push` binary from the `custom_apps` directory. There is no Collabora, OnlyOffice, or imaginary.

The instance has no static IP. `nextcloud-ip` was released so `onlyoffice-ip` can be allocated (Lightsail allows 5). Automatic snapshots still run at 08:00 UTC (7 daily snapshots, $0.05/GB-month of stored snapshot data). The database is `nextcloud` on the Lightsail Postgres `personal-database`. User files are on `/nc/data`.

`.infrastructure/nextcloud/check-disk.sh` reports the size of `/nc/data`, `/nc/cloud-storage`, `/nc/config`, `/nc/custom_apps`, and `/nc/themes`, and fails when that total exceeds 64 GiB (the 80 GB system disk minus 16 GiB for Ubuntu, images, and ClamAV definitions). If a rebuilt instance needs more, attach a Lightsail block disk as `/dev/xvdf` before its first boot. The first boot formats an empty disk and mounts it at `/nc`.

Nginx terminates a Cloudflare Origin CA certificate for `cloud.thonbecker.biz` (stored as `originCert` and `originKey` in `nextcloud/runtime`) and proxies to `127.0.0.1:8080`. The proxied A record points at the instance's public IP with SSL mode Full (strict). That address changes when the instance stops. The WAF rule on `/login` stays. Ports 80 and 443 allow Cloudflare only. SSH is the Lightsail browser client only.

`nextcloud/runtime` holds the database credentials plus the Ente and Vaultwarden database users used by the Glacier job. Nextcloud itself connects with `/nc/config/config.php`. Never generate a new config secret or instance id. The containers start only while `cutoverReady` is `yes` and `/nc/config/config.php` plus a non-empty `/nc/data` are on disk.

PHP memory is 512 MB and opcache is 128 MB. ffmpeg, ghostscript, and imagemagick are not in the official image, so previews that need them are unavailable.

The Glacier cron runs Mon–Sat 02:00 (database dumps of `nextcloud`, `ente_db`, and `vaultwarden`) and Sunday 01:00 (a full archive of the Nextcloud files under maintenance mode). Both upload to `nextcloud-glacier-backups-thonbecker` with the backup IAM user.

## Euro Office

`onlyoffice-stack` runs Euro Office (`ghcr.io/euro-office/documentserver`, the OnlyOffice fork pinned in `.infrastructure/images/onlyoffice/Dockerfile`) on Lightsail instance `onlyoffice` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month) with a 2 GB swap file. The hostname is `office.thonbecker.biz`. DNS is not created in this repo. Create a proxied A record for the stack's static IP, SSL mode Full (strict).

nginx terminates a Cloudflare Origin CA certificate (`originCert` and `originKey` in `onlyoffice/runtime`; a certificate for `office.thonbecker.biz` or `*.thonbecker.biz` matches) and proxies to `127.0.0.1:8080` with WebSocket upgrade. Ports 80 and 443 allow Cloudflare only. SSH is the Lightsail browser client only. The container starts only while `cutoverReady` is `yes`. `jwtSecret` is generated when the secret is created. OpenCloud's collaboration service uses that same value. Do not rotate it without re-running `opencloud-apply`.

The OpenCloud instance bundle is unchanged. User data on that host does not re-run. After discovery answers at `https://office.thonbecker.biz/hosting/discovery`, replace `/usr/local/sbin/opencloud-apply` on the existing host and start `opencloud-apply.service`. The steps are in `.infrastructure/opencloud/README.md`.

## Personal site

`personal-site-stack` serves `thonbecker.biz` and `www.thonbecker.biz` from S3 and CloudFront, and runs the Spring Boot jar on Lightsail instance `personal-web` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month). Temurin 25 is the JDK. There is no container. `app.thonbecker.biz` and `booking.thonbecker.biz` are published by a remotely managed Cloudflare Tunnel on that instance. SearXNG stays on the Lightsail container service `searxng` and publishes `search.thonbecker.biz` from its own tunnel. Remove the search hostname from the personal-web tunnel after `searxng/tunnel-serving` is `yes`. The apex and `www` stay on CloudFront. Static IP `personal-web-ip` stays attached until `personal-web/tunnel-serving` is `serving=yes`. The next deploy then releases it and closes public 80 and 443. Automatic snapshots run at 08:00 UTC (7 daily snapshots, $0.05/GB-month). S3 and CloudFront for this site are request and transfer charges.

The database is `dbmaster` on the Lightsail Postgres `personal-database`, over `sslmode=require` with public mode off.

CloudFront uses an ACM certificate for the apex and `www`, validated by DNS-only CNAMEs in Cloudflare. Nginx on the instance terminates a Cloudflare Origin CA certificate for `app.thonbecker.biz` and `booking.thonbecker.biz`, stored as `originCert` and `originKey` in `personal-web/runtime`. Until the tunnel cutover, ports 80 and 443 allow Cloudflare only. After `serving=yes`, SSH is the only public port. SSH is the Lightsail browser client only. `e.thonbecker.biz` is the PostHog proxy and is not part of this stack. The running instance needs `.infrastructure/personal-site/install-cloudflared.sh` once; user data does not re-run.

`personal-web/runtime` holds the database credentials, the `homeweb-services-user` access key, the Cloudflare Access issuer and audience, the Perenual API key, and the PostHog settings. The jar starts only while `cutoverReady` is `yes`. Booking calendar sync uses that access key to read `booking_app_token` from `opencloud/calendar-app-tokens`. The CalDAV username and collection URL stay in the application config. No calendar password is written into the process environment.

SnapPetal/personal-web publishes `static-site/`, the portrait and favicon, and `build/tankgame/` to `personal-site-thonbecker`, invalidates the distribution, and uploads the jar to `personal-site-releases-thonbecker`. The instance pulls the jar within about a minute. Before replacing the jar it copies the current file to `/opt/personal-web/personal-web.jar.previous`, then restarts the service. It does not roll back on a failed health check. To roll back by hand, stop `personal-web-apply.timer`, copy the previous jar back, and restart `personal-web`. Leave the timer stopped until the release bucket holds the jar you want, or it installs the current S3 object again.

## Home Assistant

`homeassistant-stack` runs Home Assistant Container on Lightsail instance `homeassistant` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month, plus a 1 GB swap file). There is no static IP. The $5 bundle is `nano_3_0` (512 MB) and the $7 bundle is `micro_3_0` (1 GB). Home Assistant's own Green appliance is 2 GB, and this host also runs Docker, cloudflared, and the SSM agent. `small_3_0` is the smallest bundle already used in this account that matches that working set.

The hostname is `ha.thonbecker.biz`, published only by a remotely managed Cloudflare Tunnel. cloudflared `2026.10.3` (`--no-autoupdate`) runs on the host and reads `homeassistant/cloudflare-tunnel`. The container uses host networking and listens on `127.0.0.1` and `::1`. `use_x_forwarded_for` and `trusted_proxies` (loopback, the IPv4-mapped loopback address, and `172.17.0.0/16`) are written to `.storage/http`. `configuration.yaml` has no `http` block: Home Assistant 2026.10 ignores that block and 2027.2.0 will stop loading it. The public firewall is SSH (`lightsail-connect`) only. Port 8123 is not open.

The image pin is the `FROM` line in `.infrastructure/images/homeassistant/Dockerfile` (`ghcr.io/home-assistant/home-assistant:2026.10.4`, a stable release, not beta, dev, or rc). `homeassistant/images` holds that pin. The apply timer on the instance reads it. A new instance installs the timer at first boot.

Automatic snapshots run at 08:00 UTC (7 daily snapshots, $0.05/GB-month of stored snapshot data). `/ha/config` is on that disk, so the snapshots are the backup. The Nextcloud Glacier job archives Nextcloud files and the Postgres databases. It does not copy this directory. An off-instance copy of `/ha/config` is a follow-up.

`homeassistant/bot-token` is a placeholder for a long-lived access token. The instance cannot read it. Honeywell Total Connect Comfort, Ring, and Schlage (Wi-Fi Encode) are added in the Home Assistant UI after onboarding. They are not in `configuration.yaml`.

DNS is not created in this repo. `.infrastructure/homeassistant/create-tunnel.sh` creates the tunnel and stores the token. It does not change DNS. Run it from the Deploy workflow with `create_homeassistant_tunnel`. The cutover steps are in the pull request that added this stack.

## Image pins

Dependabot reads Docker `FROM` lines, GitHub Actions, and the pnpm lockfile under `.infrastructure/`. It does not read TypeScript or shell. The instance image pins live in `.infrastructure/images/*/Dockerfile`. CDK reads those lines at synth time and writes them into the launch script and into `nextcloud/images` or `vaultwarden/images`. SearXNG, the SearXNG cloudflared pin, and both Ente images keep their `FROM` lines in the Dockerfiles the deploy scripts already build.

A merged pin follows the normal deploy on `main`:

- SearXNG and Ente museum are rebuilt and rolled onto their Lightsail container services. The cloudflared pin is pushed to the `searxng` repository and rolled on a deploy that includes the connector.
- The Ente photos site is the static export from the pinned web image. Deploy publishes it and invalidates CloudFront.
- Nextcloud and Vaultwarden update the image secret and the launch-script copy of the pin. CloudFormation does not replace the instance, and user data does not run again. The containers stay on the image they already pulled until the image-apply timer is on the instance.

New instances install that timer at first boot. The instances already running do not have it. After this change has deployed, open the Lightsail browser SSH session for `nextcloud` (user `ubuntu`) and run:

```bash
sudo tee /root/install-image-updater.sh >/dev/null
```

Paste the contents of `.infrastructure/nextcloud/install-image-updater.sh`, press Enter, then Ctrl-D. Then:

```bash
sudo bash /root/install-image-updater.sh
sudo shred -u /root/install-image-updater.sh
```

Do the same on `vaultwarden` with `.infrastructure/vaultwarden/install-image-updater.sh`. Port 22 is not open to the public, so this is a browser SSH paste, not an scp from CI.

The timer reads the image secret every 15 minutes. It rewrites the compose file and recreates containers only when the running image id differs from the pin. It does not replace the instance. If the health check fails, that pin is not retried. Snapshot the Nextcloud instance before merging a major Nextcloud update. The official image upgrades the database on startup, and the timer does not roll that back.

Ente (`ghcr.io/ente/server` and `ghcr.io/ente/web`) and SearXNG publish tags Dependabot cannot compare as versions (commit SHAs, or a calendar tag with a commit suffix). Those Dockerfiles pin `latest` by the digest of the image they already run. Dependabot opens a digest pull request when `latest` moves. That pull request is the version bump. Merging it is what rolls the new image out.
