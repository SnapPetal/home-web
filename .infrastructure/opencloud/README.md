# OpenCloud

**Retired November 27, 2026.** The instance, static IP and stack were removed.
The instructions below are historical and must not be followed to redeploy it.
Historical deployment sources and image pins are available in git at commit
`caf5fd5e`; they are not part of the current deployment.
`files.thonbecker.biz`, calendars, contacts, and PersonalWeb's old booking
CalDAV integration no longer work. PersonalWeb booking now uses Google
Calendar. OnlyOffice has also been retired.

The retained bucket `opencloud-files-thonbecker` queues current objects for
Deep Archive immediately, and old versions after one day. Current objects
expire February 26, 2027 UTC; `opencloud-archive-stack` schedules lifecycle
expiry of all versions after that date, without deleting the bucket. S3
processes transitions and expiry asynchronously, and the 180-day Deep Archive
minimum results in early-deletion charges. Failed scheduled invocations go to
the stack's failure queue. Do not remove the archive stack before the schedule
has run. The independent snapshot `opencloud-retirement-20261127` preserves
the host metadata and Radicale data; recovering files also requires restoring
the matching archived S3 versions. OpenCloud runtime, image, S3 and SSM
activation secrets and the snapshot remain for recovery and need separate
cleanup after the retention window.

Separate Lightsail instance `opencloud` for `files.thonbecker.biz`.

`files.thonbecker.biz` is proxied in Cloudflare (orange cloud), SSL mode Full (strict). The Lightsail firewall allows 80 and 443 only from Cloudflare's published ranges, and SSH only from the Lightsail browser client.

File contents go to S3 bucket `opencloud-files-thonbecker` through the decomposeds3 driver. Metadata, configuration, and Radicale collections stay on `/oc`.

## Before the site answers

1. Deploy `opencloud-stack`. Note `StaticIpAddress`.
2. Create a proxied A record `files.thonbecker.biz` pointing at that address.
3. Create a Cloudflare Origin CA certificate for `files.thonbecker.biz`.
4. Put the certificate PEM in `opencloud/runtime` field `originCert` and the key PEM in `originKey`.
5. Set `cutoverReady` to `yes`. The apply timer starts OpenCloud. Until then it waits.
6. The admin user is `admin`. The password is `adminPassword` in `opencloud/runtime`. It is generated when the secret is created and is not in git.

Calendars and contacts are at `https://files.thonbecker.biz/caldav/` and `https://files.thonbecker.biz/carddav/`. Clients that discover `.well-known` can use `https://files.thonbecker.biz`. Use an OpenCloud app token as the password. The bundle is `small_3_0` (2 vCPU, 2 GB RAM, 60 GB SSD, $12/month) with a 1 GB swap file, sized for a few users.

## Major version upgrades

Do not merge a major image bump until its upstream migration has been reviewed.
The image updater recreates the container automatically and does not migrate
configuration or roll back data. Stop `opencloud-apply.timer` and
`opencloud-image-apply.timer`, wait for their services to finish, and stop
OpenCloud and Radicale before capturing a consistent recovery point. Back up
`/oc/config`, `/oc/data`, `/oc/radicale`, and `/etc/opencloud/compose.yml`,
and preserve the corresponding S3 object versions. S3 noncurrent versions expire
after 30 days. Keep an independent instance snapshot and verify the backup.

The 7.2.5 to 9.1.1 upgrade was performed on the existing instance. The 9.1.1
image generated a patch with `opencloud init --insecure true --diff`; the
explicit flag avoids an interactive prompt and matches the existing
`OC_INSECURE=true` configuration. Review and dry-run the patch before applying
it. After starting 9.1.1, run
`docker compose -f /etc/opencloud/compose.yml exec -T opencloud opencloud search index --all-spaces --force-rescan`
and verify existing files can be found. Keep the old search index until search
is verified. Check file access, CalDAV, CardDAV, and Office before re-enabling
the timers. The image pin in `opencloud/images` must first match the deployed
image, or the updater can revert the container without restoring its data.

The quiesced instance snapshot `opencloud-before-9-1-1-20261124` and the
on-host copy at `/root/opencloud-upgrade-9.1.1-20261124` are the pre-upgrade
recovery points. Restoring a previous image alone is not a data rollback:
configuration, metadata, Radicale data, and S3 object versions must be
reconciled together, including any writes made after the recovery point.

## Euro Office

Browser editing uses the separate `onlyoffice` instance at `office.thonbecker.biz`. See `.infrastructure/onlyoffice/README.md`. This stack's bundle does not change, and user data does not re-run, so the host already running keeps its current `/usr/local/sbin/opencloud-apply` until that script is replaced.

After `onlyoffice-stack` is deployed and `https://office.thonbecker.biz/hosting/discovery` returns XML:

1. Open the Lightsail browser SSH session for `opencloud` (user `ubuntu`).
2. Replace `/usr/local/sbin/opencloud-apply` with the `opencloud-apply` script from `.infrastructure/opencloud/user-data.sh` in this revision. Substitute the placeholders before pasting:

   | Placeholder              | Value                                                                                                                |
   | ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
   | `__RUNTIME_SECRET_ID__`  | `opencloud/runtime`                                                                                                  |
   | `__S3_SECRET_ID__`       | `opencloud/s3`                                                                                                       |
   | `__OFFICE_SECRET_ID__`   | `onlyoffice/runtime`                                                                                                 |
   | `__AWS_REGION__`         | `us-east-1`                                                                                                          |
   | `__DOMAIN__`             | `files.thonbecker.biz`                                                                                               |
   | `__OFFICE_DOMAIN__`      | `office.thonbecker.biz`                                                                                              |
   | `__OFFICE_APP_NAME__`    | `Euro-Office`                                                                                                        |
   | `__OFFICE_APP_PRODUCT__` | `OnlyOffice`                                                                                                         |
   | `__APP_REGISTRY_YAML__`  | contents of `.infrastructure/opencloud/euro-office/app-registry.yaml`                                                |
   | `__CSP_YAML__`           | contents of `.infrastructure/opencloud/euro-office/csp.yaml` with `__OFFICE_DOMAIN__` set to `office.thonbecker.biz` |

3. `sudo systemctl start opencloud-apply.service`

The script reads `jwtSecret` from `onlyoffice/runtime` and writes it as `COLLABORATION_WOPI_SECRET`. That is the document server's `JWT_SECRET`. If the secret is missing, the script exits before rewriting `/etc/opencloud/env`, and the containers that are already running stay up. `opencloud-instance` can call `GetSecretValue` on `onlyoffice/runtime` and nothing else in that secret's account prefix.
