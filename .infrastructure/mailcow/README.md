# mailcow DNS and cutover

`mailcow-stack` creates the Lightsail instance, the SES domain identity, and the SMTP credentials. It does not create or change Cloudflare DNS, and it does not change the MX records. Publish the records below by hand, grey-cloud (DNS only). Proxying any of them breaks SMTP.

Hostname: `mail.thonbecker.biz`

Mailboxes created by `.infrastructure/mailcow/user-data.sh` after the API is up:

- `thon@thonbecker.biz`
- `wendy@thonbecker.biz`

The same script then creates the alias `bookings@thonbecker.biz` -> `thon@thonbecker.biz`. That address is the booking sender. `mail.thonbecker.biz` in this file is the SMTP hostname, not a From address. The existing SES identity `mail.thonbecker.biz` is not created or deleted here.

Passwords are generated into Secrets Manager secret `mailcow/runtime` (`thonPassword`, `wendyPassword`, `adminPassword`). The mailcow UI admin user is `admin`. Nothing in git is a password. If the post-install script cannot reach the API, create the same two mailboxes and the `bookings@` alias in the UI and copy the passwords from that secret. Do not invent new ones in the repo. User data does not re-run. On a host that already booted, add the alias in the UI.

## Records

Replace `<STATIC_IP>` with the `StaticIpAddress` output of `mailcow-stack`.

| Name | Type | Value | Proxy |
| --- | --- | --- | --- |
| `mail` | A | `<STATIC_IP>` | DNS only |
| `@` | MX | `10 mail.thonbecker.biz` | n/a |
| `@` | TXT | `v=spf1 include:amazonses.com -all` | n/a |
| `_dmarc` | TXT | `v=DMARC1; p=none; rua=mailto:dmarc@thonbecker.biz; fo=1; adkim=s; aspf=r` | n/a |
| `autodiscover` | CNAME | `mail.thonbecker.biz` | DNS only |
| `autoconfig` | CNAME | `mail.thonbecker.biz` | DNS only |
| `_autodiscover._tcp` | SRV | `0 1 443 mail.thonbecker.biz` | n/a |
| `_submission._tcp` | SRV | `0 1 587 mail.thonbecker.biz` | n/a |
| `_submissions._tcp` | SRV | `0 1 465 mail.thonbecker.biz` | n/a |
| `_smtps._tcp` | SRV | `0 1 465 mail.thonbecker.biz` | n/a |
| `_imaps._tcp` | SRV | `0 1 993 mail.thonbecker.biz` | n/a |

SPF authorizes Amazon SES only. The Lightsail host is not an allowed sender. Outbound mail is forced through `email-smtp.us-east-1.amazonaws.com:587` by Postfix `relayhost`, and mailcow's sender-dependent transport map is cleared so it cannot bypass that hop.

`aspf=r` matches the custom MAIL FROM subdomain. `adkim=s` matches SES Easy DKIM, which signs `d=thonbecker.biz`. Leave DMARC at `p=none` until reports look clean, then change it to `p=quarantine`.

Do not publish `_imap._tcp` (port 143) or `_sieve._tcp` (port 4190). The Lightsail firewall does not accept those ports. Delete the records if they are already in the zone. IMAP clients use 993.

### MTA-STS and TLS-RPT

Mailcow serves the policy. `mailcow-hardening` writes mode `enforce`, MX `mail.thonbecker.biz`, and max age 604800, then pins the policy id to `20261127202000`. That id is `mtaStsId` in `.infrastructure/lib/config.ts`. The policy URL is `https://mta-sts.thonbecker.biz/.well-known/mta-sts.txt`. The `_mta-sts` TXT must be updated to match after the policy is verified. `mta-sts` stays DNS only so Let's Encrypt HTTP-01 reaches the instance. Do not proxy it.

| Name | Type | Value | Proxy |
| --- | --- | --- | --- |
| `_mta-sts` | TXT | `v=STSv1; id=20261127202000;` | n/a |
| `mta-sts` | CNAME | `mail.thonbecker.biz` | DNS only |
| `_smtp._tls` | TXT | `v=TLSRPTv1; rua=mailto:tlsrpt@thonbecker.biz` | n/a |

`tlsrpt@thonbecker.biz` is an alias of `thon@thonbecker.biz`, created by the same timer. Reports are mail. There is no separate TLS-RPT mailbox to read.

