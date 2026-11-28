#!/bin/bash
# Existing hosts need this installer once; user data runs only on first boot.
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then
  echo "Run as root: sudo bash install-hardening.sh" >&2
  exit 1
fi
install -d /usr/local/sbin /etc/systemd/system /var/lib
cat > /usr/local/sbin/mailcow-hardening <<'HARDENING_EOF'
#!/bin/bash
# Extra ClamAV signatures, tlsrpt alias, and MTA-STS policy.
set -euo pipefail
secret_id=mailcow/runtime
region=us-east-1
domain=thonbecker.biz
mail_hostname=mail.thonbecker.biz
alias_target_local=thon
root=/opt/mailcow-dockerized
key_id_file=/etc/mailcow/reader-access-key-id
secret_file=/etc/mailcow/reader-secret-access-key
log=/var/log/mailcow-hardening.log

say() {
  printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$log"
}

if [ ! -s "$key_id_file" ] || [ ! -s "$secret_file" ] || [ ! -d "$root" ]; then
  say "waiting for the mailcow reader keys and /opt/mailcow-dockerized"
  exit 0
fi

export AWS_ACCESS_KEY_ID
AWS_ACCESS_KEY_ID=$(cat "$key_id_file")
export AWS_SECRET_ACCESS_KEY
AWS_SECRET_ACCESS_KEY=$(cat "$secret_file")
export AWS_DEFAULT_REGION="$region"
runtime_json=$(aws secretsmanager get-secret-value \
  --secret-id "$secret_id" \
  --region "$region" \
  --query SecretString \
  --output text)
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
export RUNTIME_JSON="$runtime_json"
export MAIL_DOMAIN="$domain"
export MAIL_HOSTNAME="$mail_hostname"
export ALIAS_TARGET_LOCAL="$alias_target_local"
export MAILCOW_ROOT="$root"
unset runtime_json

set +e
python3 - <<'PY' 2>&1 | tee -a "$log"
import hashlib
import json
import os
import re
import socket
import ssl
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

runtime = json.loads(os.environ["RUNTIME_JSON"])
domain = os.environ["MAIL_DOMAIN"]
mail_hostname = os.environ["MAIL_HOSTNAME"]
alias_target_local = os.environ["ALIAS_TARGET_LOCAL"]
root = Path(os.environ["MAILCOW_ROOT"])
fresh = root / "data" / "conf" / "clamav" / "freshclam.conf"
stamp = Path("/var/lib/mailcow-clamav-extra.sha")
acme_stamp = Path("/var/lib/mailcow-mta-sts-acme")
budget = 800_000_000
begin = "# BEGIN homeweb-sanesecurity\n"
end = "# END homeweb-sanesecurity\n"
# Mailcow's clamd.sh already rsyncs junk, jurlbl, jurbla, phish, phishtank,
# scam, spamimg, blurl, rogue, sanesecurity.ftm, and sigwhitelist.ign2.
# These are the other current free Sanesecurity sets with a low false-positive
# rate. Spam, foxhole, badmacro, and the discontinued EICAR stubs are omitted.
# The files are about 1 MB together. The byte budget below rejects a future
# feed that would push the extra set toward 1 GB of ClamAV RAM.
urls = (
    "https://sigs.mailborder.com/MiscreantPunch099-Low.ldb",
    "https://sigs.mailborder.com/MiscreantPunch099-INFO-Low.ldb",
    "https://sigs.mailborder.com/porcupine.ndb",
    "https://sigs.mailborder.com/porcupine.hsb",
    "https://sigs.mailborder.com/bofhland_malware_attach.hdb",
    "https://sigs.mailborder.com/malwarehash.hsb",
    "https://sigs.mailborder.com/hackingteam.hsb",
    "https://sigs.mailborder.com/winnow_malware_links.ndb",
    "https://sigs.mailborder.com/shelter.ldb",
    "https://sigs.mailborder.com/bofhland_malware_URL.ndb",
    "https://sigs.mailborder.com/bofhland_phishing_URL.ndb",
)
names = tuple(url.rsplit("/", 1)[-1] for url in urls)

