#!/bin/bash
# First boot only; Mailcow and SES credentials come from Secrets Manager.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
exec > >(tee -a /var/log/mailcow-user-data.log) 2>&1

apt-get update
apt-get install -y docker.io docker-compose-v2 git python3 ca-certificates curl
# Ubuntu 24.04 has no awscli package. The systemd unit PATH has no /snap/bin.
snap install aws-cli --classic
ln -sf /snap/bin/aws /usr/local/bin/aws
systemctl enable --now docker

install -d -m 700 /etc/mailcow
install -d -m 755 /opt

cat >/usr/local/sbin/mailcow-apply <<'EOF'
#!/bin/bash
# Fetch mailcow/runtime, install the pinned release, create the domain and
# mailboxes, and force every outbound message through SES.
set -euo pipefail

secret_id="__RUNTIME_SECRET_ID__"
region="__AWS_REGION__"
hostname="__MAIL_HOSTNAME__"
domain="__MAIL_DOMAIN__"
git_ref="__MAILCOW_GIT_REF__"
ses_host="__SES_SMTP_HOST__"
root=/opt/mailcow-dockerized
key_id_file=/etc/mailcow/reader-access-key-id
secret_file=/etc/mailcow/reader-secret-access-key

if [ -e /var/lib/mailcow-dane/external-acme-enabled ]; then
  python3 - "$root/mailcow.conf" <<'PY'
import sys
from pathlib import Path

path = Path(sys.argv[1])
if not path.is_file():
    sys.exit("External ACME is enabled; refusing to recreate a missing mailcow.conf")
lines = path.read_text(encoding="utf-8").splitlines()
values = [line.partition("=")[2].strip() for line in lines
          if line.partition("=")[1] and line.partition("=")[0].strip() == "SKIP_LETS_ENCRYPT"]
if values != ["y"] or not any(line.startswith("API_KEY=") for line in lines):
    sys.exit("External ACME is enabled; refusing to overwrite or use unsafe mailcow.conf")
PY
fi

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ]; then
  echo "mailcow reader credentials are not on disk yet" >&2
  exit 1
fi

export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_DEFAULT_REGION="$region"

runtime_json=""
for attempt in 1 2 3 4 5; do
  if runtime_json=$(aws secretsmanager get-secret-value \
    --secret-id "$secret_id" \
    --region "$region" \
    --query SecretString \
    --output text); then
    break
  fi
  echo "Secrets Manager read failed (attempt ${attempt})" >&2
  sleep 15
  runtime_json=""
done
if [ -z "$runtime_json" ]; then
  exit 1
fi

export RUNTIME_JSON="$runtime_json"
export MAIL_HOSTNAME="$hostname"
export MAIL_DOMAIN="$domain"
export SES_HOST="$ses_host"
export MAILCOW_ROOT="$root"
unset runtime_json AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY

set +e
python3 - <<'PY'
import hashlib
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

runtime = json.loads(os.environ["RUNTIME_JSON"])
required = (
    "adminPassword",
    "apiKey",
    "thonPassword",
    "wendyPassword",
    "dbPass",
    "dbRoot",
    "redisPass",
    "sogoKey",
    "sesUsername",
    "sesPassword",
    "sesPort",
)
for key in required:
    value = str(runtime.get(key, "")).strip()
    if value in {"", "REPLACE_ME", "PENDING"}:
        print(f"mailcow/runtime {key} is not ready", file=sys.stderr)
        sys.exit(1)

