# OpenCloud MCP

Separate MCP service for OpenCloud files and Radicale calendars, using the existing HTTPS APIs on `files.thonbecker.biz`. Files are read-only. Calendar tools list/read/query resources and create, update, or delete events. Mutations have MCP annotations that require approval under ChatGPT's Allow low-risk setting; tool descriptions require confirmation. These annotations are client hints, not a server-side approval mechanism. Do not select unrestricted tool permissions if approval is desired.

Updates and deletes require a strong ETag from a recent read. Creation uses `If-None-Match: *`. Updates preserve unrelated iCalendar properties. Invitations cannot be modified; recurring event edits must use a calendar client. Deleting a recurring resource deletes the complete series. New events accept UTC timestamps or all-day dates with an exclusive end. File reads support bounded UTF-8 text, JSON and XML only. Directory listings and calendar queries fail clearly rather than silently truncating oversized responses.

## Authentication

Use a dedicated OpenCloud app token belonging to `thonbecker`. Create a new AWS Secrets Manager secret `opencloud/mcp-app-token` with JSON fields `username` and `token`. Never paste the token into chat or commit it. Do not reuse the revoked Grokbot token or the booking application's token. The runtime reads this secret using the AWS default credential chain and refreshes it every five minutes. Give the service identity only `secretsmanager:GetSecretValue` on this secret.

OAuth clients (ChatGPT, Muse) authenticate through a Cloudflare Access MCP application on `mcp-files.thonbecker.biz`, configured for OAuth dynamic client registration and only the owner's email. Forward `Cf-Access-Jwt-Assertion` from Cloudflare to this service, and also forward the client's `Authorization: Bearer` token — the server accepts a signed Access JWT as either the assertion or a Bearer token, and validates an opaque Managed OAuth token (`oauth:…`, the form Muse sends) live against the Access userinfo endpoint. The server validates the signature, issuer, audience, expiry and owner email. Missing configuration fails closed. Never expose port 8080 publicly.

Required runtime variables:

- `CREDENTIAL_SECRET_ID=opencloud/mcp-app-token`
- `AWS_REGION=us-east-1`
- `CF_ACCESS_ISSUER=https://<team>.cloudflareaccess.com`
- `CF_ACCESS_AUDIENCE=<OpenCloud MCP app AUD>,<self-hosted app AUD for mcp-files.thonbecker.biz>` — comma-separated; an assertion for either app is accepted (do not reuse Mailcow's audience)
- `CF_ACCESS_ALLOWED_EMAILS=thon.becker@gmail.com`
- `ALLOWED_HOSTS=mcp-files.thonbecker.biz,127.0.0.1,localhost`
- `HOST=0.0.0.0` inside a private Docker network, otherwise default loopback

`OPENCLOUD_ORIGIN` defaults to `https://files.thonbecker.biz`. Credentials are sent only to that origin, only for fixed Graph, WebDAV and CalDAV paths; redirects are refused. The app never accesses Radicale directly or injects its trusted-user header.

## Development and deployment status

Node 24, pnpm only. Run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm test` in this directory. Build the included Dockerfile from this directory. `/healthz` is loopback-only; `/mcp` is stateless Streamable HTTP.

Deployment is managed by `opencloud-mcp-stack`: ECR `opencloud-mcp`, image digest configuration, a dedicated token-reader IAM identity and its credentials. The separate `Publish OpenCloud MCP` GitHub Actions workflow publishes the image with `.infrastructure/opencloud/mcp-deploy.sh`. Install `.infrastructure/opencloud/install-mcp.sh` once through SSM. Its timer reconciles only this separate container, bound to loopback port 8081, every five minutes. Existing OpenCloud instances, mail services and calendar data are unchanged.

A separate nginx vhost forwards `/mcp` and the signed Cloudflare assertion to loopback. The Origin CA private key stays root-only on the snapshotted host at `/etc/ssl/opencloud-mcp/origin.key`. Configure owner-only Cloudflare Access and `/etc/opencloud-mcp/access.json` before publishing DNS. A rebuild needs the installer, Access configuration and a new origin certificate; do not replace an instance to apply an MCP image update.

The ChatGPT package is tracked in `../plugins/opencloud/` with the official OpenCloud icon included. Its MCP endpoint is the planned hostname above and must be deployed before installation.

Runtime readiness check (run from the host after installation):

```sh
docker compose -p opencloud-mcp -f /etc/opencloud-mcp/compose.json exec -T opencloud-mcp node --input-type=module < .infrastructure/opencloud/check-mcp.mjs
```

The check uses the container's existing credential files and the same runtime secret cache. It reports only space/calendar/directory counts. It does not modify files or calendar events.
