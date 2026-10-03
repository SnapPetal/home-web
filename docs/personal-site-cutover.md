# Personal site cutover

Phase 3 is this checklist. It does not change infrastructure or the application. Do it only after phase 1 and phase 2 are deployed, `personal-web/runtime` is filled in, and the new instance has the jar on disk with `cutoverReady` still `no`.

The live names stay on the old server until the DNS switch below. `e.thonbecker.biz` is the PostHog proxy. Leave that record alone.

## Before the window

1. Confirm CloudFront serves the static site on the distribution domain (apex page, portrait, favicon, `/tankgame/`).
2. Confirm the instance has `/opt/personal-web/personal-web.jar` and the Origin CA files. Nginx is installed. Spring Boot is stopped because `cutoverReady` is `no`.
3. Create the Origin CA certificate for `app.thonbecker.biz` and `booking.thonbecker.biz` if it is not already in the secret.
4. Set Cloudflare SSL/TLS to Full (strict) for the zone.
5. Plan to keep the old server running. Do not stop `personal-website` until the new process is the only one that should write `dbmaster`.

## DNS switch

In Cloudflare, proxied:

| Name | Record | Target |
| --- | --- | --- |
| `thonbecker.biz` | CNAME | CloudFront distribution domain (`DistributionDomainName` on `personal-site-stack`) |
| `www.thonbecker.biz` | CNAME | Same distribution domain |
| `app.thonbecker.biz` | A | Static IP `personal-web-ip` |
| `booking.thonbecker.biz` | A | Same static IP |

Leave `e.thonbecker.biz` as it is.

Then, in one window:

1. Stop the old `personal-website` container so it no longer writes `dbmaster`.
2. Set `cutoverReady` to `yes` in `personal-web/runtime`. The instance timer starts Spring Boot within about a minute.
3. Save the DNS edits above.

Rows written to `dbmaster` after this point stay there if DNS is moved back. DNS rollback does not undo database writes.

## Verification

- `https://thonbecker.biz` loads the static page. The experience count, the verse, and the dad joke come from `https://app.thonbecker.biz`.
- `https://www.thonbecker.biz` matches the apex.
- `https://thonbecker.biz/tankgame/` loads the Godot export.
- `https://app.thonbecker.biz` redirects `/` to the apex and serves the app routes, including a WebSocket path.
- `https://booking.thonbecker.biz` redirects `/` to `/booking` and the booking page loads.
- `https://e.thonbecker.biz` still answers as the PostHog proxy.

## Keep the old server

Leave the old server in place for a few days. Do not decommission it in the same window as the DNS switch.

## Rollback

1. Point apex, `www`, `app`, and `booking` back at the old server.
2. Set `cutoverReady` back to `no` and stop `personal-web` on the new instance (`systemctl stop personal-web`). Stop `personal-web-apply.timer` as well, or the timer will start the service again while the flag is `yes`.
3. Start the old `personal-website` container.

Do not run both copies at once. They share `dbmaster`.

A bad jar, with DNS still on the new instance: stop `personal-web-apply.timer`, copy `/opt/personal-web/personal-web.jar.previous` over `/opt/personal-web/personal-web.jar`, and `systemctl restart personal-web`. Leave the timer stopped until the release bucket holds the jar you want. The timer installs the current S3 object on its next tick.

## Decommission

After a few days of the new site serving traffic:

1. Stop the old `personal-website` container and the old static vhost for these four names.
2. Remove the old host's deploy secrets (`LIGHTSAIL_HOST`, `LIGHTSAIL_USER`, `LIGHTSAIL_SSH_KEY`) only after the container workflow is no longer used.
3. Leave `personal-database` and `dbmaster` in place. This move does not replace that database.
4. Leave `e.thonbecker.biz` in place.
5. The shared server (about $84/month) stays until every other service on it has moved. This cutover does not retire it.
6. The hourly health lambda still watches `selfhosted-stack`. Point it at `personal-web` only when that old instance is stopped.
