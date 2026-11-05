#!/usr/bin/env python3
"""Transactional image-only updates on the existing OnlyOffice host.

All state is root-only. No credentials are changed in Secrets Manager, and no
instance, volume, database, snapshot, or IAM recovery operation is performed.
"""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET


class ApplyError(RuntimeError):
    pass


class ApplyInterrupted(ApplyError):
    pass


def atomic_write(path, text):
    path = Path(path)
    fd, temporary = tempfile.mkstemp(prefix=f'.{path.name}.', dir=path.parent)
    try:
        with os.fdopen(fd, 'w') as stream:
            stream.write(text)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        directory = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def durable_unlink(path):
    path.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def image_compose(text, image):
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._:/@-]*', image):
        raise ApplyError('Invalid OnlyOffice image reference')
    lines = text.splitlines(keepends=True)
    in_service = False
    found = 0
    for index, line in enumerate(lines):
        service = re.match(r'^  ([A-Za-z0-9_-]+):\s*$', line)
        if service:
            in_service = service[1] == 'onlyoffice'
        elif in_service and re.match(r'^    image:\s*', line):
            lines[index] = f'    image: {image}\n'
            found += 1
    if found != 1:
        raise ApplyError('Expected exactly one OnlyOffice image in compose.yml')
    return ''.join(lines)


def command(args, *, timeout=30, env=None):
    try:
        result = subprocess.run(args, capture_output=True, text=True,
                                timeout=timeout, env=env, check=False)
    except subprocess.TimeoutExpired as error:
        raise ApplyError(f'{args[0]} timed out') from error
    if result.returncode:
        # In particular, never print compose config, env files or secret payloads.
        raise ApplyError(f'{args[0]} failed (exit {result.returncode})')
    return result.stdout.strip()


