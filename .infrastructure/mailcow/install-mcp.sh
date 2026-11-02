#!/bin/bash
# One-time install of the Mailcow MCP apply timer.
# User data does not re-run, so the running host does not have this timer
# until you paste this file. A later image publish does not require SSH.
# Lightsail browser SSH logs in as ubuntu. Run: sudo bash install-mcp.sh
# Do not enable ufw. Do not open port 22. Do not replace the instance.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash install-mcp.sh" >&2
  exit 1
fi
install -d /usr/local/sbin /etc/systemd/system
cat > /usr/local/sbin/mailcow-mcp-apply <<'MAILCOW_MCP_APPLY_EOF'
#!/bin/bash
# Reconcile the Mailcow MCP container and the mcp-mail nginx vhost.
# Does not replace the instance and does not restart Mailcow's other services.
# Does not print tokens, app passwords, or certificate keys.
set -euo pipefail
region=us-east-1
hostname=mcp-mail.thonbecker.biz
mail_hostname=mail.thonbecker.biz
root=/opt/mailcow-dockerized
key_id_file=/etc/mailcow/reader-access-key-id
secret_file=/etc/mailcow/reader-secret-access-key
override="$root/docker-compose.override.yml"
marker="# Managed by mailcow-mcp-apply. Do not add other services to this file."
log=/var/log/mailcow-mcp-apply.log

say() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$log"
}

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ] || [ ! -d "$root" ]; then
  say "waiting for the mailcow reader keys and /opt/mailcow-dockerized"
  exit 0
fi
if [ -f "$override" ] && ! grep -q -F "$marker" "$override"; then
  say "docker-compose.override.yml exists and is not managed by this timer"
  exit 1
fi

export AWS_DEFAULT_REGION="$region"
export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")

read_secret() {
  aws secretsmanager get-secret-value \
    --secret-id "$1" \
    --region "$region" \
    --query SecretString \
    --output text
}

image_json=$(read_secret mailcow/mcp-image)
aws_json=$(read_secret mailcow/mcp-aws)
origin_json=$(read_secret mailcow/mcp-origin)
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

export IMAGE_JSON="$image_json" AWS_JSON="$aws_json" ORIGIN_JSON="$origin_json"
export MCP_HOSTNAME="$hostname" MAIL_HOSTNAME="$mail_hostname" OVERRIDE="$override" MARKER="$marker"
unset image_json aws_json origin_json

python3 - <<'PY'
import json, os, re, sys, urllib.request
from pathlib import Path

# Non-secret Access configuration is local to the host. Configure the
# Cloudflare application and this file before publishing the OAuth image.
access_path = Path("/etc/mailcow-mcp/access.json")
if not access_path.is_file():
    raise SystemExit("Configure /etc/mailcow-mcp/access.json before applying the OAuth MCP image")
access = json.loads(access_path.read_text())
issuer = str(access.get("issuer", "")).rstrip("/")
audience = str(access.get("audience", ""))
emails = access.get("allowedEmails", [])
if not re.fullmatch(r"https://[a-z0-9-]+\.cloudflareaccess\.com", issuer):
    raise SystemExit("Access issuer must be the HTTPS Cloudflare Access team origin")
if not re.fullmatch(r"[a-fA-F0-9]{64}", audience):
    raise SystemExit("Access audience must be the application's AUD tag")
if not isinstance(emails, list) or not emails or any(
    not isinstance(email, str) or not re.fullmatch(r"[A-Za-z0-9._+%\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}", email)
    for email in emails
):
    raise SystemExit("Access allowedEmails must list explicit email addresses")

image_doc = json.loads(os.environ["IMAGE_JSON"])
aws_doc = json.loads(os.environ["AWS_JSON"])
origin_doc = json.loads(os.environ["ORIGIN_JSON"])
hostname = os.environ["MCP_HOSTNAME"]
mail_hostname = os.environ["MAIL_HOSTNAME"]
override = Path(os.environ["OVERRIDE"])
marker = os.environ["MARKER"]

def clean(value):
    return str(value or "").strip()

image = clean(image_doc.get("image"))
access_key = clean(aws_doc.get("accessKeyId"))
secret_key = clean(aws_doc.get("secretAccessKey"))
status = Path("/var/lib/mailcow-mcp/status")
status.parent.mkdir(mode=0o700, exist_ok=True)