api_key = str(runtime["apiKey"]).strip()
if any(ch not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-" for ch in api_key):
    print("mailcow/runtime apiKey must be alphanumeric or hyphen", file=sys.stderr)
    sys.exit(1)
sogo_key = str(runtime["sogoKey"]).strip()
if len(sogo_key) != 16 or any(ch not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789" for ch in sogo_key):
    print("mailcow/runtime sogoKey must be 16 letters or digits", file=sys.stderr)
    sys.exit(1)

root = Path(os.environ["MAILCOW_ROOT"])
hostname = os.environ["MAIL_HOSTNAME"]
domain = os.environ["MAIL_DOMAIN"]
ses_host = os.environ["SES_HOST"]
ses_port = str(runtime["sesPort"]).strip()
nexthop = f"[{ses_host}]:{ses_port}"

conf_lines = [
    f"MAILCOW_HOSTNAME={hostname}",
    "MAILCOW_PASS_SCHEME=BLF-CRYPT",
    "DBNAME=mailcow",
    "DBUSER=mailcow",
    f"DBPASS={runtime['dbPass'].strip()}",
    f"DBROOT={runtime['dbRoot'].strip()}",
    f"REDISPASS={runtime['redisPass'].strip()}",
    "HTTP_PORT=80",
    "HTTP_BIND=",
    "HTTPS_PORT=443",
    "HTTPS_BIND=",
    "HTTP_REDIRECT=y",
    "SMTP_PORT=25",
    "SMTPS_PORT=465",
    "SUBMISSION_PORT=587",
    "IMAP_PORT=143",
    "IMAPS_PORT=993",
    "POP_PORT=110",
    "POPS_PORT=995",
    "SIEVE_PORT=4190",
    "DOVEADM_PORT=127.0.0.1:19991",
    "SQL_PORT=127.0.0.1:13306",
    "REDIS_PORT=127.0.0.1:7654",
    "TZ=America/Chicago",
    "COMPOSE_PROJECT_NAME=mailcowdockerized",
    "DOCKER_COMPOSE_VERSION=native",
    "ACL_ANYONE=disallow",
    "MAILDIR_GC_TIME=7200",
    "ADDITIONAL_SAN=",
    "AUTODISCOVER_SAN=y",
    "ADDITIONAL_SERVER_NAMES=",
    "SKIP_LETS_ENCRYPT=n",
    "ACME_DNS_CHALLENGE=n",
    "ENABLE_SSL_SNI=n",
    "SKIP_IP_CHECK=n",
    "SKIP_HTTP_VERIFICATION=n",
    "SKIP_UNBOUND_HEALTHCHECK=n",
    "SKIP_CLAMD=n",
    "SKIP_OLEFY=n",
    "SKIP_SOGO=n",
    "SKIP_FTS=n",
    "FTS_HEAP=128",
    "FTS_PROCS=1",
    "ALLOW_ADMIN_EMAIL_LOGIN=n",
    "USE_WATCHDOG=y",
    "WATCHDOG_NOTIFY_BAN=n",
    "WATCHDOG_NOTIFY_START=n",
    "WATCHDOG_EXTERNAL_CHECKS=n",
    "WATCHDOG_VERBOSE=n",
    "LOG_LINES=9999",
    "IPV4_NETWORK=172.22.1",
    "IPV6_NETWORK=fd4d:6169:6c63:6f77::/64",
    f"API_KEY={api_key}",
    "API_ALLOW_FROM=127.0.0.1,::1,172.22.1.0/24,172.17.0.0/16",
    "MAILDIR_SUB=Maildir",
    "SOGO_EXPIRE_SESSION=480",
    f"SOGO_URL_ENCRYPTION_KEY={sogo_key}",
    "DOVECOT_MASTER_USER=",
    "DOVECOT_MASTER_PASS=",
    "WEBAUTHN_ONLY_TRUSTED_VENDORS=n",
    "SPAMHAUS_DQS_KEY=",
    "ENABLE_IPV6=false",
    "DISABLE_NETFILTER_ISOLATION_RULE=n",
    "",
]
conf_path = root / "mailcow.conf"
if not conf_path.exists():
    if Path("/var/lib/mailcow-dane/external-acme-enabled").exists():
        sys.exit("External ACME is enabled; refusing to recreate mailcow.conf")
    print("mailcow.conf is not on disk yet", file=sys.stderr)
    sys.exit(2)
# Database passwords are fixed once mailcow has started. Do not rewrite them.
existing = conf_path.read_text(encoding="utf-8")
if "API_KEY=" not in existing:
    if Path("/var/lib/mailcow-dane/external-acme-enabled").exists():
        sys.exit("External ACME is enabled; refusing to overwrite mailcow.conf")
    conf_path.write_text("\n".join(conf_lines), encoding="utf-8")
    conf_path.chmod(0o600)

extra = "\n".join(
    [
        "# All non-local mail uses SES. mailcow's sender-dependent map returns",
        "# smtp: with an empty nexthop, and that overrules relayhost, so clear it.",
        "sender_dependent_default_transport_maps =",
        f"relayhost = {nexthop}",
        "smtp_sasl_auth_enable = yes",
        "smtp_sasl_password_maps = hash:/opt/postfix/conf/sasl_passwd",
        "smtp_sasl_security_options = noanonymous",
        "smtp_sasl_mechanism_filter = plain, login",
        "smtp_sender_dependent_authentication = no",
        "smtp_tls_security_level = encrypt",
        "smtp_tls_wrappermode = no",
        "smtp_tls_CAfile = /etc/ssl/certs/ca-certificates.crt",
        "",
    ]
)
sasl = f"{nexthop} {runtime['sesUsername'].strip()}:{runtime['sesPassword'].strip()}\n"
postfix_dir = root / "data" / "conf" / "postfix"
postfix_dir.mkdir(parents=True, exist_ok=True)
(postfix_dir / "extra.cf").write_text(extra, encoding="utf-8")
sasl_path = postfix_dir / "sasl_passwd"
sasl_path.write_text(sasl, encoding="utf-8")
sasl_path.chmod(0o600)
stamp = Path("/var/lib/mailcow-ses.sha")
digest = hashlib.sha256(extra.encode() + sasl.encode()).hexdigest()
Path("/var/lib/mailcow-ses-new.sha").write_text(digest + "\n", encoding="utf-8")
changed = not stamp.is_file() or stamp.read_text(encoding="utf-8").strip() != digest
Path("/var/lib/mailcow-ses-changed").write_text("1\n" if changed else "0\n", encoding="utf-8")
PY
case $? in
  0) ;;
  2)
    set -e
    if [ -e /var/lib/mailcow-dane/external-acme-enabled ]; then
      echo "External ACME is enabled; refusing Mailcow bootstrap" >&2
      exit 1
    fi
    if [ ! -d "$root/.git" ]; then
      git clone --branch "$git_ref" --depth 1 \
        https://github.com/mailcow/mailcow-dockerized.git "$root"
    fi
    python3 - <<'PY'