`enforce` requires senders implementing MTA-STS to use verified TLS to the
listed MX. For policy changes, update the mode, MX, or max age and a new
14-digit `mtaStsId` in `.infrastructure/lib/config.ts`, deploy `mailcow-stack`,
verify the served policy, then publish the same ID in DNS. The runtime filler
updates `mailcow/runtime`; the installed `mailcow-hardening.timer` applies it.
Do not run `update.sh`. Leave `_smtp._tls` in place and monitor TLS reports.

The certificate name is requested only while the policy is active and `mta-sts.thonbecker.biz` resolves to this host. The timer restarts `acme-mailcow` once per policy id after that DNS match, so the name is not left until the daily ACME sleep ends.

### DANE

The retained Secrets Manager secret `mailcow/dane-cloudflare-dns` is reserved
for a Cloudflare API token. Replace its placeholder with JSON
`{"token":"<Cloudflare API token>"}` through the AWS console; do not put the
token in Git. Give the token DNS edit permission for the `thonbecker.biz` zone
only. This permission can edit other records in that zone as well.

The `dane_issue.py` tool and the active same-key renewal service read the
`mailcow/dane-cloudflare-dns` secret directly from Secrets Manager using the
`mailcow-instance` reader credentials (`/etc/mailcow/reader-*`); they do not
configure TLSA records. The active key's `3 1 1` TLSA association is published
at `_25._tcp.mail.thonbecker.biz` with a 300-second TTL, alongside the staged
successor key's association. A live rollover test completed and rolled back to
the original key on November 28, 2026, and the post-cutover forced renewal test
succeeded on November 29, 2026 (certificate valid through February 27, 2027).
A stale TLSA record can prevent mail delivery.

The active private key is also backed up in the retained Secrets Manager
secret `mailcow/dane-current-key`, independently of the host and its snapshots.
Its stored bytes were verified against the active key on November 28, 2026.
The Mailcow host and deploy role are not granted access to this backup. Secrets
Manager charges apply. Restoring it to a replacement host has not been tested.

A distinct unused successor key and CSR are staged on the Mailcow host at
`/var/lib/mailcow-dane/next-key/` (root-only). The key is not active. A
trusted certificate for that key is staged separately in
`/var/lib/mailcow-dane/next-certificate/`; it expires February 26, 2027 and
must be renewed before use if necessary. Issuing it did not alter the active
certificate. The key was staged after the latest automatic snapshot on November
27, 2026. A copy is stored in the retained Secrets Manager secret
`mailcow/dane-successor-key`; its retrieval and encrypted return to the host
were checked against the staged key without activating it. The Mailcow host
and deploy role are not granted access to the secret. Secrets Manager charges
apply. This verification does not test full host recovery. Never
regenerate the key after publication without retaining the old key and
observing DNS cache overlap.

`dane_candidate.py --cert <leaf.pem> --chain <chain.pem> --key <key.pem>`
validates a staged certificate against the system trust store, its private key,
the required Mailcow and MTA-STS hostnames, and a minimum seven-day lifetime.
It does not publish DNS, verify propagation, or install a certificate.

`dane_stage.py <absolute-new-directory>` creates a private RSA key and CSR for
those hostnames in a new mode-0700 directory, without overwriting an existing
directory or contacting a CA. Protect and back up the private key before using
it. `--reuse-key <private-key>` copies an owned, mode-0600 private key into
the new directory and creates a CSR for the same key, for testing renewal
without rotation. This staging helper is not a DNS rollover or activation guard.

`dane_issue.py <absolute-new-directory> --staging-ca <root.pem>` uses that
helper and the reserved Cloudflare token to obtain and validate a Let's Encrypt
**staging** certificate using DNS-01. It uses a pinned Certbot container,
temporarily writes the token to a mode-0600 file in the private candidate
directory, and removes that file and the container on ordinary exit or error.
The staging root must be obtained from Let's Encrypt and used only for testing;
never add it to the system trust store. The staging certificate is untrusted
and must never be installed. An abrupt machine failure can leave the temporary
credential file, container or challenge records; inspect and remove those
explicitly. Certbot cleanup can fail independently of issuance, so verify
challenge records after the run. The tool does not activate a certificate or
publish TLSA and is not automated renewal. Its optional `--reuse-key` exercises
same-key renewal against the staging CA.