def waiting(message):
    print(message, file=sys.stderr)
    sys.exit(10)

def fail(message):
    print(message, file=sys.stderr)
    sys.exit(1)

def compose(*args):
    return subprocess.run(
        ["docker", "compose", *args],
        cwd=root,
        text=True,
        capture_output=True,
        check=False,
    )

if not fresh.is_file():
    waiting("freshclam.conf is not on disk yet")

block = begin + "".join(f"DatabaseCustomURL {url}\n" for url in urls) + end
text = fresh.read_text(encoding="utf-8")
pattern = re.compile(
    r"# BEGIN homeweb-sanesecurity\n.*?# END homeweb-sanesecurity\n",
    re.S,
)
if pattern.search(text):
    updated = pattern.sub(block, text, count=1)
else:
    if text and not text.endswith("\n"):
        text += "\n"
    updated = text + block
conf_changed = updated != fresh.read_text(encoding="utf-8")
if conf_changed:
    fresh.write_text(updated, encoding="utf-8")
    fresh.chmod(0o644)
digest = hashlib.sha256(block.encode()).hexdigest()

running = compose("ps", "--status", "running", "--format", "{{.Service}}")
services = set(running.stdout.split()) if running.returncode == 0 else set()
# A ClamAV problem must not skip the alias or the MTA-STS policy. The timer
# retries this script, and those two do not depend on clamd.
clamd_error = None

def database_sizes():
    sizes = {}
    for name in names:
        stat = compose(
            "exec", "-T", "clamd-mailcow",
            "stat", "-c", "%s", f"/var/lib/clamav/{name}",
        )
        if stat.returncode != 0:
            sizes[name] = None
            continue
        try:
            sizes[name] = int(stat.stdout.strip())
        except ValueError:
            sizes[name] = None
    return sizes

if "clamd-mailcow" not in services:
    clamd_error = "clamd-mailcow is not running yet"
else:
    need_freshclam = conf_changed or not stamp.is_file() or stamp.read_text(encoding="utf-8").strip() != digest
    sizes = database_sizes()
    if any(size is None for size in sizes.values()):
        need_freshclam = True
    if need_freshclam:
        fetched = compose("exec", "-T", "clamd-mailcow", "freshclam")
        if fetched.returncode != 0:
            tail = (fetched.stderr or fetched.stdout or "").strip().splitlines()
            clamd_error = "freshclam failed: " + (tail[-1] if tail else "no output")
        else:
            sizes = database_sizes()
            missing = [name for name, size in sizes.items() if size is None]
            if missing:
                clamd_error = "missing ClamAV databases after freshclam: " + ", ".join(missing)
            else:
                total = sum(size for size in sizes.values() if size is not None)
                if total > budget:
                    compose(
                        "exec", "-T", "clamd-mailcow",
                        "rm", "-f", *[f"/var/lib/clamav/{name}" for name in names],
                    )
                    clamd_error = f"extra ClamAV databases are {total} bytes, over the {budget} byte budget"
                else:
                    # freshclam's NotifyClamd reloads as well. nc's exit status is not a
                    # reliable signal, and a failed poke must not download the databases again.
                    compose(
                        "exec", "-T", "clamd-mailcow",
                        "bash", "-c", "echo RELOAD | nc 127.0.0.1 3310",
                    )
                    stamp.write_text(digest + "\n", encoding="utf-8")
                    print("loaded extra ClamAV databases", file=sys.stderr)

required = (
    "apiKey",
    "dbPass",
    "mtaStsMode",
    "mtaStsId",
    "mtaStsMaxAge",
    "mtaStsMx",
    "tlsRptLocalPart",
)
for key in required:
    if str(runtime.get(key, "")).strip() in {"", "REPLACE_ME", "PENDING"}:
        waiting(f"mailcow/runtime {key} is not set yet")

mode = str(runtime["mtaStsMode"]).strip().lower()
policy_id = str(runtime["mtaStsId"]).strip()
mx = str(runtime["mtaStsMx"]).strip().lower()
local_part = str(runtime["tlsRptLocalPart"]).strip().lower()
try:
    max_age = int(str(runtime["mtaStsMaxAge"]).strip())