import json, os
from pathlib import Path
runtime = json.loads(os.environ["RUNTIME_JSON"])
root = Path(os.environ["MAILCOW_ROOT"])
hostname = os.environ["MAIL_HOSTNAME"]
text = f"""MAILCOW_HOSTNAME={hostname}
MAILCOW_PASS_SCHEME=BLF-CRYPT
DBNAME=mailcow
DBUSER=mailcow
DBPASS={runtime['dbPass'].strip()}
DBROOT={runtime['dbRoot'].strip()}
REDISPASS={runtime['redisPass'].strip()}
HTTP_PORT=80
HTTP_BIND=
HTTPS_PORT=443
HTTPS_BIND=
HTTP_REDIRECT=y
SMTP_PORT=25
SMTPS_PORT=465
SUBMISSION_PORT=587
IMAP_PORT=143
IMAPS_PORT=993
POP_PORT=110
POPS_PORT=995
SIEVE_PORT=4190
DOVEADM_PORT=127.0.0.1:19991
SQL_PORT=127.0.0.1:13306
REDIS_PORT=127.0.0.1:7654
TZ=America/Chicago
COMPOSE_PROJECT_NAME=mailcowdockerized
DOCKER_COMPOSE_VERSION=native
ACL_ANYONE=disallow
MAILDIR_GC_TIME=7200
ADDITIONAL_SAN=
AUTODISCOVER_SAN=y
ADDITIONAL_SERVER_NAMES=
SKIP_LETS_ENCRYPT=n
ACME_DNS_CHALLENGE=n
ENABLE_SSL_SNI=n
SKIP_IP_CHECK=n
SKIP_HTTP_VERIFICATION=n
SKIP_UNBOUND_HEALTHCHECK=n
SKIP_CLAMD=n
SKIP_OLEFY=n
SKIP_SOGO=n
SKIP_FTS=n
FTS_HEAP=128
FTS_PROCS=1
ALLOW_ADMIN_EMAIL_LOGIN=n
USE_WATCHDOG=y
WATCHDOG_NOTIFY_BAN=n
WATCHDOG_NOTIFY_START=n
WATCHDOG_EXTERNAL_CHECKS=n
WATCHDOG_VERBOSE=n
LOG_LINES=9999
IPV4_NETWORK=172.22.1
IPV6_NETWORK=fd4d:6169:6c63:6f77::/64
API_KEY={runtime['apiKey'].strip()}
API_ALLOW_FROM=127.0.0.1,::1,172.22.1.0/24,172.17.0.0/16
MAILDIR_SUB=Maildir
SOGO_EXPIRE_SESSION=480
SOGO_URL_ENCRYPTION_KEY={runtime['sogoKey'].strip()}
DOVECOT_MASTER_USER=
DOVECOT_MASTER_PASS=
WEBAUTHN_ONLY_TRUSTED_VENDORS=n
SPAMHAUS_DQS_KEY=
ENABLE_IPV6=false
DISABLE_NETFILTER_ISOLATION_RULE=n
"""
path = root / "mailcow.conf"
if Path("/var/lib/mailcow-dane/external-acme-enabled").exists():
    raise SystemExit("External ACME is enabled; refusing Mailcow bootstrap")