if not image or any(ch.isspace() for ch in image) or not re.fullmatch(r"[A-Za-z0-9_.:/@+-]+", image):
    status.write_text("wait-image\n")
    sys.exit(0)
if access_key in {"", "REPLACE_ME", "PENDING"} or secret_key in {"", "REPLACE_ME", "PENDING"}:
    status.write_text("wait-aws\n")
    sys.exit(0)

def write_mode(path, text, mode, uid=1000, gid=1000):
    path.parent.mkdir(mode=0o700, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        os.write(fd, text.encode())
    finally:
        os.close(fd)
    os.chown(path, uid, gid)
    os.chmod(path, mode)

cred_dir = Path("/etc/mailcow-mcp")
write_mode(cred_dir / "aws-access-key-id", access_key, 0o600)
write_mode(cred_dir / "aws-secret-access-key", secret_key, 0o600)
os.chmod(cred_dir, 0o700)

compose = f"""{marker}
services:
  mailcow-mcp:
    image: {image}
    restart: unless-stopped
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    mem_limit: 512m
    tmpfs:
      - /tmp:rw,nosuid,nodev,size=64m
    environment:
      HOME: /tmp
      HOST: 0.0.0.0
      PORT: "8080"
      IMAP_HOST: dovecot-mailcow
      IMAP_PORT: "993"
      IMAP_SECURE: "true"
      IMAP_TLS_SERVERNAME: {mail_hostname}
      IMAP_TLS_REJECT_UNAUTHORIZED: "true"
      APP_PASSWORD_SECRET_ID: mailcow/mcp-app-password
      CF_ACCESS_ISSUER: {json.dumps(issuer)}
      CF_ACCESS_AUDIENCE: {json.dumps(audience)}
      CF_ACCESS_ALLOWED_EMAILS: {json.dumps(",".join(emails))}
      AWS_REGION: us-east-1
      SECRET_REFRESH_SECONDS: "300"
      ALLOWED_HOSTS: {hostname}
    volumes:
      - /etc/mailcow-mcp/aws-access-key-id:/run/secrets/aws-access-key-id:ro
      - /etc/mailcow-mcp/aws-secret-access-key:/run/secrets/aws-secret-access-key:ro
    networks:
      - mailcow-network
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
      interval: 15s
      timeout: 5s
      retries: 5
      start_period: 20s
"""
override.write_text(compose)
os.chmod(override, 0o644)
Path("/var/lib/mailcow-mcp/image").write_text(image + "\n")

fallback_v4 = [
    "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
    "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
    "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
    "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
]
fallback_v6 = [
    "2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32",
    "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32",
]

def fetch_cidrs(url, pattern, fallback):
    try:
        with urllib.request.urlopen(url, timeout=10) as response:
            rows = [line.strip() for line in response.read().decode().splitlines()]
        rows = [row for row in rows if re.fullmatch(pattern, row)]
        if len(rows) >= 5:
            return rows
    except Exception:
        pass
    return fallback

v4 = fetch_cidrs("https://www.cloudflare.com/ips-v4", r"\d+\.\d+\.\d+\.\d+/\d+", fallback_v4)
v6 = fetch_cidrs("https://www.cloudflare.com/ips-v6", r"[0-9a-fA-F:]+/\d+", fallback_v6)
geo = ["geo $realip_remote_addr $mcp_from_cloudflare {", "    default 0;"]
for cidr in v4 + v6:
    geo.append(f"    {cidr} 1;")
geo.append("}")
server = f"""
server {{
    include /etc/nginx/conf.d/listen_ssl.active;
    server_name {hostname};
    ssl_certificate /etc/ssl/mail/mcp-mail.crt;
    ssl_certificate_key /etc/ssl/mail/mcp-mail.key;
    ssl_protocols TLSv1.2 TLSv1.3;
    server_tokens off;
    client_max_body_size 512k;
    if ($mcp_from_cloudflare = 0) {{
        return 403;
    }}
    location / {{
        proxy_pass http://mailcow-mcp:8080;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
        proxy_set_header Cf-Access-Jwt-Assertion $http_cf_access_jwt_assertion;
        proxy_read_timeout 120s;
        proxy_buffering off;
    }}
}}

server {{
    include /etc/nginx/conf.d/listen_plain.active;
    server_name {hostname};
    server_tokens off;
    if ($mcp_from_cloudflare = 0) {{
        return 403;
    }}
    location / {{
        return 301 https://$host$request_uri;
    }}
}}
"""
conf_dir = Path("/opt/mailcow-dockerized/data/conf/nginx")
ssl_dir = Path("/opt/mailcow-dockerized/data/assets/ssl")
conf_path = conf_dir / "mcp-mail.conf"
cert_path = ssl_dir / "mcp-mail.crt"
key_path = ssl_dir / "mcp-mail.key"
cert = origin_doc.get("originCert", "")
key = origin_doc.get("originKey", "")
ready = clean(origin_doc.get("cutoverReady")).lower() == "yes"
pem_ok = "BEGIN CERTIFICATE" in str(cert) and "PRIVATE KEY" in str(key)
if not ready or not pem_ok:
    if conf_path.exists():
        conf_path.unlink()
    status.write_text("wait-cutover\n")
    sys.exit(0)

conf_dir.mkdir(parents=True, exist_ok=True)
ssl_dir.mkdir(parents=True, exist_ok=True)
new_conf = "\n".join(geo) + "\n" + server
previous = conf_path.read_text() if conf_path.exists() else ""
conf_path.write_text(new_conf)
os.chmod(conf_path, 0o644)
write_mode(cert_path, str(cert).strip() + "\n", 0o644, 0, 0)
write_mode(key_path, str(key).strip() + "\n", 0o600, 0, 0)
status.write_text("reload\n" if new_conf != previous else "ready\n")
PY

state=$(cat /var/lib/mailcow-mcp/status 2>/dev/null || true)
case "$state" in
  wait-image)
    say "waiting for an image digest in mailcow/mcp-image"
    exit 0
    ;;
  wait-aws)
    say "waiting for mailcow/mcp-aws to be filled"
    exit 0
    ;;
