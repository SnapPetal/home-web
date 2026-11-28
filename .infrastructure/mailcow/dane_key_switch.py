#!/usr/bin/env python3
"""Manual DANE switch; never publishes or removes DNS records.

Install this script as /usr/local/lib/mailcow-dane/dane_key_switch.py next to
the existing helpers. Run as root. Before observe, set the
existing tlsa-required marker and independently publish BOTH 3 1 1 records.
For example: observe --max-ttl 1800 --cache-seconds 3600, wait, then activate.
The operator must determine the maximum of ALL historical positive and negative
TTLs and the configured new TTL, and declare a wait at least twice that maximum
and at least 3600 seconds. This environment previously had no production TLSA,
its negative SOA TTL was 1800, and the planned new TLSA TTL is 300. Recheck
those assumptions. Maintain both records continuously through observation,
switch, and recovery. Resolver TTLs can be cached remaining TTLs, not original
TTLs. This tool cannot establish publication continuity or historical TTLs.
A reboot before activation requires a fresh observe and the full wait again.

After an interruption run resume or rollback; rollback intent survives crashes.
Timers remain disabled and service conditions persist until recovery completes.
During a switch a Docker startup guard checks DNS before containers can restart;
it can delay ALL Docker workloads until DNS and recovery are available. Resume
resets Docker's failed start limit and retries. An SNS start message is required;
an abrupt crash has no separate immediate alert.
Investigate any failed alert and check state before retrying. Never delete TLSA
records as part of recovery. The state and ssl.dane-switch are retained: archive
them only after manual review and an independently planned cache-safe retirement.
"""

import argparse
import fcntl
import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import time
from pathlib import Path

from dane_candidate import validate_candidate
from dane_directory_exchange import exchange
from dane_key_guard import HOSTNAME, public_key_digest
from dane_renew_driver import (check_current_key, internal_acme_disabled,
                               no_certificate_writers, no_compose_certificate_writers,
                               sync_directory, tlsa_required, verify_served_certificate)
from dane_verify import VerificationError, tlsa_records

ROOT = Path('/opt/mailcow-dockerized')
WORK = Path('/var/lib/mailcow-dane')
STATE = 'key-switch.json'
MIN_WAIT = 3600
UNITS = ('mailcow-apply', 'mailcow-hardening', 'mailcow-dane-renew')
SERVICES = ('acme-mailcow', 'dovecot-mailcow', 'nginx-mailcow',
            'postfix-mailcow', 'watchdog-mailcow')
RESOLVERS = ('1.1.1.1', '8.8.8.8')
TOPIC = 'arn:aws:sns:us-east-1:664759038511:personal-server-alerts'
SYSTEMD = Path('/etc/systemd/system')
BLOCK = WORK / 'key-switch-block'
DROPIN = '99-mailcow-dane-key-switch.conf'
CONDITION = '[Unit]\nConditionPathExists=!/var/lib/mailcow-dane/key-switch-block\n'
SCRIPT = Path('/usr/local/lib/mailcow-dane/dane_key_switch.py')
DOCKER_CONDITION = (
    '[Unit]\nWants=network-online.target\nAfter=network-online.target\n'
    '[Service]\nTimeoutStartSec=15min\n'
    'ExecStartPre=/usr/bin/python3 /usr/local/lib/mailcow-dane/dane_key_switch.py boot-check\n'
)


def command(args, *, timeout=180, **kwargs):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=True, **kwargs)


def save(work, state):
    path = work / (STATE + '.new')
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'w') as stream:
        json.dump(state, stream, sort_keys=True)
        stream.write('\n')
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(path, work / STATE)
    sync_directory(work)


