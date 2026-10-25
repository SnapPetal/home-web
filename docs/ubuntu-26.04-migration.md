# Ubuntu 26.04 LTS migration

This is a plan. It does not change any running server. Do not run `do-release-upgrade`. Do not set a `blueprintId` to a 26.04 value until that one host is being moved on purpose. The Sunday SSM patch stays on Ubuntu 24.04 and exits if the OS is anything else.

The six hosts are Lightsail instances on the `ubuntu_24_04` blueprint: `onlyoffice`, `homeassistant`, `personal-web`, `vaultwarden`, `opencloud`, and `mailcow`. Each one is rebuilt from CDK. An in-place release upgrade would leave the disk on a release the template does not describe, would not re-run user data, and is not how these hosts are built.

`personal-database` stays on the Lightsail Postgres blueprint `postgres_18`. SearXNG and Ente museum are container services, not these instances. Nextcloud is already retired.

## Order

Lowest risk first. One host finishes and stays healthy before the next one starts.

| Order | Host | Why this position |
| --- | --- | --- |
| 1 | `onlyoffice` | Almost no local data. Files stay on OpenCloud. A bad editor host does not take mail or the vault with it. |
| 2 | `homeassistant` | Config is one directory. No static IP. The tunnel is the only path in. Household impact, not public mail or files. |
| 3 | `personal-web` | The jar is in S3 and the database stays on `personal-database`. Public, so do it after the procedure has worked once. |
| 4 | `vaultwarden` | `/vw-data` has to match the database that stays on `personal-database`. Passwords. |
| 5 | `opencloud` | `/oc` metadata has to match objects already in `opencloud-files-thonbecker`. Calendars are on this disk. |
| 6 | `mailcow` | The mail store, DKIM, and the static IP that receives mail. Last. |

## Shared rules

Confirm the Lightsail blueprint id before changing `CONFIG`:

```bash
aws lightsail get-blueprints --region us-east-1 \
  --query "blueprints[?contains(name, 'Ubuntu')].{id:blueprintId,name:name,version:version}"
```

Today every host uses `ubuntu_24_04`. Use the 26.04 LTS id that command prints. Do not use an interim release. Change `blueprintId` for one host only. A blueprint change replaces the instance. The deploy workflow's stack policy denies `Update:Replace` and `Update:Delete` on logical ID `Instance` until it is lifted. The steps are in `docs/stack-policies.md`.

User data runs on the new instance only. The host that is about to be replaced does not pick up a new launch script.

What a replacement does to data:

- The new instance has a new disk. Restoring the pre-change snapshot as that disk would boot 24.04 again. That is the rollback, not the migration.
- Copy the data directories off the old host before the IP or tunnel moves. Put the archive in a private S3 prefix and delete it the same day, after the new host is serving. Do not commit it.
- Secrets stay in Secrets Manager. They are `RETAIN`. Do not generate a new JWT, RSA key, DKIM key, database password, or Origin CA certificate.
- Do not replace the `StaticIp` resource. The same address moves to the new instance, and a PTR that was requested for that address stays with it. Do not allocate another static IP. The account limit is 5.
- Automatic snapshots run at 08:00 UTC and Lightsail keeps 7. Take one manual snapshot as well, immediately before the blueprint change. Manual snapshots are billed at $0.05/GB-month, the same rate as the automatic ones. Delete the manual snapshot after the new host has been healthy for a day.
- CloudFormation rollback does not put the old disk back. A failed replace creates another instance from the template. The manual snapshot is the copy of the old disk.
- The new host registers a new SSM `mi-*` id. The activation allows 4 registrations. If the code has expired, `create-activations.sh --force` mints another. Deregister the old `mi-*` before the next Sunday, or the weekly window targets both. `server-bot-operator` cannot deregister. Do not turn on Session Manager.
- After a host is on 26.04, Sunday's patch script refuses it until that script is updated for the new release. Leave the script on 24.04 until every host that should still be patched is still on 24.04. A refusal on one host does not stop the others.
- Docker on these hosts is Ubuntu's `docker.io` and `docker-compose-v2`, not a third-party repo. The container images are not built from the host's Ubuntu version. On 26.04 those packages come from the new archive. Before each Docker host, confirm the pinned image still starts on that engine. `personal-web` does not run Docker.

