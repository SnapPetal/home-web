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

## Ente Photos

`ente-stack` keeps the existing bucket `ente-photos-thonbecker`, the IAM user `ente-s3-user`, and the secret `ente-s3-user-secret-key`. Photo objects are not migrated.

Museum runs on a Lightsail container service named `ente` (Micro, scale 1: 0.25 vCPU, 1 GB, $10/month). The public endpoint forwards HTTPS to container port 8080 and health-checks `/ping`. The hostname is `photos-api.thonbecker.biz`, with a Lightsail-managed certificate. The image is `.infrastructure/ente/` (pinned `ghcr.io/ente/server`, built `linux/amd64`, pushed to ECR repository `ente-museum`). The same ECR path as SearXNG is used because GitHub-hosted runners do not include `lightsailctl`.

Museum connects to the existing Lightsail Postgres database `personal-database` (`ente_db`, `sslmode: require`) using the endpoint already stored on the server. AWS documents that a container service in the same Region uses that endpoint. Do not enable the database public mode for this move. The three S3 datacenter names in `museum.yaml` (`b2-eu-cen`, `wasabi-eu-central-2-v3`, `scw-eu-fr-v3`) keep pointing at `ente-photos-thonbecker`.

`cdk deploy` creates the secret `ente/runtime` with `REPLACE_ME` placeholders. Before `.infrastructure/ente/deploy.sh` will roll the container, copy the current values from the server `.env`:

| Secret field    | Server `.env`            |
| --------------- | ------------------------ |
| `dbHost`        | `ENTE_POSTGRES_HOST`     |
| `dbPort`        | `ENTE_POSTGRES_PORT`     |
| `dbUser`        | `ENTE_POSTGRES_USER`     |
| `dbPassword`    | `ENTE_POSTGRES_PASSWORD` |
| `jwtSecret`     | `ENTE_JWT_SECRET`        |
| `keyEncryption` | `ENTE_KEY_ENCRYPTION`    |
| `keyHash`       | `ENTE_KEY_HASH`          |
| `smtpUsername`  | `ENTE_SMTP_USERNAME`     |
| `smtpPassword`  | `ENTE_SMTP_PASSWORD`     |

Do not generate new JWT, encryption, or hash keys. Existing libraries cannot be decrypted with different keys. The deploy script also rejects Ente's public sample keys. Lightsail stores the rendered `museum.yaml` in plaintext in the deployment configuration.

The photos site is not a container. `ghcr.io/ente/web` is a static export (`output: "export"`) and the current site only serves the photos app. The deploy script extracts `/out/photos`, replaces `ENTE_API_ORIGIN_PLACEHOLDER` with `https://photos-api.thonbecker.biz`, and syncs the files to `ente-photos-web-thonbecker`. CloudFront serves `photos.thonbecker.biz` and rewrites extensionless paths to `.html`, matching the upstream nginx `try_files`.

The web certificate is ACM in us-east-1, not a Lightsail certificate. `photos.thonbecker.biz` is in Cloudflare, so the stack does not create a Route53 record. The first `cdk deploy` waits on that ACM certificate until its DNS-only validation CNAME is added in Cloudflare. The deploy log includes the record. After the stack finishes, the script prints the separate Lightsail validation CNAME for `photos-api` and attaches that domain once the certificate is `ISSUED`. Point proxied CNAMEs at the Lightsail hostname (`photos-api`) and the CloudFront domain (`photos`) only after those certificates are attached, with SSL mode Full (strict).

## Vaultwarden

`vaultwarden-stack` runs the official `vaultwarden/server:1.37.3` image on a Lightsail instance named `vaultwarden` (Ubuntu 24.04, bundle `micro_3_0`: 2 vCPU, 1 GB RAM, 40 GB SSD, $7/month). The instance has static IP `vaultwarden-ip` and automatic snapshots at 08:00 UTC. Lightsail keeps 7 daily snapshots and bills snapshot storage at $0.05/GB-month. The attached static IP is free.

Today the compose service uses SQLite and the `vaultwarden-data` volume. After cutover the database is `vaultwarden` on the existing Lightsail Postgres `personal-database` (`sslmode=require`, public mode left off). Attachments, Sends, the icon cache, and `rsa_key.pem` stay on `/vw-data`. Snapshots cover that disk. The Glacier backup does not.

Nginx on the instance terminates TLS and proxies to `127.0.0.1:8080`, where Vaultwarden answers `/alive`. The certificate is a Cloudflare Origin CA certificate for `vault.thonbecker.biz`, created in the Cloudflare dashboard (SSL/TLS, Origin Server). Put the PEM certificate in `originCert` and the private key in `originKey`. Point the proxied A record at the static IP and set SSL mode to Full (strict). Full (strict) accepts Origin CA certificates. The existing WAF rule on `/admin` stays on that proxied hostname. Ports 80 and 443 allow Cloudflare's IP ranges only. SSH allows the Lightsail browser client only (`lightsail-connect`).

`cdk deploy` creates the instance and the secret `vaultwarden/runtime` with `REPLACE_ME` placeholders and `cutoverReady` set to `no`. The boot script does not start Vaultwarden until that flag is `yes`, `adminToken` is the existing Argon2 hash from `VAULTWARDEN_ADMIN_TOKEN`, and `/vw-data/rsa_key.pem` is already present. Do not generate a new admin token or RSA key. The launch script contains an IAM access key that can read only this secret. That key is not in git.

The Nextcloud instance cron dumps database `vaultwarden` once the `vaultwarden*` fields in `nextcloud/runtime` are filled. The files on `/vw-data` are not in that dump. They rely on the automatic snapshots, which Lightsail deletes after 7 days.

