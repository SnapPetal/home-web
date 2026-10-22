# mailcow-mcp

IMAP MCP server for one mailbox on a Mailcow host. It lists folders, searches and reads messages, and appends drafts. It does not send mail and it has no delete, move, or flag tools.

The process is configured only by environment variables. Hostnames, usernames, and passwords are not compiled into the image.

## Tools

| Tool | What it does |
| --- | --- |
| `list_folders` | IMAP `LIST`. Folder names and special-use flags. |
| `search_messages` | IMAP `SEARCH` plus envelope fields. No body. |
| `read_message` | One message by folder and UID. Bodies larger than `MAX_MESSAGE_BYTES` are refused. |
| `create_draft` | IMAP `APPEND` into the Drafts folder (`\Drafts` special use, or `DRAFTS_FOLDER`) with the `\Draft` flag. `inReplyTo` / `references`, or `replyToUid`, set the reply headers. The draft is not sent. |

`From` is the IMAP username. The caller cannot set it.

## HTTP

Streamable HTTP from `@modelcontextprotocol/sdk`, stateless, JSON responses. The MCP path is `POST /mcp`.

Every `/mcp` request must send `Authorization: Bearer <token>`. The comparison is a SHA-256 digest compared with `timingSafeEqual`, so a different length does not throw or return early. When `TOKEN_SECRET_ID` is set, the process loads Secrets Manager stages `AWSCURRENT` and `AWSPREVIOUS` and accepts either. It re-reads both secrets on `SECRET_REFRESH_SECONDS` (default 300) and does not need a restart when the token rotates.

`GET /healthz` answers `{ok:true}` only from the loopback interface. It is the container health check. It returns no mailbox data.

Requests are limited to `MAX_BODY_BYTES` (default 512 KiB). Each client key allows `RATE_LIMIT_PER_MINUTE` requests (default 60) and the process allows `GLOBAL_RATE_LIMIT_PER_MINUTE` (default 120). Logs are tool name, status, and duration. They do not include bodies, subjects, tokens, or passwords.

`ALLOWED_HOSTS` is an optional comma-separated Host allow-list.

## Environment

| Variable | Default | Purpose |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. Set `0.0.0.0` in a container. |
| `PORT` | `8080` | Bind port. |
| `IMAP_HOST` | `127.0.0.1` | IMAP host. On a Mailcow docker network this is `dovecot-mailcow`. |
| `IMAP_PORT` | `993` | IMAP port. |
| `IMAP_SECURE` | `true` | Implicit TLS. |
| `IMAP_TLS_SERVERNAME` | unset | TLS server name, usually the public mail hostname. |
| `IMAP_TLS_REJECT_UNAUTHORIZED` | `true` | Verify the IMAP certificate. |
| `IMAP_USERNAME` | unset | Used when the app-password secret has no username. |
| `IMAP_PASSWORD` | unset | Local override. Leave unset when `APP_PASSWORD_SECRET_ID` is set. |
| `APP_PASSWORD_SECRET_ID` | unset | Secrets Manager secret. JSON `{"username","password"}`. `REPLACE_ME` is treated as unset. |
| `TOKEN_SECRET_ID` | unset | Secrets Manager secret whose string is the bearer token. |
| `TOKEN_CURRENT` / `TOKEN_PREVIOUS` | unset | Local tokens used when `TOKEN_SECRET_ID` is unset. |
| `AWS_REGION` | SDK default | Region for Secrets Manager. |
| `SECRET_REFRESH_SECONDS` | `300` | How often to re-read secrets. |
| `DRAFTS_FOLDER` | unset | Skip special-use discovery and append here. |
| `MAX_MESSAGE_BYTES` | `2000000` | Largest message `read_message` will download. |
| `SEARCH_DEFAULT_LIMIT` / `SEARCH_MAX_LIMIT` | `20` / `50` | Search page size. |

The IMAP password is an app password restricted to IMAP. This server never opens SMTP.

## Develop

Node.js 24 and pnpm 12.

```bash
pnpm install
pnpm test
pnpm build
pnpm start
```

## Container

```bash
docker build -t mailcow-mcp .
```

Mount AWS credentials where the SDK can read them, or set the standard environment variables. The entrypoint reads `/run/secrets/aws-access-key-id` and `/run/secrets/aws-secret-access-key` when those files exist. The image does not contain a mailbox password or a bearer token.
