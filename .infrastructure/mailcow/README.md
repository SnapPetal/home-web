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

mailcow 2026-09 serves the policy. `mailcow-hardening` writes mode `testing`, MX `mail.thonbecker.biz`, and max age 86400, then pins the policy id to `20261022000100`. That id is `mtaStsId` in `.infrastructure/lib/config.ts`. The policy URL is `https://mta-sts.thonbecker.biz/.well-known/mta-sts.txt`. Publish these before expecting a certificate. `mta-sts` stays DNS only so Let's Encrypt HTTP-01 reaches the instance. Do not proxy it.

| Name | Type | Value | Proxy |
| --- | --- | --- | --- |
| `_mta-sts` | TXT | `v=STSv1; id=20261022000100;` | n/a |
| `mta-sts` | CNAME | `mail.thonbecker.biz` | DNS only |
| `_smtp._tls` | TXT | `v=TLSRPTv1; rua=mailto:tlsrpt@thonbecker.biz` | n/a |

`tlsrpt@thonbecker.biz` is an alias of `thon@thonbecker.biz`, created by the same timer. Reports are mail. There is no separate TLS-RPT mailbox to read.

`testing` asks senders to report TLS failures and not to reject mail. To switch to `enforce` later:

1. In `.infrastructure/lib/config.ts`, set `mtaStsMode` to `enforce` and set `mtaStsId` to a new 14-digit value. Any new value works. A timestamp such as `20261115090000` is enough.
2. Deploy `mailcow-stack`. The runtime filler writes the new mode and id into `mailcow/runtime` on every update. `mailcow-hardening.timer` must already be installed (paste `install-hardening.sh` once on a host that booted before this change). The timer applies the new fields. Do not run `update.sh`.
3. Change the `_mta-sts` TXT to `v=STSv1; id=<that new id>;` in the same change. Senders keep the previous policy until `max_age` (86400 seconds) expires.
4. Leave `_smtp._tls` as it is. Watch mail to `tlsrpt@` before considering the policy settled.

The certificate name is requested only while the policy is active and `mta-sts.thonbecker.biz` resolves to this host. The timer restarts `acme-mailcow` once per policy id after that DNS match, so the name is not left until the daily ACME sleep ends.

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

The Lightsail firewall allows TCP 25, 465, 587, 993, 80, and 443 from the internet. TCP 22 allows the `lightsail-connect` alias only. ufw stays off. POP3 (110/995), cleartext IMAP (143), and ManageSieve (4190) are not opened. IMAP clients use 993. The MCP server does not add a port. `mail.thonbecker.biz` stays DNS-only, so 443 cannot be limited to Cloudflare. The `mcp-mail` vhost allows Cloudflare source addresses only. `PutInstancePublicPorts` replaces the whole set on deploy, which closes 143 and 4190 if they were opened earlier.

## MCP server

`mailcow-mcp/` is an IMAP MCP server for `thon@thonbecker.biz`. It runs as a container on this instance and is reached at `https://mcp-mail.thonbecker.biz/mcp`. It can list folders, search, read, and append a draft. It does not send mail and it has no delete, move, or flag tools.

The MCP server uses **Cloudflare Access Managed OAuth**. Each request must have a signed `Cf-Access-Jwt-Assertion` for this application's audience and an allowed user email. ChatGPT signs in through Access and renews its OAuth access without copying a rotating AWS secret. CDK preserves the old `mailcow/mcp-token` resources and IAM read permission while `MAILCOW_MCP_OAUTH_READY` is unset, so a preparatory deployment cannot break the current server. Setting that flag to `yes` removes the rotation schedule, Lambda, and runtime read permission, and enables publication of the OAuth-only image. The old secret has `RETAIN`; it is left in AWS but the new image does not read or accept it.

`mailcow/mcp-app-password` is the IMAP-only app password. It has no rotation schedule. Do not rotate it. A rotated value stops working until Mailcow is given the same password.

User data does not install the container. After the first deploy, paste `.infrastructure/mailcow/install-mcp.sh` once over Lightsail browser SSH. Later image publishes update `mailcow/mcp-image`, and `mailcow-mcp-apply.timer` pulls the digest. Do not replace the instance. Do not open port 22.

### One-time steps