## Nextcloud

`nextcloud-stack` runs Nextcloud on a Lightsail instance named `nextcloud` (Ubuntu 24.04, bundle `medium_3_0`: 2 vCPU, 4 GB RAM, 80 GB SSD, $24/month). The official image is `nextcloud:35.0.1-apache`. Valkey (`valkey/valkey:8-alpine`) and ClamAV (`clamav/clamav:1.4`) run on the same instance. Cron is the image's `/cron.sh`. Client Push uses the `notify_push` binary from the copied `custom_apps` directory. The current server does not run Collabora, OnlyOffice, or imaginary.

The instance has static IP `nextcloud-ip` and automatic snapshots at 08:00 UTC (7 daily snapshots, $0.05/GB-month of stored snapshot data). The attached static IP is free. The database stays `nextcloud` on the existing Lightsail Postgres `personal-database`. User files stay on `/nc/data`.

Before scheduling the window, run `.infrastructure/nextcloud/check-disk.sh` on the current server. It prints the size of the data directory, Cloud Storage, `config`, `custom_apps`, and `themes`. It fails when that total exceeds 64 GiB, which is the 80 GB system disk minus 16 GiB for Ubuntu, images, and ClamAV definitions. It also fails when `version.php` is not 35.x. If the payload does not fit, create a Lightsail block disk, attach it as `/dev/xvdf` before the instance's first boot, and rerun the script with `--data-disk-gib`. The first boot formats an empty disk and mounts it at `/nc`.

Nginx terminates a Cloudflare Origin CA certificate for `cloud.thonbecker.biz` and proxies to `127.0.0.1:8080`. Create the certificate in the Cloudflare dashboard and store it in `originCert` and `originKey`. Point the proxied A record at the static IP and set SSL mode to Full (strict). The existing WAF rule on `/login` stays. Ports 80 and 443 allow Cloudflare only. SSH is the Lightsail browser client only.

`nextcloud/runtime` is created with `REPLACE_ME` and `cutoverReady` set to `no`. Copy `NEXTCLOUD_POSTGRES_*` into `dbHost`, `dbUser`, and `dbPassword`. Copy the Ente and Vaultwarden database users into the `ente*` and `vaultwarden*` fields so the moved Glacier job can dump `ente_db` and `vaultwarden`. Nextcloud keeps using the rsynced `config.php` for its own connection. Do not generate a new config secret or instance id. The containers do not start until `cutoverReady` is `yes` and `/nc/config/config.php` plus a non-empty `/nc/data` are on disk.

PHP memory is 512 MB and opcache is 128 MB. The old 16 GB server used a 4 GB PHP limit and a 4 GB `/tmp` tmpfs. Those do not fit on this instance. Preview tools that the custom image added (ffmpeg, ghostscript, imagemagick) are not in the official image.

The Glacier cron moves here: Mon–Sat 02:00 daily database dumps, Sunday 01:00 a full archive of the Nextcloud files under maintenance mode. Both upload to `nextcloud-glacier-backups-thonbecker` with the existing backup IAM user. Turn off the old server's copy of that cron in the same window. The hourly Lightsail health check still watches `selfhosted-stack`, not this instance.

## Personal site (phase 2)

`personal-site-stack` serves `thonbecker.biz` and `www.thonbecker.biz` from S3 and CloudFront, and runs the Spring Boot jar on Lightsail instance `personal-web` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month). Temurin 25 is the JDK. There is no container. The instance has static IP `personal-web-ip` and automatic snapshots at 08:00 UTC (7 daily snapshots, $0.05/GB-month). The attached static IP is free. Secrets Manager adds about $0.40/month. S3 and CloudFront for this site are request and transfer charges on top of that. The shared 16 GB instance, about $84/month, stays until every service on it has moved.

The database stays `dbmaster` on the existing Lightsail Postgres `personal-database`. Public mode stays off. Copy the current JDBC host, `PERSONAL_DB_USERNAME`, and `PERSONAL_DB_PASSWORD` into `personal-web/runtime`. The instance connects with `sslmode=require`. Leave `cutoverReady` at `no` until the cutover window. Two copies of the app must not write `dbmaster` at the same time. Do not change DNS in this phase.

CloudFront uses an ACM certificate for the apex and `www`. The first `cdk deploy` waits until those DNS-only validation CNAMEs are in Cloudflare. Nginx on the instance terminates a Cloudflare Origin CA certificate for `app.thonbecker.biz` and `booking.thonbecker.biz`. Store that PEM pair in `originCert` and `originKey`. Ports 80 and 443 allow Cloudflare only. SSH is the Lightsail browser client only.

`personal-web/runtime` is created with `REPLACE_ME` and `cutoverReady` set to `no`. The jar does not start until that flag is `yes`. Also copy the existing `homeweb-services-user` access key, the Nextcloud app password, the Cloudflare Access issuer and audience, and the Perenual API key. PostHog fields can stay empty while `posthogEnabled` is `false`. Do not generate a new database or a new AWS key for Bedrock.

SnapPetal/personal-web publishes `static-site/`, the portrait and favicon, and `build/tankgame/` to `personal-site-thonbecker`, invalidates the distribution, and uploads the jar to `personal-site-releases-thonbecker`. The instance pulls the jar within about a minute. Before replacing the jar it copies the current file to `/opt/personal-web/personal-web.jar.previous`, then restarts the service. It does not roll back on a failed health check. To roll back by hand, stop `personal-web-apply.timer`, copy the previous jar back, and restart `personal-web`. The timer will install the current S3 object again if you leave it running. `e.thonbecker.biz` is unchanged.
