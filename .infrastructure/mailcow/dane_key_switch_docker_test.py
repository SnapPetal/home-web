"""Isolated real Compose bind-mount switch/interrupt/rollback exercise.

Uses only an already-present busybox:latest image, private test CA and a unique
Compose project, with no network or host ports. DNS, SNS, systemd and socket
verification are simulated; directory preparation, exchange, Compose recreation,
container mount checks and certificate validation are real.
"""

import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dane_key_switch as switch
from dane_candidate import HOSTNAMES, validate_candidate
from dane_directory_exchange import exchange
from dane_key_guard import public_key_digest


class DockerSwitchTests(unittest.TestCase):
    def docker(self, *args, cwd=None):
        return subprocess.run(['docker', *args], cwd=cwd, capture_output=True,
                              text=True, timeout=180, check=True).stdout.strip()

    def openssl(self, *args):
        subprocess.run(['openssl', *map(str, args)], capture_output=True, timeout=60, check=True)

    def setUp(self):
        try:
            self.docker('info', '--format', '{{.ServerVersion}}')
            self.docker('image', 'inspect', 'busybox:latest')
            self.docker('compose', 'version')
        except (OSError, subprocess.SubprocessError):
            self.skipTest('requires Docker Compose, a working daemon, and locally present busybox:latest')
        self.temp = tempfile.TemporaryDirectory(prefix='dane-switch-test-', dir=Path.cwd())
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / 'mailcow'
        self.work = self.base / 'work'
        self.ssl = self.root / 'data/assets/ssl'
        self.ssl.mkdir(parents=True)
        self.work.mkdir(mode=0o700)
        self.candidate = self.work / 'next-certificate'
        self.candidate.mkdir(mode=0o700)
        self.project = 'dane-switch-test-' + self.base.name.removeprefix('dane-switch-test-')
        self.environment = patch.dict(os.environ, {'COMPOSE_PROJECT_NAME': self.project}, clear=False)
        self.environment.start()
        self.addCleanup(self.environment.stop)
        self.addCleanup(self.cleanup_compose)
        ca_key, ca = self.base / 'ca.key', self.base / 'ca.pem'
        self.openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30',
                     '-keyout', ca_key, '-out', ca, '-subj', '/CN=Isolated DANE CA')
        ext = self.base / 'extensions.cnf'
        ext.write_text('subjectAltName=' + ','.join('DNS:' + name for name in HOSTNAMES)
                       + '\nextendedKeyUsage=serverAuth\n')
        for directory in (self.ssl, self.candidate):
            key = directory / 'key.pem'
            csr = directory / 'request.pem'
            cert = directory / 'cert.pem'
            self.openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', key,
                         '-out', csr, '-subj', '/CN=mail.thonbecker.biz')
            key.chmod(0o600)
            self.openssl('x509', '-req', '-in', csr, '-CA', ca, '-CAkey', ca_key,
                         '-CAcreateserial', '-out', cert, '-days', '30', '-extfile', ext)
        (self.candidate / 'chain.pem').write_bytes(ca.read_bytes())
        with (self.ssl / 'cert.pem').open('ab') as stream:
            stream.write(ca.read_bytes())
        sni = self.ssl / switch.HOSTNAME
        sni.mkdir()
        for name in ('key.pem', 'cert.pem'):
            (sni / name).write_bytes((self.ssl / name).read_bytes())
        (sni / 'key.pem').chmod(0o600)
        self.old = public_key_digest(self.ssl / 'key.pem')
        self.new = public_key_digest(self.candidate / 'key.pem')
        services = {service: {'image': 'busybox:latest', 'network_mode': 'none',
                              'command': ['sh', '-c', 'exec sleep 3600'],
                              'volumes': [str(self.ssl) + ':/etc/ssl/mail:ro']}
                    for service in switch.SERVICES}
        (self.root / 'compose.json').write_text(json.dumps({'services': services}))
        self.docker('compose', '-f', 'compose.json', 'up', '-d', '--no-build', '--pull', 'never', cwd=self.root)
        # Compose discovers compose.yaml, not compose.json, by default.
        (self.root / 'compose.json').rename(self.root / 'compose.yaml')
        self.now = 1.0
        self.calls = []
        self.patches = [
            patch.object(switch, 'elapsed', side_effect=lambda: self.now),
            patch.object(switch, 'boot_id', return_value='test-boot'),
            patch.object(switch, 'validated_overlap', return_value=300),
            patch.object(switch, 'check_writers'),
            patch.object(switch, 'check_initial_units'),
            patch.object(switch, 'check_current_key'),
            patch.object(switch, 'quiesce'),
            patch.object(switch, 'restore_units'),
            patch.object(switch, 'verify_served_certificate'),
            patch.object(switch, 'alert', side_effect=self.calls.append),
            patch.object(switch, 'validate_candidate',
                         side_effect=lambda cert, key, chain: validate_candidate(cert, key, chain, ca)),
        ]
        for item in self.patches:
            item.start()
            self.addCleanup(item.stop)

    def cleanup_compose(self):
        # The project name is unique; never stop or prune unrelated containers.
        if (self.root / 'compose.yaml').exists():
            result = subprocess.run(['docker', 'compose', 'down', '--remove-orphans'],
                                    cwd=self.root, capture_output=True, text=True, timeout=180)
        else:
            result = subprocess.run(['docker', 'compose', '-f', 'compose.json', 'down', '--remove-orphans'],
                                    cwd=self.root, capture_output=True, text=True, timeout=180)
        if result.returncode:
            self.fail('could not clean up isolated Compose project: ' + result.stderr)

    def action(self, action, wait=None, maximum=None):
        return switch.operate(action, self.root, self.work, wait, maximum)

    def mounted_key(self, service):
        return self.docker('compose', 'exec', '-T', service, 'cat', '/etc/ssl/mail/key.pem', cwd=self.root)

    def container_id(self, service):
        return self.docker('compose', 'ps', '-q', service, cwd=self.root)

    def test_interrupted_exchange_partial_recreation_resume_and_rollback(self):
        self.action('observe', 3600, 1800)
        self.now += 3600
        before = {service: self.container_id(service) for service in switch.SERVICES}
        old_key = (self.ssl / 'key.pem').read_text().strip()
        def crash_after_exchange(first, second):
            exchange(first, second)
            raise OSError('simulated crash immediately after exchange')
        with patch.object(switch, 'exchange', side_effect=crash_after_exchange):
            with self.assertRaises(OSError):
                self.action('activate')
        self.assertEqual(public_key_digest(self.ssl / 'key.pem'), self.new)
        self.assertEqual(public_key_digest(self.ssl.parent / 'ssl.dane-switch/key.pem'), self.old)
        for service in switch.SERVICES:
            self.assertEqual(self.container_id(service), before[service])
            self.assertEqual(self.mounted_key(service), old_key)
        # Crash in the middle of recreating the five services leaves mixed mounts.
        def partial(root, ssl):
            self.docker('compose', 'up', '-d', '--no-deps', '--force-recreate',
                        *switch.SERVICES[:2], cwd=root)
            raise OSError('simulated crash during container recreation')
        with patch.object(switch, 'recreate', side_effect=partial):
            with self.assertRaises(OSError):
                self.action('resume')
        self.assertNotEqual(self.mounted_key(switch.SERVICES[0]), old_key)
        self.assertEqual(self.mounted_key(switch.SERVICES[-1]), old_key)
        self.action('resume')
        new_key = (self.ssl / 'key.pem').read_text().strip()
        for service in switch.SERVICES:
            self.assertNotEqual(self.container_id(service), before[service])
            self.assertEqual(self.mounted_key(service), new_key)
        self.assertEqual(json.loads((self.work / switch.STATE).read_text())['phase'], 'done')
        with patch.object(switch, 'exchange', side_effect=crash_after_exchange):
            with self.assertRaises(OSError):
                self.action('rollback')
        self.assertEqual(public_key_digest(self.ssl / 'key.pem'), self.old)
        for service in switch.SERVICES:
            self.assertEqual(self.mounted_key(service), new_key)
        self.action('resume')
        for service in switch.SERVICES:
            self.assertEqual(self.mounted_key(service), old_key)
        self.assertEqual(public_key_digest(self.ssl / 'key.pem'), self.old)
        self.assertEqual(public_key_digest(self.ssl.parent / 'ssl.dane-switch/key.pem'), self.new)
        self.assertEqual(json.loads((self.work / switch.STATE).read_text())['phase'], 'rolled-back')


if __name__ == '__main__':
    unittest.main()
