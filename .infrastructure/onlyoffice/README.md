# Euro Office

**Retired November 27, 2026.** The instance, static IP, and stack were
removed. The snapshot `onlyoffice-retirement-20261127` and retained runtime,
image, and SSM activation secrets remain for recovery. The setup instructions
below are historical and must not be used to redeploy the service.
Historical deployment sources and image pins are available in git at commit
`caf5fd5e`; they are not part of the current deployment.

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

## Safe single-server image releases

`onlyoffice-image-apply` pre-pulls and validates the candidate before changing the
running container. Runtime and image apply share one lock. A release requires a
healthy current container and real WOPI discovery XML, not just an HTTP 200.
Stopped/unhealthy hosts are left unchanged for investigation.

Before switching, the updater saves the current compose file, environment and
exact image ID under root-only `/var/lib/onlyoffice-release/`. The previous image
is retained locally as `onlyoffice-rollback:previous`. No registry access is
needed to roll it back. The candidate gets up to five minutes to pass discovery;
a failure restores the saved settings and verifies the previous image for up to
five minutes. The command reports failure even if rollback succeeds.

A failed image is blocked until the image pin changes. Changing JSON whitespace
or unrelated keys does not retry it. Failed downloads do not disturb the live
container and may be retried. A durable transaction journal recovers interrupted
releases before applying another pin. If rollback itself fails, automatic image
and runtime changes stop for investigation rather than repeatedly recreating the
container. Do not remove the journal or failed-pin marker to hide that failure.

The ordinary Deploy workflow never deletes OnlyOffice's instance, secrets, IAM
reader, or failed stack. A stack in `ROLLBACK_COMPLETE` now stops deployment.
Keep the retained runtime secret, shared JWT, reader credentials, static IP and
instance; any exceptional CloudFormation repair is a separately reviewed task.

### Install on the existing host

User data only runs on first boot. A repository/CDK update alone does not install
this updater on an existing server. Render the credential-free installer:

```sh
python3 .infrastructure/onlyoffice/render_install.py > /tmp/onlyoffice-install.sh
```

Run that rendered script as root on the existing `onlyoffice` host through its
existing authorized SSM Run Command or Lightsail console access. Do not replace
the instance or create new credentials. The script pauses the two apply timers,
waits for running apply jobs to finish without killing them, atomically installs
the scripts, gives the image service a 40-minute total timeout for download and
recovery, runs it once, checks discovery, and restores previously active timers.
A matching healthy image is not restarted. The installer emits script checksums,
not secret values. Existing credentials and runtime configuration stay on-host.

This release rollback does not back up or rewind document data or database
migrations. Do not use it to assume compatibility across an upstream breaking
storage migration. It does not modify snapshots, databases, DNS or firewall rules.

Run the deterministic failure-path tests with:

```sh
python3 -m unittest discover -s .infrastructure/onlyoffice -p '*_test.py' -v
```