The explicit `--production` option instead obtains a publicly trusted
certificate and validates it using the system trust store, without installing
it. Production issuance is subject to Let's Encrypt rate limits; do not
repeatedly issue certificates. It creates DNS-01 challenge records but does not
write TLSA records or modify Mailcow. The optional `--reuse-key` also works
with production issuance. This alone is not automated renewal or a safe
cutover; do not activate a candidate until all rollout safeguards are in place.

`dane_renewal.py` provides a tested same-key certificate replacement primitive:
it validates the candidate and active key, saves the previous certificate,
then atomically replaces `cert.pem` without changing `key.pem`. It does not
disable other writers, reload Mailcow, schedule renewal, or recover from a
failed reload. It is installed on the host as part of the renewal driver, but
is not itself a cutover mechanism.

`dane_renew_driver.py` connects production issuance, same-key installation and
container restart, with a durable pending marker to retry interrupted restarts.
After restarting, it compares the served leaf certificate to `cert.pem` on
local SMTP ports 25, 587 and 465, IMAPS port 993 and HTTPS port 443, both with
mail hostname SNI and without SNI. A failed check leaves the marker for retry.
Mailcow Postfix uses a separate hostname-specific SNI certificate, so the
driver synchronizes that same-key certificate before restarting services and
repeats the synchronization when recovering an interrupted reload.
Before a reload or issuance, and again before installation, the driver checks
that the root and SNI certificates and keys use the same public key. It also
requires DNSSEC-validated TLSA answers from both 1.1.1.1 and 8.8.8.8: both
must report absence, or both must include the active key. A DNS failure,
disagreement about presence, or key mismatch stops the run. These checks do
not prevent other writers from changing keys or prove that cached TLSA answers
have expired; they are not a rollover guard.
The optional root-owned mode-0600 marker `/var/lib/mailcow-dane/tlsa-required`
changes validated TLSA absence from an accepted pre-DANE state into a renewal
failure. Before publishing TLSA, the rollout must durably create this marker
and preserve it in recovery. It must not be removed to work around an outage:
cached TLSA records can remain effective after DNS deletion. This marker is
present on the running host.

`dane_key_switch.py` is a manual key-switch and recovery helper. It never
changes DNS. Before using it, back up both private keys independently,
publish both `3 1 1` associations, and verify DNSSEC on both resolvers. The
operator must establish the largest historical positive and negative DNS TTL
and keep both associations continuously published. For the initially absent
TLSA RRset, the observed negative SOA TTL is 1800 seconds; with a new TTL of
300 seconds, start observation with `observe --max-ttl 1800 --cache-seconds
3600`. Recheck these assumptions for each future rollover. Observation must
be repeated after a reboot, and activation must wait the full interval.

Run the installed helper as root with `activate` after the wait. It pauses
Mailcow maintenance timers, retains the original SSL directory as
`data/assets/ssl.dane-switch`, atomically exchanges complete SSL directories,
recreates all five SSL-mounted containers, and checks the served certificates.
If interrupted, run `resume` or `rollback`; do not remove either TLSA record.
Inspect `/var/lib/mailcow-dane/key-switch.json` and the preserved directory
before any manual intervention. During a switch, a Docker startup guard can
delay **all** Docker services if DNS validation fails. The helper sends SNS
notifications, but a sudden crash does not itself send an immediate alert.
Tests exercise interruption and rollback with isolated Docker mounts; they do
not prove host reboot, systemd, DNS, SNS, or full replacement-host recovery.
The live switch and rollback both succeeded, including real inbound delivery
with each key and DNSSEC DANE checks before and after rollback. The original
key is active; `ssl.dane-switch` preserves the successor tree, and
`key-switch.json` is in the `rolled-back` phase. Both DNS records and both
independent Secrets Manager backups must remain. The helper will refuse a new
observation until an operator reviews and archives that completed state and
the preserved tree; do not delete them merely to start another switch.