path.write_text(text, encoding="utf-8")
path.chmod(0o600)
link = root / ".env"
if not link.exists():
    link.symlink_to("mailcow.conf")
PY
    exit 0
    ;;
  *) exit 1 ;;
esac
set -e

cd "$root"
if ! docker compose ps --status running --format '{{.Service}}' | grep -qx postfix-mailcow; then
  docker compose up -d
fi

python3 - <<'PY'
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

runtime = json.loads(os.environ["RUNTIME_JSON"])
hostname = os.environ["MAIL_HOSTNAME"]
domain = os.environ["MAIL_DOMAIN"]
ses_host = os.environ["SES_HOST"]
ses_port = str(runtime["sesPort"]).strip()
nexthop = f"[{ses_host}]:{ses_port}"
api_key = str(runtime["apiKey"]).strip()
root = os.environ["MAILCOW_ROOT"]

def compose(*args, input_text=None, timeout=None):
    return subprocess.run(
        ["docker", "compose", *args],
        cwd=root,
        input=input_text,
        text=True,
        capture_output=True,
        check=False,
        timeout=timeout,
    )

def wait_for_postfix():
    # Use the existing fixed-IP container, never a duplicate compose run.
    # Bound both each probe and the number of retries (at most 175 seconds).
    for attempt in range(12):
        try:
            probe = compose("exec", "-T", "postfix-mailcow", "true", timeout=10)
            if probe.returncode == 0:
                return
        except subprocess.TimeoutExpired:
            pass
        if attempt < 11:
            time.sleep(5)
    print("postfix container did not become ready for exec", file=sys.stderr)
    sys.exit(1)