except ValueError:
    fail("mailcow/runtime mtaStsMaxAge is not an integer")
if mode not in {"testing", "enforce", "none"}:
    fail("mailcow/runtime mtaStsMode must be testing, enforce, or none")
if not re.fullmatch(r"[0-9]{14}", policy_id):
    fail("mailcow/runtime mtaStsId must be 14 digits")
if not re.fullmatch(r"[a-z0-9.-]+\.[a-z0-9.-]+", mx):
    fail("mailcow/runtime mtaStsMx is not a hostname")
if max_age < 1 or max_age > 31536000:
    fail("mailcow/runtime mtaStsMaxAge is out of range")
if not re.fullmatch(r"[a-z0-9._+-]+", local_part):
    fail("mailcow/runtime tlsRptLocalPart is not a local part")
api_key = str(runtime["apiKey"]).strip()
db_pass = str(runtime["dbPass"]).strip()

def mysql(sql):
    result = compose(
        "exec", "-T", "-e", f"MYSQL_PWD={db_pass}", "mysql-mailcow",
        "mysql", "--ssl=false", "--socket=/var/run/mysqld/mysqld.sock",
        "-N", "-B", "-u", "mailcow", "mailcow", "-e", sql,
    )
    if result.returncode != 0:
        fail("mysql query failed")
    return result.stdout

real_getaddrinfo = socket.getaddrinfo
def loopback_getaddrinfo(host, port, *args, **kwargs):
    if host == mail_hostname:
        host = "127.0.0.1"
    return real_getaddrinfo(host, port, *args, **kwargs)
socket.getaddrinfo = loopback_getaddrinfo
ssl._create_default_https_context = ssl._create_unverified_context