class Updater:
    def __init__(self, config=Path('/etc/onlyoffice'), state=Path('/var/lib/onlyoffice-release'),
                 run=command, clock=time.monotonic, sleep=time.sleep, health_timeout=300):
        self.config, self.state = Path(config), Path(state)
        self.run, self.clock, self.sleep = run, clock, sleep
        self.health_timeout = health_timeout
        self.compose = self.config / 'compose.yml'
        self.journal = self.state / 'transaction.json'
        self.failed = self.state / 'failed-pin'

    def dc(self, *args, compose=None, timeout=30):
        return self.run(['docker', 'compose', '--project-directory', str(self.config),
                         '-f', str(compose or self.compose), *args], timeout=timeout)

    def running_image(self):
        cid = self.dc('ps', '--status', 'running', '-q', 'onlyoffice')
        if not cid or len(cid.splitlines()) != 1:
            raise ApplyError('OnlyOffice must have exactly one running container')
        return self.run(['docker', 'inspect', '--format', '{{.Image}}', cid])

    def healthy(self, image):
        try:
            if self.running_image() != image:
                return False
            xml = self.run(['curl', '--fail', '--silent', '--show-error', '--max-time', '5',
                            'http://127.0.0.1:8080/hosting/discovery'], timeout=10)
            return ET.fromstring(xml).tag == 'wopi-discovery'
        except ApplyInterrupted:
            raise
        except (ApplyError, ET.ParseError):
            return False

    def wait_healthy(self, image):
        deadline = self.clock() + self.health_timeout
        while True:
            if self.healthy(image):
                return True
            remaining = deadline - self.clock()
            if remaining <= 0:
                return False
            self.sleep(min(5, remaining))

    def remember_healthy(self, image):
        if not re.fullmatch(r'sha256:[a-f0-9]{64}', image):
            raise ApplyError('Docker returned an invalid image ID')
        # A local tag prevents pruning and permits rollback without the registry.
        rollback_ref = 'onlyoffice-rollback:previous'
        self.run(['docker', 'tag', image, rollback_ref])
        atomic_write(self.state / 'healthy-compose.yml',
                     image_compose(self.compose.read_text(), rollback_ref))
        atomic_write(self.state / 'healthy-env', (self.config / 'env').read_text())
        atomic_write(self.state / 'healthy-image', image + '\n')

    def rollback(self, transaction):
        atomic_write(self.failed, transaction['pin_hash'] + '\n')
        transaction['status'] = 'rolling_back'
        atomic_write(self.journal, json.dumps(transaction))
        try:
            atomic_write(self.compose, (self.state / 'healthy-compose.yml').read_text())
            atomic_write(self.config / 'env', (self.state / 'healthy-env').read_text())
            self.dc('up', '-d', '--no-deps', '--pull', 'never', 'onlyoffice', timeout=180)
            if not self.wait_healthy(transaction['previous_image']):
                raise ApplyError('Previous OnlyOffice image did not recover within five minutes')
        except (ApplyInterrupted, KeyboardInterrupt):
            # Shutdown is not evidence that rollback failed. Resume next boot.
            raise
        except BaseException:
            transaction['status'] = 'rollback_failed'
            atomic_write(self.journal, json.dumps(transaction))
            raise
        durable_unlink(self.journal)
        print('Previous OnlyOffice image restored and WOPI discovery verified.', flush=True)

    def recover_interrupted(self):
        if not self.journal.exists():
            return
        transaction = json.loads(self.journal.read_text())
        if transaction['status'] == 'rollback_failed':
            raise ApplyError('Rollback previously failed; automatic changes are blocked for investigation')
        self.rollback(transaction)
        raise ApplyError('Recovered an interrupted release; its image remains blocked')

    def apply(self, pins):
        image = str(json.loads(pins).get('onlyoffice', '')).strip()
        candidate = image_compose(self.compose.read_text(), image)
        pin_hash = hashlib.sha256(image.encode()).hexdigest()
        # Honor the old updater's failed-pin file when installing this version.
        old_failed = self.state.parent / 'onlyoffice-image-failed'
        legacy_hash = hashlib.sha256(pins.encode()).hexdigest()
        if ((self.failed.exists() and self.failed.read_text().strip() == pin_hash)
                or (old_failed.exists() and old_failed.read_text().strip() == legacy_hash)):
            raise ApplyError('This OnlyOffice image previously failed; change the pin before retrying')
        previous = self.running_image()
        if not self.healthy(previous):
            raise ApplyError('Current OnlyOffice image is not healthy; leaving its configuration unchanged')
        candidate_path = self.config / '.compose.candidate.yml'
        try:
            atomic_write(candidate_path, candidate)
            self.dc('config', '--quiet', compose=candidate_path)
            # Pull completes before the running config or container changes.
            self.run(['docker', 'pull', image], timeout=900)
            desired = self.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image])
            if not re.fullmatch(r'sha256:[a-f0-9]{64}', desired):
                raise ApplyError('Docker returned an invalid candidate image ID')
            # Check again after a possibly lengthy download, then save the exact
            # running image and settings. The shared lock excludes runtime writes.
            if not self.healthy(previous):
                raise ApplyError('OnlyOffice became unhealthy before switching; leaving it unchanged')
            if desired == previous:
                atomic_write(self.compose, candidate)
                print('Pinned image already running and healthy; no restart needed.', flush=True)
                return
            self.remember_healthy(previous)
            transaction = {'previous_image': previous, 'desired_image': desired,
                           'pin_hash': pin_hash, 'status': 'applying'}
            # Persist failure suppression and recovery state before changing live
            # files. SIGKILL/reboot is recovered before reading another release.
            atomic_write(self.failed, pin_hash + '\n')
            atomic_write(self.journal, json.dumps(transaction))
            try:
                atomic_write(self.compose, candidate)
                self.dc('up', '-d', '--no-deps', '--pull', 'never', 'onlyoffice', timeout=180)
                if not self.wait_healthy(desired):
                    raise ApplyError('New image failed WOPI discovery within five minutes')
            except BaseException as error:
                self.rollback(transaction)
                raise ApplyError('OnlyOffice release failed; healthy previous image restored and failed pin blocked') from error
            # Finish the transaction before updating the next rollback baseline.
            durable_unlink(self.failed)
            durable_unlink(self.journal)
            print('OnlyOffice image updated and WOPI discovery verified.', flush=True)
        finally:
            candidate_path.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--secret-id', required=True)
    parser.add_argument('--region', required=True)
    args = parser.parse_args()
    os.umask(0o077)
    updater = Updater()
    updater.state.mkdir(mode=0o700, parents=True, exist_ok=True)
    updater.state.chmod(0o700)
    def interrupted(_signum, _frame):
        raise ApplyInterrupted('OnlyOffice release interrupted')
    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        with open('/run/lock/onlyoffice-apply.lock', 'w') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print('Another OnlyOffice apply is active; leaving it to finish.')
                return 0
            updater.recover_interrupted()
            env = dict(os.environ)
            env['AWS_ACCESS_KEY_ID'] = (updater.config / 'reader-access-key-id').read_text().strip()
            env['AWS_SECRET_ACCESS_KEY'] = (updater.config / 'reader-secret-access-key').read_text().strip()
            pins = command(['aws', 'secretsmanager', 'get-secret-value', '--secret-id', args.secret_id,
                            '--region', args.region, '--query', 'SecretString', '--output', 'text',
                            '--no-cli-pager', '--cli-connect-timeout', '10', '--cli-read-timeout', '30'],
                           env=env, timeout=60)
            updater.apply(pins)
        return 0
    except (ApplyError, OSError, ValueError) as error:
        print(f'OnlyOffice release: {error}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