def api(method, path, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        f"https://{hostname}{path}",
        data=data,
        method=method,
        headers={"X-API-Key": api_key, "Content-Type": "application/json", "Host": hostname},
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = response.read().decode()
    except urllib.error.HTTPError as error:
        body = error.read().decode()
        print(f"mailcow API {path} returned {error.code}", file=sys.stderr)
        return error.code, body
    return 200, body

# urllib does not use --resolve. Point the hostname at loopback for this process.
import socket
real_getaddrinfo = socket.getaddrinfo
def loopback_getaddrinfo(host, port, *args, **kwargs):
    if host == hostname:
        host = "127.0.0.1"
    return real_getaddrinfo(host, port, *args, **kwargs)
socket.getaddrinfo = loopback_getaddrinfo
import ssl
ssl._create_default_https_context = ssl._create_unverified_context

ready = False
for _ in range(60):
    try:
        status, _body = api("GET", "/api/v1/get/status/version")
        if status == 200:
            ready = True
            break
    except Exception as error:
        print(f"mailcow API not ready: {error}", file=sys.stderr)
    time.sleep(10)
if not ready:
    print("mailcow API did not become ready", file=sys.stderr)
    sys.exit(1)

def ok(body):
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError:
        return False
    rows = parsed if isinstance(parsed, list) else [parsed]
    return any(str(row.get("type", "")) == "success" for row in rows if isinstance(row, dict))

status, body = api("GET", "/api/v1/get/domain/all")
if status != 200 or f'"{domain}"' not in body:
    status, body = api("POST", "/api/v1/add/domain", {
        "active": "1",
        "domain": domain,
        "description": "thonbecker.biz",
        "aliases": "50",
        "mailboxes": "10",
        "defquota": "10240",
        "maxquota": "20480",
        "quota": "51200",
        "restart_sogo": "1",
    })
    if not ok(body):
        print("failed to add the mail domain", file=sys.stderr)
        sys.exit(1)

mailboxes = (
    ("thon", "Thon", str(runtime["thonPassword"]).strip()),
    ("wendy", "Wendy", str(runtime["wendyPassword"]).strip()),
)
for local_part, name, password in mailboxes:
    status, body = api("GET", f"/api/v1/get/mailbox/{local_part}@{domain}")
    if status == 200 and local_part in body and "mailbox_not_found" not in body:
        continue
    status, body = api("POST", "/api/v1/add/mailbox", {
        "active": "1",
        "domain": domain,
        "local_part": local_part,
        "name": name,
        "password": password,
        "password2": password,
        "quota": "10240",
        "force_pw_update": "0",
        "tls_enforce_in": "1",
        "tls_enforce_out": "1",
    })
    if not ok(body):
        print(f"failed to add mailbox {local_part}", file=sys.stderr)
        sys.exit(1)

alias = f"bookings@{domain}"
alias_target = f"thon@{domain}"
status, body = api("GET", "/api/v1/get/alias/all")
alias_exists = False
if status == 200:
    try:
        alias_rows = json.loads(body)
    except json.JSONDecodeError:
        alias_rows = []
    if isinstance(alias_rows, list):
        alias_exists = any(
            isinstance(row, dict) and str(row.get("address", "")).lower() == alias
            for row in alias_rows
        )
if not alias_exists:
    status, body = api("POST", "/api/v1/add/alias", {
        "active": "1",
        "address": alias,
        "goto": alias_target,
        "sogo_visible": "1",
    })
    if not ok(body):
        print(f"failed to add alias {alias}", file=sys.stderr)
        sys.exit(1)

status, body = api("GET", "/api/v1/get/relayhost/all")
relay_id = None
if status == 200:
    try:
        relays = json.loads(body)
    except json.JSONDecodeError:
        relays = []
    if isinstance(relays, list):
        for relay in relays:
            if isinstance(relay, dict) and str(relay.get("hostname", "")) == nexthop:
                relay_id = str(relay.get("id", ""))
                break
if not relay_id:
    status, body = api("POST", "/api/v1/add/relayhost", {
        "hostname": nexthop,
        "username": str(runtime["sesUsername"]).strip(),
        "password": str(runtime["sesPassword"]).strip(),
    })
    if not ok(body):
        print("failed to add the SES relayhost", file=sys.stderr)
        sys.exit(1)
    status, body = api("GET", "/api/v1/get/relayhost/all")
    relays = json.loads(body)
    for relay in relays:
        if str(relay.get("hostname", "")) == nexthop:
            relay_id = str(relay.get("id", ""))
if not relay_id:
    print("SES relayhost id was not found", file=sys.stderr)
    sys.exit(1)
status, body = api("POST", "/api/v1/edit/domain", {
    "items": [domain],
    "attr": {"relayhost": relay_id},
})
if not ok(body):
    print("failed to assign the SES relayhost to the domain", file=sys.stderr)
    sys.exit(1)

if Path("/var/lib/mailcow-ses-changed").read_text(encoding="utf-8").strip() == "1":
    wait_for_postfix()
    mapped = compose(
        "exec", "-T", "postfix-mailcow", "bash",
        "-c",
        "postmap /opt/postfix/conf/sasl_passwd && chown root:postfix /opt/postfix/conf/sasl_passwd /opt/postfix/conf/sasl_passwd.db && chmod 640 /opt/postfix/conf/sasl_passwd /opt/postfix/conf/sasl_passwd.db",
    )
    if mapped.returncode != 0:
        print(mapped.stderr[-400:], file=sys.stderr)
        sys.exit(1)
    restarted = compose("restart", "postfix-mailcow")
    if restarted.returncode != 0:
        print(restarted.stderr[-400:], file=sys.stderr)
        sys.exit(1)
    wait_for_postfix()
    shown = compose("exec", "-T", "postfix-mailcow", "postconf", "-c", "/opt/postfix/conf", "-h", "relayhost")
    if shown.returncode != 0 or shown.stdout.strip() != nexthop:
        print(f"postfix relayhost is {shown.stdout.strip()!r}", file=sys.stderr)
        sys.exit(1)
    Path("/var/lib/mailcow-ses.sha").write_text(
        Path("/var/lib/mailcow-ses-new.sha").read_text(encoding="utf-8"),
        encoding="utf-8",
    )

admin_stamp = Path("/var/lib/mailcow-admin.sha")
admin_digest = __import__("hashlib").sha256(str(runtime["adminPassword"]).strip().encode()).hexdigest()
if not admin_stamp.is_file() or admin_stamp.read_text(encoding="utf-8").strip() != admin_digest:
    hashed = compose(
        "exec", "-T", "dovecot-mailcow",
        "doveadm", "pw", "-s", "BLF-CRYPT", "-p", str(runtime["adminPassword"]).strip(),
    )
    if hashed.returncode != 0 or not hashed.stdout.strip():
        print("doveadm could not hash the admin password", file=sys.stderr)
        sys.exit(1)
    sql = "UPDATE admin SET password=%s, active='1' WHERE username='admin';\n"
    updated = compose(
        "exec", "-T", "mysql-mailcow",
        "mysql", "--ssl=false", "--socket=/var/run/mysqld/mysqld.sock",
        "-u", "mailcow", f"-p{runtime['dbPass'].strip()}", "mailcow",
        "-e", sql.replace("%s", "'" + hashed.stdout.strip().replace("'", "''") + "'"),
    )
    if updated.returncode != 0:
        print("could not set the mailcow admin password", file=sys.stderr)
        sys.exit(1)
    admin_stamp.write_text(admin_digest + "\n", encoding="utf-8")
PY
EOF
chmod 755 /usr/local/sbin/mailcow-apply

cat >/etc/systemd/system/mailcow-apply.service <<'EOF'
[Unit]
Description=Apply mailcow config and relay outbound mail through SES
After=docker.service network-online.target
Wants=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=0
ExecStart=/usr/local/sbin/mailcow-apply
EOF

cat >/etc/systemd/system/mailcow-apply.timer <<'EOF'
[Unit]
Description=Retry mailcow until the runtime secret and containers are ready

[Timer]
OnBootSec=45s
OnUnitInactiveSec=2min
AccuracySec=15s

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable mailcow-apply.timer
# Extra ClamAV databases, the tlsrpt alias, and MTA-STS. User data does not
# re-run, so the host that is already up needs install-hardening.sh once.
bash <<'INSTALL_HARDENING_EOF'
__INSTALL_HARDENING__
INSTALL_HARDENING_EOF
# Security pocket only. Lists 03:45, upgrade 03:50, reboot 04:00 America/Chicago
# if /var/run/reboot-required exists. Does not reboot during first boot.
bash -s -- 04:00 03:50 03:45 <<'OS_UPDATES_EOF'
__OS_UPDATES_SCRIPT__
OS_UPDATES_EOF