It requires internal ACME to be disabled and refuses if either the resolved
Compose configuration or any existing Docker container has a writable mount
of the SSL directory. The installed Compose override makes the internal ACME
container's SSL mount read-only, and internal ACME is disabled. The driver
is installed and scheduled. The checks are point-in-time checks,
not permanent guards against changed Compose files, independently created
containers, or host processes writing certificates. A coordinated cutover
must prevent those writers. Renewal failures and DNS cleanup also need
independent alerts. The driver removes its candidate directory, including the
copied private key, after ordinary success or failure. Abrupt termination can
leave candidate material and a Certbot container behind. At its next run the
driver first removes its labeled renewal containers and then removes marked
private scratch directories. If container removal fails, it preserves the
scratch directory for a later retry instead of deleting a live container mount.
An interrupted DNS-01 challenge can still leave
Cloudflare records, which must be reviewed separately. The cleanup does not
prove that a Docker API request interrupted during creation cannot race it.
The optional `--token-file` reads a `{"token":"..."}` JSON from a private
regular file owned by the executing user (used for offline testing or manual
overrides). By default, `dane_issue.py` and `mailcow-dane-renew.service` read
`mailcow/dane-cloudflare-dns` directly from Secrets Manager using the
`mailcow-instance` reader credentials in `/etc/mailcow/reader-*` (and restore
the process environment before invoking Certbot), so rotating the token in
Secrets Manager takes effect on the next renewal without copying a static file
to the host.

`mailcow-dane-renew.service` and `mailcow-dane-renew.timer` provide hourly
renewal checks reading `mailcow/dane-cloudflare-dns` from Secrets Manager. They
are installed and the timer is active on the current host. Certificate writer
checks are point-in-time checks; the switch helper coordinates the maintenance
timers during a switch.
The renewal unit's failure handler publishes a message to the existing
`personal-server-alerts` topic, using the Mailcow reader credentials. If
publishing fails, the alert service itself fails and logs the error in
`journalctl -u mailcow-dane-renew-alert.service`.
Issuance failures also leave a root-only, token-redacted diagnostic in
`/var/lib/mailcow-dane/last-issuance-error.log`. The one-time post-cutover
forced renewal timer (`mailcow-dane-verify-renewal.timer`) completed on
November 29, 2026, renewing the certificate through February 27, 2027. The
hourly renewal timer renews automatically within 30 days of expiry.

`cutover-external-acme.sh` is a one-time external-ACME cutover helper for use
only while DNSSEC confirms production TLSA is absent. It requires the
root-only pre-cutover backup and unchanged Mailcow configuration, root and
hostname-specific certificates, and keys; it refuses an existing Compose override. It pauses the existing
maintenance timers, installs the read-only ACME mount, forces a same-key
renewal and enables its timer. On ordinary failure it attempts to restore the
backup and restarts the maintenance timers; an interrupted host or failed
rollback still requires manual recovery. This is not a DANE activation or
rotation guard.

The cutover succeeded on November 28, 2026 after an initial attempt rolled
back because Postfix served its separate SNI certificate. The active
certificate was subsequently renewed on November 29, 2026 and expires February
27, 2027. Local SNI and non-SNI certificate checks passed on all five ports,
and public SMTP checks passed through two DNSSEC resolvers. One subsequent
check of port 587 timed out; a repeat passed. Investigate recurring timeouts
rather than treating a failed check as success.
The root-only `/var/lib/mailcow-dane/external-acme-enabled` marker makes
`mailcow-apply` refuse to bootstrap or rewrite a missing or unsafe
`mailcow.conf` while external ACME is in use. In addition, a fresh-host
bootstrap in `user-data.sh` checks DNSSEC-validated DoH resolvers (Cloudflare
and Google) for `_25._tcp.mail.thonbecker.biz` `TLSA` and refuses to create a
new `SKIP_LETS_ENCRYPT=n` configuration if any TLSA record is published or
cannot be verified absent. That prevents a replacement host from generating an
unpinned key while live TLSA records exist in DNS. The marker must remain in
place across reboots and restores; removing it is a deliberate recovery
operation, not an automated rollback. It is not a guard against other host-side
writers.

`python3 .infrastructure/mailcow/dane_verify.py` performs a read-only check
using `delv` and `openssl`: it requires a DNSSEC-validated MX, address records,
and `3 1 1` TLSA RRset, verifies SMTP STARTTLS on every address with SNI, and
checks the default no-SNI certificate's public key against the same RRset.
It reports failure while the TLSA record is absent. This manual check is not
monitoring or a rollover guard.