Estimated downtime below is the gap from when the static IP or tunnel leaves the old host until the new host answers. The copy off the old disk happens first and is not part of that gap. The copy onto the new disk is.

### Rollback

1. Keep the manual snapshot. Do not delete it until the new host is the one you want.
2. Stop the new host so it drops the static IP or stops publishing the tunnel. For a tunnel host, stop `cloudflared` on the new host before starting it on the restored one.
3. Create an instance from the snapshot. That boot is Ubuntu 24.04 with the old disk. Lightsail will not reuse the name while the new instance still has it, so stop or delete the failed instance first if the restored one must be named the same.
4. Attach the existing static IP to the restored instance. Tunnel hosts use the connector, not that address.
5. Revert that host's `blueprintId` to `ubuntu_24_04` before the next deploy. Until the stack is reconciled, CloudFormation still believes it owns the instance it created. Do not deploy a 26.04 blueprint again while you are serving the snapshot.

## 1. onlyoffice

`office.thonbecker.biz`. Bundle `small_3_0` (2 vCPU, 2 GB, 60 GB SSD, 2 GB swap). Static IP `onlyoffice-ip`. Cloudflare proxied, Full (strict).

**Data.** The compose file has no volume. JWT is `jwtSecret` in `onlyoffice/runtime`, the same value OpenCloud uses. Origin CA material is in that secret. Document bytes stay on OpenCloud. The container filesystem holds a cache and is disposable. User data writes nginx, the compose file, and the 2 GB swap file again.

**Docker.** Image `ghcr.io/euro-office/documentserver`, pin in `.infrastructure/images/onlyoffice/Dockerfile`. `restart: unless-stopped`. nginx on the host proxies WebSocket upgrades to `127.0.0.1:8080`. On 26.04, confirm `docker.io` and `docker-compose-v2` install and that this pin reaches `/hosting/discovery`. Do not bump the image pin in the same change as the blueprint.

**Rebuild.** Snapshot `onlyoffice`. There is nothing to copy off the disk. Lift the stack policy on `onlyoffice-stack`, set `CONFIG.onlyoffice.blueprintId` to the 26.04 LTS id, and deploy that stack. User data starts `onlyoffice-apply`. `cutoverReady` is already `yes`, so the container starts as soon as the secret and the image pull succeed. The static IP moves with the instance. OpenCloud keeps using `https://office.thonbecker.biz`.

**Rollback.** Snapshot, then the shared rollback steps. OpenCloud shows editors as down while the IP is on a host that is not answering. Files are unchanged.

**Downtime.** About 30–45 minutes. Most of that is the new boot, the image pull, and nginx. No mailbox or file restore.

## 2. homeassistant

`ha.thonbecker.biz`. Bundle `small_3_0` (2 vCPU, 2 GB, 60 GB SSD, 1 GB swap). No static IP. Public firewall is SSH (`lightsail-connect`) only. The path in is the Cloudflare Tunnel.

**Data.** All of Home Assistant is `/ha/config`, including `.storage` (auth, device registry, the proxy slot) and the recorder database. Automatic snapshots cover that directory. The tunnel token is `homeassistant/cloudflare-tunnel`. `homeassistant/bot-token` is a placeholder the instance cannot read. Do not create a new config and then copy pieces in. The apply script seeds `configuration.yaml` when that file is missing and will start a fresh instance if it wins the race.

**Docker.** Image `ghcr.io/home-assistant/home-assistant`, stable pin in `.infrastructure/images/homeassistant/Dockerfile`, not beta, dev, or rc. `restart: unless-stopped`, host networking, port 8123 on localhost. `cloudflared` 2026.10.3 with `--no-autoupdate` is inlined from `install-cloudflared.sh` into user data, so a new instance installs it. It stays stopped until the token file is real. On 26.04, confirm `docker.io` runs this pin and that the cloudflared deb still installs on amd64. The deb is not an Ubuntu archive package.