1. Deploy `mailcow-stack`. Note `StaticIpAddress`. It is the existing `mailcow-ip`. MCP image publishing is gated until the Access migration is ready.
2. In the mailbox UI for `thon@thonbecker.biz`, create an app password with IMAP only. Put that value in `mailcow/mcp-app-password` field `password`. Leave `username` as `thon@thonbecker.biz`. Do not turn on rotation.
3. Create a Cloudflare Origin CA certificate for `mcp-mail.thonbecker.biz`. A wildcard `*.thonbecker.biz` certificate also matches. Put the PEM in `mailcow/mcp-origin` fields `originCert` and `originKey`. Set `cutoverReady` to `yes`.
4. Create a proxied A record `mcp-mail` pointing at `StaticIpAddress`. SSL mode Full (strict). Do not protect or proxy `mail`.
5. Before applying the new image, configure the Access application for `mcp-mail.thonbecker.biz`, turn on Managed OAuth, and limit its Allow policy to `thon.becker@gmail.com` using the existing one-time PIN identity provider. Do not use an Everyone policy. Copy the application's AUD tag.
6. On the host, create `/etc/mailcow-mcp/access.json` with the non-secret settings below. The installer reads this file each time it writes the compose override. Keep it root-owned and do not put an OAuth token or password in it.

   ```json
   {
     "issuer": "https://withered-dream-fb5a.cloudflareaccess.com",
     "audience": "95ff3703069bc8be68feee4412f2c40eaa0d417a89a460946098494196f3a242",
     "allowedEmails": ["thon.becker@gmail.com"]
   }
   ```

7. Run the updated `install-mcp.sh` on the existing host, set the Deploy job environment setting `MAILCOW_MCP_OAUTH_READY` to `yes`, then publish the new image with the deploy workflow. Until that setting is `yes`, the MCP image publish step skips the new image so a normal push cannot deploy it ahead of the Access setup. For a local publish, export `MAILCOW_MCP_OAUTH_READY=yes` only after the same setup. A new image alone does not update the host's installed apply script. The installer refuses missing or invalid Access settings. During the authentication cutover MCP access may be briefly unavailable; normal Mailcow webmail, IMAP, and SMTP are unaffected.
8. Configure ChatGPT's Mailcow plugin with `https://mcp-mail.thonbecker.biz/mcp` and **OAuth**, replacing its old API-key authentication configuration. Complete the Access sign-in. Verify tools can be listed and an allowed account can list folders; verify an unauthenticated request and a disallowed identity cannot use MCP.

The production Access application is `c4463384-d97c-44ae-85f8-cf5cd2e05f4a`; its public destination is only `mcp-mail.thonbecker.biz`. The deployment workflow now sets the readiness flag to `yes`. The application allows only `thon.becker@gmail.com` through the one-time PIN identity provider, and DCR redirect URIs are limited to `https://chatgpt.com/*`.

The new image deliberately has no shared-token fallback. Do not deploy it before the Access application and host settings are ready. Existing MCP clients must switch to OAuth. With `MAILCOW_MCP_OAUTH_READY=yes`, CDK removes the old rotation schedule and Lambda on deployment while retaining the old secret; once the new connection is verified, the unused retained secret can be scheduled for deletion separately. Do not delete or rotate `mailcow/mcp-app-password`.

Cloudflare manages MCP access-token lifetimes. Changing those tokens does not change the Mailcow IMAP app password.

## Extra ClamAV signatures

`mailcow-hardening` adds low-false-positive Sanesecurity databases to `data/conf/clamav/freshclam.conf` and lets freshclam download them. Mailcow's clamd container already rsyncs `junk.ndb`, `jurlbl.ndb`, `jurbla.ndb`, `phish.ndb`, `phishtank.ndb`, `scam.ndb`, `spamimg.hdb`, `blurl.ndb`, `rogue.hdb`, `sanesecurity.ftm`, and `sigwhitelist.ign2`. The extra set is MiscreantPunch099 Low, porcupine, bofhland malware hashes and URLs, malwarehash, hackingteam, winnow malware links, shelter, and bofhland phishing URLs. Spam, foxhole, badmacro, and the discontinued stub files are not added. The extra files are about 1 MB. The timer refuses the set if those files grow past 800 MB, which keeps the RAM increase under about 1 GB.

A mailcow update can replace `freshclam.conf`. The timer writes the block back. It does not run `update.sh`.

## Mailcow release check

`.github/workflows/mailcow-update-check.yml` runs every Monday at 15:00 UTC. It compares `gitRef` in `.infrastructure/lib/config.ts` with the latest `mailcow/mailcow-dockerized` release. When they differ it opens a pull request that changes only that pin. Merging the pull request does not update `/opt/mailcow-dockerized` and does not run `update.sh`. Run Mailcow's own update on the host when you want that release.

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