`dane_monitor.py` is a read-only probe for DNSSEC, SMTP certificate trust,
hostnames and a 21-day expiry threshold, both with and without SNI. The
current Mailcow ACME image attempts renewal at 30 days, so a failed renewal
should result in an alert before expiry, rather than only seven days before.
This is not a direct check of ACME errors. The monitor
expects a DNSSEC-validated absence of TLSA by default; `--expect-tlsa` instead
requires TLSA and checks it against SMTP. The Mailcow certificate monitor
workflow is configured to run from a GitHub runner every 20 minutes and open
an assigned GitHub issue on failure. Manual success and incident creation
have been verified, and a scheduled run has succeeded. GitHub
scheduling can be delayed or disabled; the schedule avoids the start of each
hour to reduce congestion, but does not guarantee execution. Also,
issue notifications depend on the owner's GitHub notification settings. The
monitor does not check whether the workflow itself stops running. It does not guard
activation or implement rollover.

An independent AWS Lambda probe runs every 20 minutes and checks the public MX,
SMTP submission certificates on port 587, and TLSA state through Cloudflare and
Google DNS-over-HTTPS. AWS restricts outbound port 25, so this probe does not
verify that the actual inbound SMTP port 25 is serving the same certificate;
the separate public GitHub probe covers port 25.
It trusts those resolvers' authenticated DNSSEC validation results rather than
validating DNSSEC locally. CloudWatch alarms report probe failures
or missing invocations to the existing `personal-server-alerts` SNS topic,
whose email subscription is `thon.becker@gmail.com`. This adds Lambda,
CloudWatch and SNS usage charges. The Lambda's `EXPECT_TLSA` is `true`.
Its `EXPECTED_TLSA_KEYS` contains the exact two public SPKI digests: it alerts
if either association disappears or another association is added. A planned
future key rotation must coordinate the expected set in `mailcow-stack.ts`
with DNS propagation; temporary alerting may occur during the transition.
Neither monitor prevents unsafe key changes.
The SNS topic policy belongs to the separate `PersonalAwsDailyHealth`
CloudFormation stack. Its `AllowMailcowCertificateAlarms` statement was added
to that stack's deployed template for the two current Mailcow alarm ARNs.
Preserve the statement when updating that stack, and update it if the alarms
are replaced; otherwise CloudWatch cannot send the notifications. A test
alarm successfully published to the topic on November 28, 2026.
The separate daily infrastructure report and its checker alarms are enabled
in `PersonalAwsDailyHealth`. Its inventory covers vaultwarden, homeassistant,
personal-web, and mailcow (including their SSM heartbeats), the ente and
searxng container services, and personal-database. OpenCloud and OnlyOffice
were removed from that report after their retirement. The status page checks
service endpoints, but not SMTP, DANE, database privacy, or SSM heartbeats.

The scheduled job expects no TLSA unless the repository variable
`MAILCOW_DANE_EXPECT_TLSA` is explicitly `true`; it is now `true`. An unexpected TLSA, a missing expected
TLSA, or any other variable value fails the check. Manually dispatched probes
do not create incidents unless the `create_test_alert` input is selected.

The hardening installer skips its MTA-STS-triggered ACME restart when
`SKIP_LETS_ENCRYPT=y` in `mailcow.conf`; it leaves its restart stamp untouched
so internal ACME can be resumed later. This does not disable ACME or install
external renewal. The revised installer was run on the existing Mailcow host;
the previous hardening script is saved at
`/var/lib/mailcow-dane-prep/mailcow-hardening.before-external-acme`.
User data still runs only at first boot.

`dane_key_guard.py` is an additional read-only preflight. It requires the
live DNSSEC-validated TLSA RRset to contain the same public key used by the
default certificate, default key, per-domain certificate and key, and shared
ACME key. It fails if any of them differ or are missing. It is not installed
on the host and does not intercept startup, renewal, or key changes. It also
requires both certificates to match the mail hostname and remain valid for at
least seven days. It fails
while no TLSA is published and must not be used as evidence that activation
is protected.

`bash .infrastructure/mailcow/dane_acme_behavior_test.sh` runs the currently
deployed ACME image in an isolated Docker container with simulated issuance and
no network or host mounts. It demonstrates that normal renewal reuses the
per-domain key, but a missing per-domain key causes the shared key to be used.
It also verifies that starting this image with `SKIP_LETS_ENCRYPT=y` does not
create a fallback certificate or keys. The test does not exercise production
ACME, a real CA, Docker restart ordering, or a safe key-rotation procedure.
Check the actual running image again after updates.

`dane_rollover_test.py` exercises a local SMTP STARTTLS server with generated
test keys and OpenSSL DANE validation. It verifies old/new overlap, rejection of
an unpublished key, and the loss of rollback once the old association is
removed. It does not test DNS propagation, production certificates, or
activation.

