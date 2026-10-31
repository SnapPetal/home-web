# OpenCloud MCP

Separate MCP service for OpenCloud files and Radicale calendars, using the existing HTTPS APIs on `files.thonbecker.biz`. Files are read-only. Calendar tools list/read/query resources and create, update, or delete events. Mutations have MCP annotations that require approval under ChatGPT's Allow low-risk setting; tool descriptions require confirmation. These annotations are client hints, not a server-side approval mechanism. Do not select unrestricted tool permissions if approval is desired.

Updates and deletes require a strong ETag from a recent read. Creation uses `If-None-Match: *`. Updates preserve unrelated iCalendar properties. Invitations cannot be modified; recurring event edits must use a calendar client. Deleting a recurring resource deletes the complete series. New events accept UTC timestamps or all-day dates with an exclusive end. File reads support bounded UTF-8 text, JSON and XML only. Directory listings and calendar queries fail clearly rather than silently truncating oversized responses.

## Authentication

Use a dedicated OpenCloud app token belonging to `thonbecker`. Create a new AWS Secrets Manager secret `opencloud/mcp-app-token` with JSON fields `username` and `token`. Never paste the token into chat or commit it. Do not reuse the revoked Grokbot token or the booking application's token. The runtime reads this secret using the AWS default credential chain and refreshes it every five minutes. Give the service identity only `secretsmanager:GetSecretValue` on this secret.

ChatGPT authenticates separately through a Cloudflare Access MCP application on `mcp-files.thonbecker.biz`, configured for OAuth dynamic client registration and only the owner's email. Forward `Cf-Access-Jwt-Assertion` from Cloudflare to this service. The server validates the signature, issuer, audience, expiry and owner email. Missing configuration fails closed. Never expose port 8080 publicly.

Required runtime variables:

- `CREDENTIAL_SECRET_ID=opencloud/mcp-app-token`
- `AWS_REGION=us-east-1`
- `CF_ACCESS_ISSUER=https://<team>.cloudflareaccess.com`
- `CF_ACCESS_AUDIENCE=<new OpenCloud Access app AUD>` (do not reuse Mailcow's audience)
- `CF_ACCESS_ALLOWED_EMAILS=thon.becker@gmail.com`
- `ALLOWED_HOSTS=mcp-files.thonbecker.biz,127.0.0.1,localhost`
- `HOST=0.0.0.0` inside a private Docker network, otherwise default loopback

`OPENCLOUD_ORIGIN` defaults to `https://files.thonbecker.biz`. Credentials are sent only to that origin, only for fixed Graph, WebDAV and CalDAV paths; redirects are refused. The app never accesses Radicale directly or injects its trusted-user header.

## Development and deployment status

Node 24, pnpm only. Run `pnpm install --frozen-lockfile`, `pnpm build`, `pnpm test` in this directory. Build the included Dockerfile from this directory. `/healthz` is loopback-only; `/mcp` is stateless Streamable HTTP.

Source is prepared; live deployment, dedicated app token creation, the Cloudflare application/hostname, IAM grant and ChatGPT connection are not provisioned by this directory. Do not point DNS at the service until those are ready. Existing OpenCloud instances, mail services and calendar data are unchanged.

The ChatGPT package is tracked in `../plugins/opencloud/` with the official OpenCloud icon included. Its MCP endpoint is the planned hostname above and must be deployed before installation.