esac

image=$(cat /var/lib/mailcow-mcp/image)
registry=${image%%/*}
# Reader keys were unset. Log in with them again only for ECR, then drop them.
export AWS_DEFAULT_REGION="$region"
export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
aws ecr get-login-password --region "$region" | docker login --username AWS --password-stdin "$registry" >/dev/null
docker pull "$image" >/dev/null
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

cd "$root"
before=$(docker compose ps -q mailcow-mcp || true)
docker compose up -d --no-deps --pull never mailcow-mcp
cid=$(docker compose ps -q mailcow-mcp)
if [ -z "$cid" ]; then
  say "mailcow-mcp container did not start"
  exit 1
fi
healthy=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' "$cid")
  if [ "$health" = "healthy" ]; then
    healthy=1
    break
  fi
  sleep 5
done
if [ "$healthy" != 1 ]; then
  say "mailcow-mcp is not healthy yet"
  exit 1
fi

if [ "$state" = "wait-cutover" ]; then
  if docker compose exec -T nginx-mailcow test -f /etc/nginx/conf.d/mcp-mail.conf; then
    say "cutover is not ready; leaving the previous vhost out of this run"
  fi
  say "container is up; nginx vhost is waiting for origin cert and cutoverReady=yes"
  exit 0
fi

if ! docker compose exec -T nginx-mailcow nginx -t; then
  rm -f "$root/data/conf/nginx/mcp-mail.conf"
  docker compose exec -T nginx-mailcow nginx -t || true
  say "nginx rejected the mcp-mail vhost; the file was removed"
  exit 1
fi
if [ "$before" != "$cid" ] || [ "$state" = "reload" ]; then
  docker compose exec -T nginx-mailcow nginx -s reload
  say "reloaded nginx for ${hostname}"
else
  say "mcp-mail vhost already matches the running container"
fi
MAILCOW_MCP_APPLY_EOF
chmod 755 /usr/local/sbin/mailcow-mcp-apply

cat > /etc/systemd/system/mailcow-mcp-apply.service <<'EOF'
[Unit]
Description=Reconcile the Mailcow MCP container and nginx vhost
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=0
ExecStart=/usr/local/sbin/mailcow-mcp-apply
EOF

cat > /etc/systemd/system/mailcow-mcp-apply.timer <<'EOF'
[Unit]
Description=Keep the Mailcow MCP container on the published image

[Timer]
OnBootSec=90s
OnUnitInactiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
EOF

systemctl daemon-reload
systemctl enable --now mailcow-mcp-apply.timer
systemctl start mailcow-mcp-apply.service || true
echo "mailcow-mcp-apply.timer is enabled. Image updates come from mailcow/mcp-image."
