# OpenCloud

Separate Lightsail instance `opencloud`. It does not replace the Nextcloud instance.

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