**Rebuild.** Snapshot `homeassistant`. Copy `/ha/config` off the old host first. Lift the policy on `homeassistant-stack`, change `CONFIG.homeassistant.blueprintId`, and deploy. As soon as browser SSH works, stop `homeassistant-apply.timer`, `homeassistant-cloudflared-apply.timer`, and the container. Replace the seeded `/ha/config` with the copy, then start the timers. DNS does not change. The tunnel publishes whatever is listening on localhost, so cloudflared stays down until the real config is in place.

**Rollback.** Stop cloudflared on the new host, boot the snapshot, and let that disk's cloudflared use the same token. Revert the blueprint. The token is not rotated.

**Downtime.** About 45–75 minutes. The recorder database is the large part of the copy onto the new disk. The house is offline for that stretch. Nothing else depends on this host.

## 3. personal-web

`app.thonbecker.biz` and `booking.thonbecker.biz`. Bundle `small_3_0` (2 vCPU, 2 GB, 60 GB SSD). Static IP `personal-web-ip` only while `personal-web/tunnel-serving` is not `serving=yes`. The apex and `www` stay on CloudFront. The database is `dbmaster` on `personal-database`.

**Data.** There is no local database and no Docker volume. User data installs nginx and the Temurin 25 tarball from Adoptium, creates `/opt/personal-web`, and the apply timer downloads `personal-web.jar` from `personal-site-releases-thonbecker`. Origin CA material is in `personal-web/runtime`. The previous jar (`personal-web.jar.previous`) is only a rollback of a bad jar on the same disk. It does not need to move. Do not dump or restore `dbmaster` for this OS change.

**Docker.** This host does not run Docker. After boot, systemd starts `personal-web.service` (`Restart=on-failure`) once the jar is on disk. `cloudflared` is not in user data. The running host got it from `.infrastructure/personal-site/install-cloudflared.sh`. A new instance needs that paste again or the tunnel stays down. If `serving` is not `yes`, public 80/443 from Cloudflare ranges come back with the instance and nginx is enough until the tunnel is cut over. `search.thonbecker.biz` may still be an ingress on this tunnel. Leave that ingress until the SearXNG tunnel is serving. Do not point the apex, `www`, or `e.thonbecker.biz` at this host.

**Rebuild.** Snapshot `personal-web`. Nothing local has to be copied. Lift the policy on `personal-site-stack`, change `CONFIG.personalSite.blueprintId`, and deploy that stack only. The other resources in the stack (the static site bucket, CloudFront, the certificate) must stay. A blueprint change replaces the instance, not the bucket. After boot, run `install-cloudflared.sh` if traffic uses the tunnel. The apply timer pulls the jar and restarts the unit. `cutoverReady` is already `yes`.

**Rollback.** Boot the snapshot and move the static IP back if this host still has one. If traffic is the tunnel, stop cloudflared on the new host and start it from the snapshot disk. Revert the blueprint. The database was not changed.

**Downtime.** About 25–45 minutes once the jar download and nginx are up. Add the cloudflared paste if the tunnel is the path. The static site on CloudFront is not in this window.

## 4. vaultwarden

`vault.thonbecker.biz`. Bundle `micro_3_0` (2 vCPU, 1 GB, 40 GB SSD). Static IP `vaultwarden-ip`. Database `vaultwarden` on `personal-database`. Cloudflare proxied, Full (strict). The admin path stays behind the existing WAF rule.

**Data.** Postgres stays where it is. Public mode stays off. What has to move is `/vw-data`: attachments, Sends, the icon cache, and `rsa_key.pem`. The apply script will not start the container without that key, and it will not generate a new one. The admin token in `vaultwarden/runtime` stays the existing Argon2 PHC string. A new key or a new token does not match the clients. The nightly `pg_dump` of this database used to run on Nextcloud and is gone with that host. The Lightsail automatic snapshots are what covers `/vw-data`. Take the manual snapshot anyway.