`dane_mount_behavior_test.py` exchanges two test directories atomically on
Linux and checks Docker's read-only bind mount before and after restart and
rollback. The running Mailcow services use restart policy `always`; existing
mounts retain the old directory while restarted containers mount the new one.
This isolated test is not a production activation mechanism. ACME still has a
writable mount, and ordering, persistence, DNS overlap and recovery are not
implemented.

### SES Easy DKIM

Three CNAMEs. The tokens do not exist until the stack creates the identity. Read these outputs and publish each as a DNS-only CNAME:

- `SesDkimToken1Name` → `SesDkimToken1Value`
- `SesDkimToken2Name` → `SesDkimToken2Value`
- `SesDkimToken3Name` → `SesDkimToken3Value`

The name looks like `<token>._domainkey.thonbecker.biz`. The target looks like `<token>.dkim.amazonses.com`.

### Custom MAIL FROM

| Name | Type | Value | Proxy |
| --- | --- | --- | --- |
| `bounce` | MX | `10 feedback-smtp.us-east-1.amazonses.com` | DNS only |
| `bounce` | TXT | `v=spf1 include:amazonses.com -all` | n/a |

`SesMailFromMxTarget` is that MX hostname. Do not use `bounce` as a mailbox domain.

### mailcow DKIM

mailcow generates this key on first start. It is not known in advance, so it is not in this repo. After the stack is up, copy the TXT from the mailcow UI (Configuration → ARC/DKIM keys) or from `/opt/mailcow-dockerized/data/dkim/keys/thonbecker.biz/`.

| Name | Type | Value |
| --- | --- | --- |
| `dkim._domainkey` | TXT | `v=DKIM1;k=rsa;t=s;s=email;p=<public key from mailcow>` |

SES DKIM uses different selectors, so both TXT records stay.

### Reverse DNS

`AWS::Lightsail::StaticIp` has no reverse-DNS property, and the Lightsail API cannot set a PTR. CDK does not create this record. Set it with the AWS support form after the DNS-only A record `mail.thonbecker.biz` points at `184.195.87.6` (`mailcow-ip`).