def load(work):
    path = work / STATE
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise VerificationError('invalid switch state ownership or permissions')
    state = json.loads(path.read_text())
    if (not isinstance(state, dict)
            or set(state) != {'version', 'phase', 'old', 'new', 'boot', 'observed', 'wait', 'max_ttl', 'target'}
            or state['version'] != 2 or state['phase'] not in
            ('observed', 'quiescing', 'prepared', 'switching', 'switched',
             'unprepared-rollback', 'restoring', 'done', 'rolled-back')
            or state['target'] not in ('old', 'new')
            or any(not isinstance(state[x], str) or not re.fullmatch('[0-9a-f]{64}', state[x]) for x in ('old', 'new'))
            or state['old'] == state['new'] or not isinstance(state['boot'], str)
            or type(state['observed']) not in (int, float) or type(state['wait']) is not int
            or not math.isfinite(state['observed']) or state['observed'] < 0
            or type(state['max_ttl']) is not int or state['max_ttl'] < 1
            or state['wait'] < MIN_WAIT or state['wait'] < 2 * state['max_ttl']):
        raise VerificationError('invalid switch state')
    return state


def boot_id():
    return Path('/proc/sys/kernel/random/boot_id').read_text().strip()


def elapsed():
    return time.clock_gettime(time.CLOCK_BOOTTIME)


def validated_overlap(old, new):
    max_ttl = 0
    for resolver in RESOLVERS:
        result = command(['delv', '@' + resolver, '_25._tcp.' + HOSTNAME, 'TLSA'], timeout=30)
        lines = result.stdout.splitlines()
        if '; fully validated' not in lines:
            raise VerificationError(f'TLSA response is absent or not DNSSEC validated at {resolver}')
        answers = []
        for line in lines:
            fields = line.split()
            if fields and fields[0].lower().rstrip('.') == '_25._tcp.' + HOSTNAME:
                if fields[2:4] == ['IN', 'RRSIG']:
                    continue
                if len(fields) < 8 or not fields[1].isdigit() or fields[2:4] != ['IN', 'TLSA']:
                    raise VerificationError('invalid TLSA answer or TTL')
                max_ttl = max(max_ttl, int(fields[1]))
                answers.append(fields[4:])
        allowed = {record.split()[-1] for record in tlsa_records(answers)}
        if not {old, new} <= allowed:
            raise VerificationError(f'both old and new TLSA records required at {resolver}')
    return max_ttl


def check_overlap(state):
    if validated_overlap(state['old'], state['new']) > state['max_ttl']:
        raise VerificationError('observed TLSA TTL exceeds the declared maximum; re-observe with a larger bound')


def validate_tree(ssl, require_valid=True):
    if not stat.S_ISDIR(ssl.lstat().st_mode):
        raise VerificationError('SSL path is not a directory')
    for path in (ssl / 'key.pem', ssl / HOSTNAME / 'key.pem'):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise VerificationError(f'unsafe SSL private key: {path}')
    digest = public_key_digest(ssl / 'key.pem')
    for path, is_cert in ((ssl / 'cert.pem', True), (ssl / HOSTNAME / 'key.pem', False),
                          (ssl / HOSTNAME / 'cert.pem', True)):
        if public_key_digest(path, certificate=is_cert) != digest:
            raise VerificationError(f'inconsistent SSL tree: {path}')
    # The active fullchain is also suitable as the untrusted chain input.
    if require_valid:
        validate_candidate(ssl / 'cert.pem', ssl / 'key.pem', ssl / 'cert.pem')
    if (ssl / 'cert.pem').read_bytes() != (ssl / HOSTNAME / 'cert.pem').read_bytes():
        raise VerificationError('root and SNI certificates differ')
    return digest