**Docker.** Official image pin in `.infrastructure/images/vaultwarden/Dockerfile`. `restart: unless-stopped`. The data directory is a bind mount of `/vw-data`, not a Docker named volume. nginx terminates the Origin CA certificate. On 26.04, confirm `docker.io` and `docker-compose-v2` and that this pin becomes healthy against the existing database endpoint. Do not change the image pin in the same window.

**Rebuild.** Snapshot `vaultwarden`. Copy `/vw-data` off the old host first, including `rsa_key.pem`. Lift the policy on `vaultwarden-stack`, change `CONFIG.vaultwarden.blueprintId`, and deploy. The new disk has an empty `/vw-data`, so apply exits until the key is there. Restore the directory, then let `vaultwarden-apply.timer` start the container. The static IP moves at replacement, so the hostname is down from that moment until the container is healthy. Do not set a new `cutoverReady`. It is already `yes`.

**Rollback.** Boot the snapshot, attach `vaultwarden-ip` to it, revert the blueprint. Do this before the new container has written attachments the old disk does not have. The database is shared. If the new container ran and wrote rows, the old disk's `/vw-data` can be behind those rows. Prefer rolling back before the first successful start, or snapshot the new disk too before you abandon it.

**Downtime.** About 45–90 minutes. The copy onto the new disk is small relative to mail. The wait is the IP move, Docker pull, and the key landing before the container starts.

## 5. opencloud

`files.thonbecker.biz`. Bundle `small_3_0` (2 vCPU, 2 GB, 60 GB SSD, 1 GB swap). Static IP `opencloud-ip`. File bytes are in `opencloud-files-thonbecker` through the decomposeds3 driver. Metadata, config, and Radicale stay on `/oc`.

**Data.** Copy all of `/oc`: `/oc/config`, `/oc/data`, and `/oc/radicale`. The S3 bucket stays. Do not empty it and do not create a second bucket. An empty `/oc` on a new host, pointed at the same bucket, is a different metadata store for the same objects. Stop `opencloud-apply.timer` and `docker compose -f /etc/opencloud/compose.yml down` before that apply can start, restore `/oc`, then start the timer. Ownership in user data is uid 1000. Keep it. The Euro Office JWT is read from `onlyoffice/runtime`. Do not rotate it. OnlyOffice should already be on 26.04 by this point so editing works when files come back. Origin CA material stays in `opencloud/runtime`.

**Docker.** `opencloudeu/opencloud` stable pin and the Radicale pin under `.infrastructure/images/`. Both services are `restart: unless-stopped`. nginx on the host proxies the site. On 26.04, confirm both pins start and that decomposeds3 still reaches the bucket with the existing `opencloud/s3` credentials. Do not change the bucket name or the image pins in this window.

**Rebuild.** Snapshot `opencloud`. Copy `/oc` first. Lift the policy on `opencloud-stack`, change `CONFIG.opencloud.blueprintId`, and deploy. Stop the apply timer as soon as SSH works, restore `/oc`, then start it. `cutoverReady` is already `yes`. The static IP moves with the instance. CalDAV and CardDAV are on this host (`/caldav/`, `/carddav/`).

**Rollback.** Boot the snapshot and move `opencloud-ip` back. The S3 objects are still the ones that match the old metadata, as long as the new host was not allowed to rewrite `/oc` against the bucket. That is why the timer stays stopped until the restore. Revert the blueprint.

**Downtime.** About 60–120 minutes. Metadata and the Radicale data are the copy. The file bytes do not move. Office editing is down only while this host is down, if OnlyOffice is already back.

## 6. mailcow

`mail.thonbecker.biz` for `thon@thonbecker.biz` and `wendy@thonbecker.biz`, plus `bookings@` and `tlsrpt@` delivered to `thon@`. Bundle `large_3_0` (2 vCPU, 8 GB, 160 GB SSD). Static IP `mailcow-ip`. DNS is a DNS-only A record, not proxied. Inbound mail hits this address. Outbound mail relays through SES. The SES identity is a different object and stays.

