#!/bin/bash
# Install the independent OpenCloud MCP container updater. Does not restart OpenCloud.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo 'Run as root'; exit 1; }
install -d -m 700 /etc/opencloud-mcp /var/lib/opencloud-mcp
cat > /usr/local/sbin/opencloud-mcp-apply <<'APPLY'
#!/bin/bash
set -euo pipefail
exec 9>/run/opencloud-mcp-apply.lock
flock -n 9 || exit 0
[ -s /etc/opencloud-mcp/access.json ] || exit 0
export AWS_DEFAULT_REGION=us-east-1
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
AWS_ACCESS_KEY_ID=$(cat /etc/opencloud/reader-access-key-id)
AWS_SECRET_ACCESS_KEY=$(cat /etc/opencloud/reader-secret-access-key)
work=$(mktemp -d)
chmod 700 "$work"
trap 'rm -rf "$work"' EXIT
aws secretsmanager get-secret-value --secret-id opencloud/mcp-aws --query SecretString --output text > "$work/aws.json"
aws secretsmanager get-secret-value --secret-id opencloud/mcp-image --query SecretString --output text > "$work/image.json"
python3 - "$work" <<'PY'
import json,os,re,sys
from pathlib import Path
work=Path(sys.argv[1]);root=Path('/etc/opencloud-mcp')
credentials=json.loads((work/'aws.json').read_text());image=json.loads((work/'image.json').read_text()).get('image','')
if not re.fullmatch(r'664759038511\.dkr\.ecr\.us-east-1\.amazonaws\.com/opencloud-mcp@sha256:[a-f0-9]{64}',image):raise SystemExit('Waiting for published OpenCloud MCP image')
access=json.loads((root/'access.json').read_text())
issuer=access['issuer'];audience=access['audience'];emails=access['allowedEmails']
if not re.fullmatch(r'https://[a-z0-9-]+\.cloudflareaccess\.com',issuer) or not re.fullmatch(r'[a-f0-9]{64}',audience) or emails!=['thon.becker@gmail.com']:raise SystemExit('Invalid Access configuration')
for filename,field in [('aws-access-key-id','accessKeyId'),('aws-secret-access-key','secretAccessKey')]:
 value=credentials.get(field,'')
 if not value or value=='REPLACE_ME':raise SystemExit('Waiting for MCP credentials')
 path=root/filename;path.write_text(value+'\n');os.chmod(path,0o400);os.chown(path,1000,1000)
compose={'services':{'opencloud-mcp':{'image':image,'restart':'unless-stopped','ports':['127.0.0.1:8081:8080'],'environment':{'HOST':'0.0.0.0','PORT':'8080','AWS_REGION':'us-east-1','CREDENTIAL_SECRET_ID':'opencloud/mcp-app-token','OPENCLOUD_ORIGIN':'https://files.thonbecker.biz','CF_ACCESS_ISSUER':issuer,'CF_ACCESS_AUDIENCE':audience,'CF_ACCESS_ALLOWED_EMAILS':','.join(emails),'ALLOWED_HOSTS':'mcp-files.thonbecker.biz,localhost,127.0.0.1'},'volumes':[str(root/'aws-access-key-id')+':/run/secrets/aws-access-key-id:ro',str(root/'aws-secret-access-key')+':/run/secrets/aws-secret-access-key:ro'],'read_only':True,'tmpfs':['/tmp:size=16m,mode=1777'],'cap_drop':['ALL'],'security_opt':['no-new-privileges:true'],'mem_limit':'256m','cpus':0.5,'logging':{'driver':'json-file','options':{'max-size':'5m','max-file':'2'}}}}}
(root/'compose.json').write_text(json.dumps(compose));os.chmod(root/'compose.json',0o600)
(work/'image').write_text(image)
PY
image=$(cat "$work/image")
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin 664759038511.dkr.ecr.us-east-1.amazonaws.com >/dev/null
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
docker pull "$image" >/dev/null
docker compose -p opencloud-mcp -f /etc/opencloud-mcp/compose.json up -d --no-deps --pull never
APPLY
chmod 755 /usr/local/sbin/opencloud-mcp-apply
cat > /etc/systemd/system/opencloud-mcp-apply.service <<'SERVICE'
[Unit]
Description=Apply the OpenCloud MCP container
After=docker.service network-online.target
Requires=docker.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/opencloud-mcp-apply
TimeoutStartSec=300
SERVICE
cat > /etc/systemd/system/opencloud-mcp-apply.timer <<'TIMER'
[Unit]
Description=Check the OpenCloud MCP image every five minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
RandomizedDelaySec=30s
Persistent=true
[Install]
WantedBy=timers.target
TIMER
# The Origin CA certificate and private key are provisioned separately.
if [ -s /etc/ssl/opencloud-mcp/origin.pem ] && [ -s /etc/ssl/opencloud-mcp/origin.key ]; then
cat > /etc/nginx/sites-available/opencloud-mcp <<'NGINX'
server {
 listen 443 ssl;
 server_name mcp-files.thonbecker.biz;
 ssl_certificate /etc/ssl/opencloud-mcp/origin.pem;
 ssl_certificate_key /etc/ssl/opencloud-mcp/origin.key;
 client_max_body_size 256k;
 location = /mcp {
  proxy_pass http://127.0.0.1:8081;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header Cf-Access-Jwt-Assertion $http_cf_access_jwt_assertion;
  proxy_set_header CF-Connecting-IP $http_cf_connecting_ip;
  proxy_set_header X-Forwarded-Proto https;
  proxy_buffering off;
  proxy_read_timeout 120s;
 }
 location / { return 404; }
}
NGINX
ln -sfn /etc/nginx/sites-available/opencloud-mcp /etc/nginx/sites-enabled/opencloud-mcp
nginx -t
systemctl reload nginx
fi
systemctl daemon-reload
systemctl enable --now opencloud-mcp-apply.timer
systemctl start opencloud-mcp-apply.service