def validate_staged(candidate):
    info = candidate.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise VerificationError('staged certificate directory must be private and owned by the current user')
    for name in ('cert.pem', 'chain.pem', 'key.pem'):
        info = (candidate / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid():
            raise VerificationError(f'unsafe staged file: {name}')
        if name == 'key.pem' and info.st_mode & 0o077:
            raise VerificationError('staged key must be private')
    return validate_candidate(candidate / 'cert.pem', candidate / 'key.pem', candidate / 'chain.pem')


def alert(message):
    env = os.environ.copy()
    for name, file in (('AWS_ACCESS_KEY_ID', 'reader-access-key-id'),
                       ('AWS_SECRET_ACCESS_KEY', 'reader-secret-access-key')):
        path = Path('/etc/mailcow') / file
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            raise VerificationError('unsafe Mailcow alert credential file')
        env[name] = path.read_text().strip()
        if not env[name]:
            raise VerificationError('empty Mailcow alert credential file')
    env['AWS_DEFAULT_REGION'] = 'us-east-1'
    command(['/usr/local/bin/aws', 'sns', 'publish', '--topic-arn', TOPIC,
             '--subject', 'Mailcow DANE key switch', '--message', message,
             '--query', 'MessageId', '--output', 'text'], env=env)


def check_writers(root, ssl, work):
    if not tlsa_required(work):
        raise VerificationError('tlsa-required marker must be present before switching')
    if (work / 'reload-pending').exists():
        raise VerificationError('renewal reload is pending; recover renewal first')
    internal_acme_disabled(root / 'mailcow.conf')
    no_compose_certificate_writers(root, ssl)
    no_certificate_writers(ssl)


def check_initial_units():
    if BLOCK.exists() or BLOCK.is_symlink():
        raise VerificationError('existing switch block marker must be inspected manually')
    if Path(__file__).resolve() != SCRIPT:
        raise VerificationError(f'install the switch tool at {SCRIPT} before observing')
    info = SCRIPT.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
        raise VerificationError('installed switch tool must be root-owned and not group/world writable')
    for path in (SCRIPT.parent, *(SCRIPT.parent / name for name in (
            'dane_candidate.py', 'dane_directory_exchange.py', 'dane_key_guard.py',
            'dane_renew_driver.py', 'dane_renewal.py', 'dane_verify.py', 'dane_issue.py',
            'dane_stage.py'))):
        info = path.lstat()
        if (info.st_uid != 0 or info.st_mode & 0o022
                or not (stat.S_ISDIR(info.st_mode) if path == SCRIPT.parent else stat.S_ISREG(info.st_mode))):
            raise VerificationError(f'unsafe boot guard dependency: {path}')
    if (SYSTEMD / 'docker.service.d' / DROPIN).exists():
        raise VerificationError('existing Docker switch guard must be inspected manually')
    for unit in UNITS:
        if (SYSTEMD / (unit + '.service.d') / DROPIN).exists():
            raise VerificationError(f'{unit} already has a switch condition; inspect manually')
        if command(['systemctl', 'is-enabled', unit + '.timer']).stdout.strip() != 'enabled':
            raise VerificationError(f'{unit}.timer must initially be enabled')
        if command(['systemctl', 'is-active', unit + '.timer']).stdout.strip() != 'active':
            raise VerificationError(f'{unit}.timer must initially be active')
        state = command(['systemctl', 'show', '-p', 'UnitFileState', '--value', unit + '.service']).stdout.strip()
        if state in ('masked', 'masked-runtime', ''):
            raise VerificationError(f'{unit}.service is masked or missing')


def install_dropin(directory, content):
    directory.mkdir(mode=0o755, exist_ok=True)
    if directory.is_symlink():
        raise VerificationError(f'unsafe systemd drop-in directory: {directory}')
    path = directory / DROPIN
    if path.exists() or path.is_symlink():
        if path.is_symlink() or path.read_text() != content:
            raise VerificationError(f'unsafe systemd drop-in: {path}')
        return
    scratch = directory / (DROPIN + '.new')
    fd = os.open(scratch, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW, 0o644)
    with os.fdopen(fd, 'w') as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(scratch, path)
    sync_directory(directory)


def remove_dropin(directory, content):
    path = directory / DROPIN
    if path.exists() or path.is_symlink():
        if path.is_symlink() or path.read_text() != content:
            raise VerificationError(f'unsafe systemd drop-in: {path}')
        path.unlink()
        sync_directory(directory)


def quiesce():
    fd = os.open(BLOCK, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    sync_directory(BLOCK.parent)
    for unit in UNITS:
        command(['systemctl', 'disable', '--now', unit + '.timer'])
    for unit in UNITS:
        install_dropin(SYSTEMD / (unit + '.service.d'), CONDITION)
    install_dropin(SYSTEMD / 'docker.service.d', DOCKER_CONDITION)
    sync_directory(SYSTEMD)
    command(['systemctl', 'daemon-reload'])
    # A pending unit may depend on Docker. Recover Docker before waiting for it.
    command(['systemctl', 'reset-failed', 'docker.service'])
    command(['systemctl', 'start', 'docker.service'], timeout=930)
    # Conditions prevent new activations; do not kill an in-flight job.
    deadline = time.monotonic() + 1800
    for unit in UNITS:
        while True:
            status = command(['systemctl', 'show', '-p', 'ActiveState', '--value', unit + '.service']).stdout.strip()
            if status in ('inactive', 'failed'):
                break
            if status not in ('active', 'activating', 'deactivating', 'reloading') or time.monotonic() >= deadline:
                raise VerificationError(f'{unit}.service did not finish')
            time.sleep(2)


def restore_units():
    # Keep conditions active while enabling timers; they can fire immediately.
    for unit in UNITS:
        command(['systemctl', 'enable', '--now', unit + '.timer'])
    remove_dropin(SYSTEMD / 'docker.service.d', DOCKER_CONDITION)
    command(['systemctl', 'daemon-reload'])
    BLOCK.unlink(missing_ok=True)
    sync_directory(BLOCK.parent)
    for unit in UNITS:
        remove_dropin(SYSTEMD / (unit + '.service.d'), CONDITION)
    command(['systemctl', 'daemon-reload'])


def prepare(ssl, backup, candidate, new):
    if backup.exists() or backup.is_symlink():
        raise VerificationError(f'backup path already exists: {backup}')
    if (ssl / '.dane-switch-preparation').exists():
        raise VerificationError('active SSL tree contains a switch preparation marker')
    for base, dirs, files in os.walk(ssl, followlinks=False):
        for name in dirs + files:
            item = Path(base) / name
            if not (stat.S_ISDIR(item.lstat().st_mode) or stat.S_ISREG(item.lstat().st_mode)):
                raise VerificationError(f'unsupported SSL tree entry: {item}')
    backup.mkdir(mode=0o700)
    marker = backup / '.dane-switch-preparation'
    with marker.open('x') as file:
        file.write('mailcow-dane-switch-v1\n')
        file.flush()
        os.fsync(file.fileno())
    sync_directory(backup)
    sync_directory(backup.parent)
    shutil.copytree(ssl, backup, symlinks=False, dirs_exist_ok=True)
    fullchain = (candidate / 'cert.pem').read_bytes().rstrip() + b'\n' + (candidate / 'chain.pem').read_bytes().lstrip()
    key = (candidate / 'key.pem').read_bytes()
    for directory in (backup, backup / HOSTNAME):
        for name, data in (('cert.pem', fullchain), ('key.pem', key)):
            path = directory / name
            with path.open('wb') as file:
                file.write(data)
                file.flush()
                os.fsync(file.fileno())
    acme_key = backup / 'acme/key.pem'
    if acme_key.exists():
        with acme_key.open('wb') as file:
            os.fchmod(file.fileno(), 0o600)
            file.write(key)
            file.flush()
            os.fsync(file.fileno())
    # Persist the entire copy before publishing its directory entry by exchange.
    for base, dirs, files in os.walk(backup, topdown=False):
        for name in files:
            fd = os.open(Path(base) / name, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        sync_directory(Path(base))
    sync_directory(backup.parent)
    if validate_tree(backup) != new:
        raise VerificationError('prepared SSL tree has wrong key')


def recreate(root, ssl):
    command(['docker', 'compose', 'up', '-d', '--no-deps', '--force-recreate', *SERVICES], cwd=root)
    deadline = time.monotonic() + 180
    while True:
        try:
            # Compare both mounted paths, not only what the host path contains.
            for service in ('postfix-mailcow', 'dovecot-mailcow', 'nginx-mailcow'):
                for relative in ('cert.pem', 'key.pem', HOSTNAME + '/cert.pem', HOSTNAME + '/key.pem'):
                    expected = hashlib.sha256((ssl / relative).read_bytes()).hexdigest()
                    actual = command(['docker', 'compose', 'exec', '-T', service, 'sha256sum',
                                      '/etc/ssl/mail/' + relative], cwd=root).stdout.split()
                    if actual[:1] != [expected]:
                        raise VerificationError(f'{service} has stale SSL mount: {relative}')
            verify_served_certificate(ssl / 'cert.pem')
            return
        except (OSError, VerificationError, subprocess.SubprocessError):
            if time.monotonic() >= deadline:
                raise
            time.sleep(3)


def operate(action, root=ROOT, work=WORK, cache_seconds=None, max_ttl=None):
    root, work = Path(root), Path(work)
    if action not in ('observe', 'activate', 'resume', 'rollback'):
        raise VerificationError('invalid switch action')
    if (not root.is_absolute() or not work.is_absolute() or root.is_symlink() or work.is_symlink()
            or not work.is_dir() or work.stat().st_uid != os.geteuid() or work.stat().st_mode & 0o077):
        raise VerificationError('root/work paths or work directory permissions are unsafe')
    ssl = root / 'data/assets/ssl'
    backup = ssl.parent / 'ssl.dane-switch'
    candidate = work / 'next-certificate'
    lock = os.open(work / '.renew.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if action == 'observe':
            if backup.exists() or backup.is_symlink():
                raise VerificationError('switch state or backup already exists; preserve and inspect it')
            if (work / STATE).exists() and load(work)['phase'] != 'observed':
                raise VerificationError('switch is already in progress; use resume or rollback')
            if (type(max_ttl) is not int or max_ttl < 1
                    or type(cache_seconds) is not int or cache_seconds < MIN_WAIT
                    or cache_seconds < 2 * max_ttl):
                raise VerificationError('cache bound must be at least 3600 seconds and twice the declared maximum TTL')
            check_writers(root, ssl, work)
            check_initial_units()
            old = validate_tree(ssl)
            new = validate_staged(candidate)
            if old == new:
                raise VerificationError('successor key is not distinct')
            ttl = validated_overlap(old, new)
            if ttl > max_ttl:
                raise VerificationError('observed TLSA TTL exceeds the declared maximum TTL')
            save(work, dict(version=2, phase='observed', old=old, new=new,
                            boot=boot_id(), observed=elapsed(), wait=cache_seconds,
                            max_ttl=max_ttl, target='new'))
            return 'Observation recorded. Keep both records published and wait the full bound.'
        state = load(work)
        if action == 'resume' and state['phase'] == 'observed':
            raise VerificationError('nothing has started; use activate after the overlap delay')
        if state['phase'] == 'rolled-back' or (state['phase'] == 'done' and action != 'rollback'):
            raise VerificationError('switch already finished; preserve state and backup for manual review')
        if state['phase'] == 'done':
            check_initial_units()
            check_writers(root, ssl, work)
            check_overlap(state)
            if validate_tree(ssl) != state['new'] or validate_tree(backup) != state['old']:
                raise VerificationError('completed switch directories have changed')
            alert('Starting manual Mailcow DANE rollback. Both TLSA keys must remain published; downtime is expected.')
            state['phase'] = 'switched'
            state['target'] = 'old'
            save(work, state)
        if action == 'rollback' and state['phase'] == 'observed':
            raise VerificationError('nothing has been switched; observation is retained')
        if action == 'rollback' and state['target'] != 'old':
            alert('Starting manual Mailcow DANE rollback. Both TLSA keys must remain published; downtime is expected.')
            state['target'] = 'old'
            save(work, state)
        if action == 'activate' and state['phase'] == 'observed':
            if state['boot'] != boot_id() or elapsed() - state['observed'] < state['wait']:
                raise VerificationError('overlap delay has not elapsed on the observing boot')
            check_overlap(state)
            check_writers(root, ssl, work)
            check_initial_units()
            if validate_tree(ssl) != state['old']:
                raise VerificationError('active key changed after observation')
            if validate_staged(candidate) != state['new']:
                raise VerificationError('successor key changed after observation')
            alert('Starting a manual Mailcow DANE key switch; both TLSA keys must remain published. Downtime is expected.')
            state['phase'] = 'quiescing'
            save(work, state)
        quiesce()
        check_writers(root, ssl, work)
        check_overlap(state)
        # A stale or expired source must not prevent switching to a valid target.
        active = validate_tree(ssl, require_valid=False)
        if state['phase'] == 'quiescing' and state['target'] == 'new':
            if active != state['old']:
                raise VerificationError('unexpected active key before preparation')
            # A partial copy cannot have been exchanged while phase is quiescing.
            if backup.exists():
                if backup.is_symlink() or not backup.is_dir():
                    raise VerificationError('unsafe partial preparation path')
                marker = backup / '.dane-switch-preparation'
                if marker.is_symlink() or not marker.is_file() or marker.read_text() != 'mailcow-dane-switch-v1\n':
                    raise VerificationError('unmarked partial preparation; inspect manually')
                shutil.rmtree(backup)
                sync_directory(backup.parent)
            if validate_staged(candidate) != state['new']:
                raise VerificationError('successor key changed')
            prepare(ssl, backup, candidate, state['new'])
            state['phase'] = 'prepared'
            save(work, state)
        target = state[state['target']]
        if state['phase'] == 'quiescing' and state['target'] == 'old':
            if active != state['old']:
                raise VerificationError('unexpected active key during rollback')
            state['phase'] = 'unprepared-rollback'
            save(work, state)
        if state['phase'] == 'unprepared-rollback':
            if active != state['old'] or state['target'] != 'old':
                raise VerificationError('unexpected key during unprepared rollback')
            validate_tree(ssl)
        else:
            other = validate_tree(backup, require_valid=False)
            if {active, other} != {state['old'], state['new']}:
                raise VerificationError('SSL directories do not contain the recorded key pair')
            validate_tree(ssl if active == target else backup)
            if active != target:
                state['phase'] = 'switching'
                save(work, state)
                # Validate DNS immediately before changing the directory name.
                check_overlap(state)
                exchange(ssl, backup)
                if validate_tree(ssl) != target:
                    raise VerificationError('unexpected key after exchange')
        if state['phase'] != 'unprepared-rollback':
            state['phase'] = 'switched'
            save(work, state)
        check_overlap(state)
        recreate(root, ssl)
        check_current_key(ssl, True)
        check_overlap(state)
        if state['phase'] != 'unprepared-rollback':
            state['phase'] = 'restoring'
            save(work, state)
        restore_units()
        state['phase'] = 'rolled-back' if state['target'] == 'old' else 'done'
        save(work, state)
        alert('Mailcow DANE key switch recovery completed. Keep both TLSA records published; review the preserved SSL directory.')
        return 'Completed; both TLSA records and the other SSL directory must be retained.'
    finally:
        os.close(lock)


def boot_check():
    if not tlsa_required(WORK):
        raise VerificationError('TLSA-required marker is missing')
    state = load(WORK)
    if state['phase'] == 'observed':
        raise VerificationError('unexpected boot guard before switch')
    # Docker must be recoverable even when the source certificate has expired.
    active = validate_tree(ROOT / 'data/assets/ssl', require_valid=False)
    if active not in (state['old'], state['new']):
        raise VerificationError('active boot key is not recorded in switch state')
    check_overlap(state)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=('observe', 'activate', 'resume', 'rollback', 'boot-check'))
    parser.add_argument('--cache-seconds', type=int, help='wait at least 3600 seconds and twice --max-ttl; required for observe')
    parser.add_argument('--max-ttl', type=int, help='maximum historical positive/negative and new authoritative TTL, seconds; required for observe')
    args = parser.parse_args()
    try:
        if os.geteuid() != 0:
            raise VerificationError('run as root on the Mailcow host')
        if args.action == 'boot-check':
            if args.cache_seconds is not None or args.max_ttl is not None:
                raise VerificationError('TTL options are not valid for boot-check')
            boot_check()
            return 0
        if (args.cache_seconds is not None or args.max_ttl is not None) and args.action != 'observe':
            raise VerificationError('TTL options are only valid for observe')
        print(operate(args.action, cache_seconds=args.cache_seconds, max_ttl=args.max_ttl))
        return 0
    except (OSError, ValueError, VerificationError, subprocess.SubprocessError) as error:
        print(f'DANE switch failed ({type(error).__name__}): {error}. Inspect state and unit controls; retain both TLSA records.', file=sys.stderr)
        if args.action == 'boot-check':
            return 1
        try:
            alert('Mailcow DANE key switch failed or requires recovery. Inspect the host state and persistent unit controls. Keep both TLSA records published.')
        except (OSError, VerificationError, subprocess.SubprocessError):
            print('SNS alert failed; notify the operator independently.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