**Data.** The whole mail system is `/opt/mailcow-dockerized`: `mailcow.conf`, DKIM keys under `data/dkim`, vmail, MariaDB, Redis, postfix, rspamd, and SOGo. It is not on `personal-database`. Copy that tree off the old host before the IP moves. The archive can be large. The copy off the old disk is not downtime. The copy onto the new disk is.

`mailcow.conf` passwords are fixed once the stack has started. The apply script rewrites that file only when `API_KEY=` is absent, and it will not change database passwords after that. A new clone that starts empty creates a second mail store and can accept or bounce mail on the real address. User data enables `mailcow-apply.timer` and the secret is already filled, so the timer will try to start a fresh tree.

Stop that before it listens:

1. As soon as browser SSH works, `systemctl stop mailcow-apply.timer mailcow-apply.service`.
2. If compose already started, `docker compose -f /opt/mailcow-dockerized/docker-compose.yml down` from that directory. Do not `docker compose down -v`.
3. Restore the old tree over `/opt/mailcow-dockerized`, including `mailcow.conf` and `data/`.
4. Start the timer only after `mailcow.conf` and `data/dkim` are the old ones.

Do not run mailcow's `generate_config.sh` in a way that mints a new hostname, a new DKIM key, or new database passwords. The DNS DKIM TXT stays valid only if the key on disk is the same key. The git pin stays `CONFIG.mailcow.gitRef` (`2026-09a` until that pin changes). Do not upgrade mailcow and the OS in the same window.

Ports 25, 465, 587, 993, 80, and 443 are public. POP3, IMAP 143, and ManageSieve 4190 stay closed. Until the restore is in place, nothing should be accepting SMTP on the new disk. Stopping the timer and compose is what closes that. Do not open those ports in the meantime, and do not enable ufw.

PTR is not a CloudFormation property. It was requested for `mailcow-ip`. Keeping that static IP resource keeps the address, and the PTR stays with the address. Do not replace logical ID `StaticIp`.

**Docker.** User data installs `docker.io` and `docker-compose-v2` and clones the pinned mailcow release. Mailcow's own compose file sets the restart policy on its containers (upstream `always`). The MCP container added by `install-mcp.sh` is `restart: unless-stopped`. `docker.service` is enabled, so a later reboot brings the stack back the same way the nightly 04:00 reboot does. On 26.04, confirm this git ref still supports the archive's `docker.io` before the window. If it does not, stay on 24.04 until the pin does. The container images are pulled again. The data directory is what preserves mail.

User data does not install the MCP server or the hardening timer. After mail answers, run `.infrastructure/mailcow/install-mcp.sh` and `.infrastructure/mailcow/install-hardening.sh` once, the same pastes the current host needed. Mail delivery does not wait on those.

**Rebuild.** Snapshot `mailcow`. Copy `/opt/mailcow-dockerized` off first. Lift the policy on `mailcow-stack`, change `CONFIG.mailcow.blueprintId`, and deploy. Follow the stop, restore, and start order above. Check that SMTP, IMAPS, and the two mailboxes answer before you consider the window over. `mcp-mail.thonbecker.biz` stays down until `install-mcp.sh` has been run on the new host.

**Rollback.** Boot the snapshot, attach `mailcow-ip` to it, and revert the blueprint. Do this before the new stack has accepted mail the snapshot does not have. If both disks received mail, the snapshot is the one to boot and the difference has to be copied by hand. That is why the new host must not listen until the old data directory is in place.

**Downtime.** About 2–4 hours. The long part is putting the mail store on the new disk and waiting until postfix and dovecot answer. Senders queue mail for that stretch. Do this last, and not on a day the other five hosts are also being rebuilt.

## After each host

- `lsb_release -a` shows 26.04 LTS, and `ubuntu_24_04` is no longer that host's blueprint.
- The service answers on its real hostname. For mail, that includes port 25 from outside.
- The Sunday patch log for that host will show the script refusing the new release until `.infrastructure/ssm/weekly-security-patch.sh` is updated. Update it in its own change, still security updates only, still reboot only when `/var/run/reboot-required` exists, still one LTS release at a time.
- Delete the temporary S3 archive and, a day later, the manual snapshot.
