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

Calendars and contacts are at `https://files.thonbecker.biz/caldav/` and `https://files.thonbecker.biz/carddav/`. Clients that discover `.well-known` can use `https://files.thonbecker.biz`. Use an OpenCloud app token as the password. The bundle is `micro_3_0` (1 GB RAM) with a 1 GB swap file. If the process is killed under load, the next size is `small_3_0`.