def api(method, path, payload=None):
    data = None if payload is None else json.dumps(payload).encode()
    request = urllib.request.Request(
        f"https://{mail_hostname}{path}",
        data=data,
        method=method,
        headers={
            "X-API-Key": api_key,
            "Content-Type": "application/json",
            "Host": mail_hostname,
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            body = response.read().decode()
            code = response.status
    except urllib.error.HTTPError as error:
        body = error.read().decode()
        code = error.code
    except Exception as error:
        waiting(f"mailcow API is not ready: {error}")
    return code, body

def accepted(body):
    try:
        parsed = json.loads(body)
    except json.JSONDecodeError:
        return False
    rows = parsed if isinstance(parsed, list) else [parsed]
    return any(isinstance(row, dict) and str(row.get("type", "")) == "success" for row in rows)

status, _body = api("GET", "/api/v1/get/status/version")
if status != 200:
    waiting("mailcow API did not return version")

alias = f"{local_part}@{domain}"
target = f"{alias_target_local}@{domain}"
status, body = api("GET", "/api/v1/get/alias/all")
alias_exists = False
if status == 200:
    try:
        rows = json.loads(body)
    except json.JSONDecodeError:
        rows = []
    if isinstance(rows, list):
        alias_exists = any(
            isinstance(row, dict) and str(row.get("address", "")).lower() == alias
            for row in rows
        )
if not alias_exists:
    status, body = api("POST", "/api/v1/add/alias", {
        "active": "1",
        "address": alias,
        "goto": target,
        "sogo_visible": "1",
    })
    if not accepted(body):
        fail(f"failed to add alias {alias}")
    print(f"added alias {alias}", file=sys.stderr)

quoted_domain = domain.replace("'", "")
selected = mysql(
    "SELECT version, mode, mx, max_age, active, id "
    f"FROM mta_sts WHERE domain='{quoted_domain}'"
).splitlines()
current = selected[0].strip() if selected else ""
desired_version = "stsv1"
fields = {
    "domain": domain,
    "version": "STSv1",
    "mode": mode,
    "mx": mx,
    "max_age": max_age,
    "active": "1",
}
if not current:
    status, body = api("POST", "/api/v1/add/mta-sts", fields)
    if not accepted(body):
        fail("failed to add the MTA-STS policy")
    print("added MTA-STS policy", file=sys.stderr)
else:
    cols = current.split("\t")
    if len(cols) != 6:
        fail("unexpected mta_sts row")
    version, row_mode, row_mx, row_age, row_active, _row_id = cols
    if (
        version.lower() != desired_version
        or row_mode.lower() != mode
        or row_mx.lower() != mx
        or int(row_age) != max_age
        or str(row_active) != "1"
    ):
        status, body = api("POST", "/api/v1/edit/mta-sts", {
            "items": [domain],
            "attr": {
                "version": "STSv1",
                "mode": mode,
                "mx": mx,
                "max_age": max_age,
                "active": "1",
            },
        })
        if not accepted(body):
            fail("failed to edit the MTA-STS policy")
        print("updated MTA-STS policy", file=sys.stderr)
mysql(
    "UPDATE mta_sts SET id='{id}' WHERE domain='{domain}' AND mode='{mode}' "
    "AND mx='{mx}' AND max_age={max_age} AND active=1 AND id<>'{id}'".format(
        id=policy_id,
        domain=quoted_domain,
        mode=mode,
        mx=mx,
        max_age=max_age,
    )
)

def ipv4(host):
    try:
        infos = real_getaddrinfo(host, 443, socket.AF_INET)
    except socket.gaierror:
        return set()
    return {item[4][0] for item in infos}

def internal_acme_enabled(conf_path):
    settings = []
    for line in conf_path.read_text(encoding="utf-8").splitlines():
        match = re.fullmatch(r"\s*SKIP_LETS_ENCRYPT\s*=\s*([ny])\s*", line)
        if match:
            settings.append(match.group(1))
        elif re.match(r"\s*SKIP_LETS_ENCRYPT\s*=", line):
            fail("invalid SKIP_LETS_ENCRYPT in mailcow.conf")
    if len(settings) > 1:
        fail("duplicate SKIP_LETS_ENCRYPT in mailcow.conf")
    return not settings or settings[0] == "n"

policy_name = f"mta-sts.{domain}"
if ipv4(policy_name) and ipv4(policy_name) == ipv4(mail_hostname):
    previous = acme_stamp.read_text(encoding="utf-8").strip() if acme_stamp.is_file() else ""
    if previous != policy_id:
        if internal_acme_enabled(root / "mailcow.conf"):
            restarted = compose("restart", "acme-mailcow")
            if restarted.returncode != 0:
                fail("could not restart acme-mailcow")
            acme_stamp.write_text(policy_id + "\n", encoding="utf-8")
            print("restarted acme-mailcow so it can request mta-sts", file=sys.stderr)
        else:
            print("internal ACME disabled; external certificate management must cover mta-sts", file=sys.stderr)
else:
    print(
        f"{policy_name} does not resolve to the same addresses as {mail_hostname} yet",
        file=sys.stderr,
    )
if clamd_error == "clamd-mailcow is not running yet":
    waiting(clamd_error)
if clamd_error:
    fail(clamd_error)
print("mailcow hardening applied", file=sys.stderr)
PY
rc=$?
set -e
if [ "$rc" -eq 10 ]; then
  exit 0
fi
exit "$rc"
HARDENING_EOF
chmod 755 /usr/local/sbin/mailcow-hardening
cat > /etc/systemd/system/mailcow-hardening.service <<'EOF'
[Unit]
Description=Apply extra ClamAV signatures, the tlsrpt alias, and MTA-STS
After=docker.service network-online.target mailcow-apply.service
Wants=network-online.target

[Service]
Type=oneshot
TimeoutStartSec=0
ExecStart=/usr/local/sbin/mailcow-hardening
EOF
cat > /etc/systemd/system/mailcow-hardening.timer <<'EOF'
[Unit]
Description=Retry Mailcow hardening until ClamAV, the alias, and MTA-STS are set

[Timer]
OnBootSec=3min
OnUnitInactiveSec=5min
AccuracySec=30s

[Install]
WantedBy=timers.target
EOF
systemctl daemon-reload
systemctl enable mailcow-hardening.timer
systemctl start mailcow-hardening.service || true