The form is [Request to remove email sending limitations](https://support.console.aws.amazon.com/support/contacts#/rdns-limits). Sign in as the account root user. The same form lifts the default outbound port 25 quota. Outbound mail from this host still uses the SES relay. The PTR is what inbound servers see for the MX.

1. Open the Lightsail console in `us-east-1` as the root user, then open the form.
2. Email address: the account address already filled in, or `thon.becker@gmail.com`.
3. Use case: personal mail for `thonbecker.biz`. Inbound MX is Lightsail instance `mailcow`, static IP `mailcow-ip` (`184.195.87.6`). Outbound mail is relayed through Amazon SES and is not sent directly from the instance. The A record `mail.thonbecker.biz` already points at that address. Please set the PTR and forward-confirmed reverse DNS.
4. Elastic IP address: `184.195.87.6`.
5. Reverse DNS record: `mail.thonbecker.biz`.
6. Submit. AWS sends a request id. A reply can take up to 48 hours.

Confirm with `dig -x 184.195.87.6`. The answer should be `mail.thonbecker.biz`. Deleting `mailcow-ip` later requires a second support request to remove the PTR first.

CalDAV and CardDAV for this domain are served by OpenCloud Radicale at `https://files.thonbecker.biz`, not by mailcow. Do not publish `_caldavs` or `_carddavs` SRV records pointing at `mail.thonbecker.biz`.

## SES production access

A new SES account is in the sandbox. The domain identity and DKIM can be created there. SES will refuse mail to unverified recipients until production access is granted.

1. Open Amazon SES in `us-east-1`.
2. Request production access. This is personal mail for `thonbecker.biz`, low volume, sent only through the mailcow relay.
3. Wait until the account is out of the sandbox and the domain identity is verified. Verification follows the three DKIM CNAMEs.

## Cutover from Cloudflare Email Routing

Do this only after the A record is DNS-only, Let's Encrypt has issued for `mail.thonbecker.biz`, the two mailboxes exist, a test message to an external mailbox you control has gone out through SES, and `postconf -h relayhost` inside `postfix-mailcow` is `[email-smtp.us-east-1.amazonaws.com]:587`.

1. Export the current Email Routing rules and destination addresses. Addresses other than `thon@` and `wendy@` stop working when routing is disabled.
2. Lower the TTL on the existing MX and SPF records a day ahead if you can.
3. Publish the SES DKIM CNAMEs and the `bounce` MX and TXT first. Those do not affect Email Routing.
4. In Cloudflare, disable Email Routing for `thonbecker.biz`. Disabling it releases the Cloudflare MX records (`route*.mx.cloudflare.net`).
5. Immediately set the apex MX to `10 mail.thonbecker.biz`.
6. Replace the apex SPF. Remove `include:_spf.mx.cloudflare.net`. The value is `v=spf1 include:amazonses.com -all`.
7. Publish DMARC, autodiscover, autoconfig, the SRV records, and the mailcow DKIM TXT if they are not already there.
8. Send mail to `thon@thonbecker.biz` and `wendy@thonbecker.biz` from an outside account. Send mail out from each mailbox to an outside account. Confirm the received headers show SES and that DMARC passes via DKIM.
9. Rollback, if mailcow is not receiving: re-enable Cloudflare Email Routing. Cloudflare puts its MX records back. Restore the previous SPF (`include:_spf.mx.cloudflare.net`) if you still need routing to send.

## Firewall

The Lightsail firewall allows TCP 25, 465, 587, 993, 80, and 443 from the internet. TCP 22 allows the `lightsail-connect` alias only. ufw stays off. POP3 (110/995), cleartext IMAP (143), and ManageSieve (4190) are not opened. IMAP clients use 993. `mail.thonbecker.biz` stays DNS-only, so 443 cannot be limited to Cloudflare. `PutInstancePublicPorts` replaces the whole set on deploy, which closes 143 and 4190 if they were opened earlier.


## Extra ClamAV signatures

`mailcow-hardening` adds low-false-positive Sanesecurity databases to `data/conf/clamav/freshclam.conf` and lets freshclam download them. Mailcow's clamd container already rsyncs `junk.ndb`, `jurlbl.ndb`, `jurbla.ndb`, `phish.ndb`, `phishtank.ndb`, `scam.ndb`, `spamimg.hdb`, `blurl.ndb`, `rogue.hdb`, `sanesecurity.ftm`, and `sigwhitelist.ign2`. The extra set is MiscreantPunch099 Low, porcupine, bofhland malware hashes and URLs, malwarehash, hackingteam, winnow malware links, shelter, and bofhland phishing URLs. Spam, foxhole, badmacro, and the discontinued stub files are not added. The extra files are about 1 MB. The timer refuses the set if those files grow past 800 MB, which keeps the RAM increase under about 1 GB.

A mailcow update can replace `freshclam.conf`. The timer writes the block back. It does not run `update.sh`.

## Mailcow release check

The `mailcow-update-check` job in `.github/workflows/deploy.yml` runs every Monday at 15:00 UTC. It compares `gitRef` in `.infrastructure/lib/config.ts` with the latest `mailcow/mailcow-dockerized` release. When they differ it opens a pull request that changes only that pin. Merging the pull request does not update `/opt/mailcow-dockerized` and does not run `update.sh`. Run Mailcow's own update on the host when you want that release.

## Hardening timer

`mailcow-apply` does not gain this work by itself. `mailcow-hardening.timer` runs `/usr/local/sbin/mailcow-hardening` every five minutes until the databases, the `tlsrpt@` alias, and the MTA-STS policy are in place, then it keeps them there. User data installs the timer on first boot. The instance that is already running does not re-run user data. Paste `.infrastructure/mailcow/install-hardening.sh` once over Lightsail browser SSH:

```bash
sudo bash install-hardening.sh
```

Do not replace the instance. The log is `/var/log/mailcow-hardening.log`.


## Apply-script regression checks

From `.infrastructure/`, run:

```bash
python3 -m unittest discover -s mailcow -p '*_test.py' -v
```

These offline tests exercise the embedded SES apply logic and first-start shell
ordering with mocked Docker commands. They do not fetch secrets or contact AWS,
Docker, or a mail server. Postmap must use `compose exec -T` in the running
Postfix service: `compose run` creates a duplicate container and collides with
Mailcow's fixed IP. The apply script waits for exec readiness before mapping and
after the existing restart, and only records the SES hash after relay validation.

Changing `user-data.sh` does not update an already-running host. Installation of
the revised `/usr/local/sbin/mailcow-apply`, its live execution/restart, and mail
send/receive verification require a separately approved maintenance action. Do
not rerun the complete first-boot script or Mailcow `update.sh` to install this fix.
