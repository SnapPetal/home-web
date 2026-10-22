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
| `_imap._tcp` | SRV | `0 1 143 mail.thonbecker.biz` | n/a |
| `_imaps._tcp` | SRV | `0 1 993 mail.thonbecker.biz` | n/a |
| `_sieve._tcp` | SRV | `0 1 4190 mail.thonbecker.biz` | n/a |

SPF authorizes Amazon SES only. The Lightsail host is not an allowed sender. Outbound mail is forced through `email-smtp.us-east-1.amazonaws.com:587` by Postfix `relayhost`, and mailcow's sender-dependent transport map is cleared so it cannot bypass that hop.

`aspf=r` matches the custom MAIL FROM subdomain. `adkim=s` matches SES Easy DKIM, which signs `d=thonbecker.biz`. Leave DMARC at `p=none` until reports look clean, then change it to `p=quarantine`.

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

Set the Lightsail static IP's rDNS to `mail.thonbecker.biz` after the A record exists. Lightsail calls this reverse DNS on the static IP. Inbound servers and SES both behave better when the PTR matches the A record.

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

The Lightsail firewall allows TCP 25, 465, 587, 143, 993, 4190, 80, and 443 from the internet. TCP 22 allows the `lightsail-connect` alias only. ufw stays off. POP3 (110/995) is not opened. The MCP server does not add a port. `mail.thonbecker.biz` stays DNS-only, so 443 cannot be limited to Cloudflare. The `mcp-mail` vhost allows Cloudflare source addresses only.

## MCP server

`mailcow-mcp/` is an IMAP MCP server for `thon@thonbecker.biz`. It runs as a container on this instance and is reached at `https://mcp-mail.thonbecker.biz/mcp`. It can list folders, search, read, and append a draft. It does not send mail and it has no delete, move, or flag tools.

`mailcow/mcp-token` is the bearer token. Secrets Manager rotates it every 30 days. `AWSCURRENT` is the token to send. `AWSPREVIOUS` stays valid until the next rotation. `server-bot-readonly` can `GetSecretValue` and `DescribeSecret` on that secret only. `server-bot-operator` can those two actions plus `RotateSecret` on that secret only.

`mailcow/mcp-app-password` is the IMAP-only app password. It has no rotation schedule. `server-bot-operator` can `GetSecretValue` and `DescribeSecret` on it. `server-bot-readonly` cannot. Do not rotate it. A rotated value stops working until Mailcow is given the same password.

User data does not install the container. After the first deploy, paste `.infrastructure/mailcow/install-mcp.sh` once over Lightsail browser SSH. Later image publishes update `mailcow/mcp-image`, and `mailcow-mcp-apply.timer` pulls the digest. Do not replace the instance. Do not open port 22.

### One-time steps

1. Deploy `mailcow-stack`. The workflow also pushes the MCP image. Note `StaticIpAddress`. It is the existing `mailcow-ip`.
2. In the mailbox UI for `thon@thonbecker.biz`, create an app password with IMAP only. Put that value in `mailcow/mcp-app-password` field `password`. Leave `username` as `thon@thonbecker.biz`. Do not turn on rotation.
3. Create a Cloudflare Origin CA certificate for `mcp-mail.thonbecker.biz`. A wildcard `*.thonbecker.biz` certificate also matches. Put the PEM in `mailcow/mcp-origin` fields `originCert` and `originKey`. Set `cutoverReady` to `yes`.
4. Create a proxied A record `mcp-mail` pointing at `StaticIpAddress`. SSL mode Full (strict). Do not enable Cloudflare Access. Do not proxy `mail`.
5. On the `mailcow` host, Lightsail browser SSH as `ubuntu`: `sudo bash install-mcp.sh`. The script is `.infrastructure/mailcow/install-mcp.sh`.
6. Assistants assume `server-bot-readonly` or `server-bot-operator` and call `GetSecretValue` on `mailcow/mcp-token`. Send `Authorization: Bearer <token>` to `https://mcp-mail.thonbecker.biz/mcp`.

`operator` can call `RotateSecret` on `mailcow/mcp-token` when a token should be replaced before the 30-day schedule. That does not rotate the app password.
