# Euro Office

Browser editor for OpenCloud. Lightsail instance `onlyoffice` (Ubuntu 24.04, bundle `small_3_0`: 2 vCPU, 2 GB RAM, 60 GB SSD, $12/month) plus a 2 GB swap file. The image is `ghcr.io/euro-office/documentserver`, the OnlyOffice fork pinned in `.infrastructure/images/onlyoffice/Dockerfile`. This stack does not change the OpenCloud instance bundle.

`office.thonbecker.biz` is proxied in Cloudflare (orange cloud), SSL mode Full (strict). The Lightsail firewall allows 80 and 443 only from Cloudflare's published ranges, and SSH only from the Lightsail browser client. DNS is not created in this repo.

nginx terminates a Cloudflare Origin CA certificate and proxies to `127.0.0.1:8080`, with WebSocket upgrade. The certificate can be for `office.thonbecker.biz` or `*.thonbecker.biz`. It is stored as `originCert` and `originKey` in `onlyoffice/runtime`.

## Before the site answers

1. Deploy `onlyoffice-stack`. Note `StaticIpAddress`.
2. Create a proxied A record `office.thonbecker.biz` pointing at that address.
3. Create a Cloudflare Origin CA certificate for `office.thonbecker.biz` (a wildcard `*.thonbecker.biz` certificate also matches).
4. Put the certificate PEM in `onlyoffice/runtime` field `originCert` and the key PEM in `originKey`.
5. Leave `jwtSecret` as generated. OpenCloud reads that same value. Do not rotate it unless you re-run `opencloud-apply` afterwards.
6. Set `cutoverReady` to `yes`. The apply timer starts the document server. Until then it waits.
7. `https://office.thonbecker.biz/hosting/discovery` should return the WOPI discovery XML.

OpenCloud on the existing `opencloud` host does not pick this up from user data. User data does not re-run, and this stack does not replace that instance. See `.infrastructure/opencloud/README.md`.
