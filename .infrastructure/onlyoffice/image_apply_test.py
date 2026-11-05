import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from image_apply import ApplyError, ApplyInterrupted, Updater, image_compose
from render_install import render
import subprocess

OLD = 'sha256:' + 'a' * 64
NEW = 'sha256:' + 'b' * 64
PIN = 'ghcr.io/euro-office/documentserver@sha256:' + 'c' * 64
COMPOSE = 'services:\n  onlyoffice:\n    image: old:version\n    env_file:\n      - /etc/onlyoffice/env\n    ports:\n      - "127.0.0.1:8080:80"\n'


class FakeDocker:
    def __init__(self, root):
        self.root = root
        self.image = OLD
        self.desired = NEW
        self.calls = []
        self.bad_new = False
        self.bad_old = False
        self.fail_pull = False
        self.fail_up = False
        self.fail_rollback = False
        self.xml = '<wopi-discovery><net-zone/></wopi-discovery>'
        self.now = 0

    def sleep(self, seconds):
        self.now += seconds

    def __call__(self, args, **kwargs):
        self.calls.append(args)
        if args[:2] == ['docker', 'compose']:
            cmd = args[6:]
            if cmd[0] == 'ps':
                return 'container-id' if self.image else ''
            if cmd[0] == 'config':
                return ''
            if cmd[0] == 'up':
                self_test = (self.root / 'compose.yml').read_text()
                if 'onlyoffice-rollback:previous' in self_test:
                    if self.fail_rollback:
                        raise ApplyError('rollback could not start')
                    self.image = OLD
                else:
                    self.image = NEW
                    if self.fail_up:
                        raise ApplyError('candidate start failed')
                return ''
        if args[:2] == ['docker', 'inspect']:
            return self.image
        if args[:2] == ['docker', 'tag']:
            return ''
        if args[:3] == ['docker', 'image', 'inspect']:
            return self.desired
        if args[:2] == ['docker', 'pull']:
            # Download never happens after modifying the live config.
            assert (self.root / 'compose.yml').read_text() == COMPOSE
            if self.fail_pull:
                raise ApplyError('registry unreachable')
            return ''
        if args[0] == 'curl':
            if (self.image == NEW and self.bad_new) or (self.image == OLD and self.bad_old):
                raise ApplyError('unhealthy')
            return self.xml
        raise AssertionError(args)


class ImageApplyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.config = self.root / 'onlyoffice'
        self.config.mkdir()
        (self.config / 'compose.yml').write_text(COMPOSE)
        (self.config / 'env').write_text('JWT_SECRET=unchanged\n')
        self.state = self.root / 'onlyoffice-release'
        self.state.mkdir()
        self.docker = FakeDocker(self.config)
        self.updater = Updater(self.config, self.state, self.docker,
                               lambda: self.docker.now, self.docker.sleep)
        self.pins = json.dumps({'onlyoffice': PIN})

    def apply(self):
        self.updater.apply(self.pins)

    def ups(self):
        return [c for c in self.docker.calls if c[:2] == ['docker', 'compose'] and c[6] == 'up']

    def test_success_preserves_previous_image_and_settings(self):
        self.apply()
        self.assertEqual(self.docker.image, NEW)
        self.assertEqual(len(self.ups()), 1)
        self.assertIn('--pull', self.ups()[0])
        self.assertIn('never', self.ups()[0])
        self.assertIn('onlyoffice-rollback:previous', (self.state / 'healthy-compose.yml').read_text())
        self.assertEqual((self.state / 'healthy-image').read_text().strip(), OLD)
        self.assertEqual((self.state / 'healthy-env').read_text(), 'JWT_SECRET=unchanged\n')
        self.assertFalse(self.updater.journal.exists())
        self.assertFalse(self.updater.failed.exists())
        self.assertEqual((self.state / 'healthy-env').stat().st_mode & 0o777, 0o600)

    def test_failed_pull_keeps_live_files_and_container(self):
        self.docker.fail_pull = True
        with self.assertRaises(ApplyError): self.apply()
        self.assertEqual((self.config / 'compose.yml').read_text(), COMPOSE)
        self.assertEqual(self.docker.image, OLD)
        self.assertEqual(self.ups(), [])
        self.assertFalse(self.updater.journal.exists())

    def test_health_timeout_rolls_back_and_blocks_pin(self):
        self.docker.bad_new = True
        with self.assertRaisesRegex(ApplyError, 'healthy previous image restored'): self.apply()
        self.assertGreaterEqual(self.docker.now, 300)
        self.assertEqual(self.docker.image, OLD)
        self.assertEqual(len(self.ups()), 2)
        self.assertFalse(self.updater.journal.exists())
        self.assertTrue(self.updater.failed.exists())
        before = len(self.docker.calls)
        with self.assertRaisesRegex(ApplyError, 'previously failed'): self.apply()
        self.assertEqual(len(self.docker.calls), before)
        self.assertIn('onlyoffice-rollback:previous', (self.config / 'compose.yml').read_text())

    def test_compose_start_failure_also_rolls_back(self):
        self.docker.fail_up = True
        with self.assertRaisesRegex(ApplyError, 'healthy previous image restored'): self.apply()
        self.assertEqual(self.docker.image, OLD)
        self.assertEqual(len(self.ups()), 2)

    def test_rollback_failure_blocks_both_reapply_and_recovery_loop(self):
        self.docker.fail_up = self.docker.fail_rollback = True
        with self.assertRaises(ApplyError): self.apply()
        self.assertEqual(json.loads(self.updater.journal.read_text())['status'], 'rollback_failed')
        before = len(self.docker.calls)
        with self.assertRaisesRegex(ApplyError, 'automatic changes are blocked'):
            self.updater.recover_interrupted()
        self.assertEqual(len(self.docker.calls), before)

    def test_rollback_health_failure_is_not_reported_as_success(self):
        self.docker.fail_up = True
        real_run = self.docker
        def run(args, **kwargs):
            result = real_run(args, **kwargs)
            if args[:2] == ['docker', 'compose'] and args[6] == 'up':
                self.docker.bad_old = True
            return result
        self.updater.run = run
        with self.assertRaisesRegex(ApplyError, 'did not recover'): self.apply()
        self.assertEqual(json.loads(self.updater.journal.read_text())['status'], 'rollback_failed')

    def test_interrupted_release_recovers_before_new_pin(self):
        self.updater.remember_healthy(OLD)
        self.updater.failed.write_text('failed\n')
        self.updater.journal.write_text(json.dumps({'previous_image': OLD, 'status': 'applying', 'pin_hash': 'failed'}))
        (self.config / 'compose.yml').write_text(image_compose(COMPOSE, PIN))
        self.docker.image = NEW
        with self.assertRaisesRegex(ApplyError, 'interrupted release'):
            self.updater.recover_interrupted()
        self.assertEqual(self.docker.image, OLD)
        self.assertTrue(self.updater.failed.exists())
        self.assertFalse(self.updater.journal.exists())
        self.assertFalse(any(c[:2] == ['docker', 'pull'] for c in self.docker.calls))

    def test_matching_running_image_does_not_restart_or_overwrite_backup(self):
        self.docker.desired = OLD
        (self.state / 'healthy-env').write_text('earlier baseline')
        self.apply()
        self.assertEqual(self.ups(), [])
        self.assertEqual((self.state / 'healthy-env').read_text(), 'earlier baseline')
        self.assertIn(PIN, (self.config / 'compose.yml').read_text())

    def test_unhealthy_or_stopped_service_is_left_unchanged(self):
        for stopped in [True, False]:
            with self.subTest(stopped=stopped):
                self.docker.image = '' if stopped else OLD
                self.docker.bad_old = True
                with self.assertRaises(ApplyError): self.apply()
                self.assertEqual((self.config / 'compose.yml').read_text(), COMPOSE)
                self.assertEqual(self.ups(), [])

    def test_discovery_must_be_wopi_xml_not_just_http_success(self):
        self.docker.xml = '<html>Not ready</html>'
        self.assertFalse(self.updater.healthy(OLD))
        self.docker.xml = 'true'
        self.assertFalse(self.updater.healthy(OLD))

    def test_legacy_failure_marker_is_honored_before_mutation(self):
        (self.root / 'onlyoffice-image-failed').write_text(hashlib.sha256(self.pins.encode()).hexdigest())
        with self.assertRaisesRegex(ApplyError, 'previously failed'): self.apply()
        self.assertEqual(self.docker.calls, [])

    def test_json_key_order_does_not_bypass_failed_pin(self):
        self.updater.failed.write_text(hashlib.sha256(PIN.encode()).hexdigest())
        self.pins = json.dumps({'other': 'metadata', 'onlyoffice': PIN}, indent=2)
        with self.assertRaisesRegex(ApplyError, 'previously failed'): self.apply()
        self.assertEqual(self.docker.calls, [])

    def test_wrong_service_image_and_invalid_reference_are_rejected(self):
        for compose, pin in [(COMPOSE.replace('onlyoffice:', 'other:'), PIN),
                             (COMPOSE, 'x\n    command: evil')]:
            with self.subTest(compose=compose, pin=pin):
                with self.assertRaises(ApplyError): image_compose(compose, pin)
        with self.assertRaises(ApplyError):
            image_compose(COMPOSE.replace('    env_file:', '    image: duplicate\n    env_file:'), PIN)

    def test_shutdown_during_rollback_remains_recoverable(self):
        self.updater.remember_healthy(OLD)
        transaction = {'previous_image': OLD, 'status': 'applying', 'pin_hash': 'failed'}
        self.updater.journal.write_text(json.dumps(transaction))
        with patch.object(self.updater, 'dc', side_effect=ApplyInterrupted('shutdown')):
            with self.assertRaises(ApplyInterrupted): self.updater.rollback(transaction)
        self.assertEqual(json.loads(self.updater.journal.read_text())['status'], 'rolling_back')
        with self.assertRaisesRegex(ApplyError, 'interrupted release'):
            self.updater.recover_interrupted()
        self.assertFalse(self.updater.journal.exists())

    def test_shutdown_during_health_probe_is_not_swallowed(self):
        with patch.object(self.updater, 'running_image', side_effect=ApplyInterrupted('shutdown')):
            with self.assertRaises(ApplyInterrupted): self.updater.healthy(OLD)

    def test_rendered_installer_is_complete_valid_shell(self):
        script = render()
        self.assertNotIn('__ONLYOFFICE_', script)
        self.assertNotIn('__AWS_REGION__', script)
        self.assertNotIn('__IMAGE_SECRET_ID__', script)
        self.assertNotIn('__RUNTIME_SECRET_ID__', script)
        self.assertIn('TimeoutStartSec=40min', script)
        self.assertNotIn('systemctl stop onlyoffice-apply.service', script)
        result = subprocess.run(['bash', '-n'], input=script, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_runtime_apply_uses_shared_lock_and_blocks_pending_recovery(self):
        runtime = Path(__file__).with_name('runtime-apply.sh').read_text()
        self.assertLess(runtime.index('flock -n 9'), runtime.index('runtime_json='))
        self.assertIn('/run/lock/onlyoffice-apply.lock', runtime)
        self.assertIn('/var/lib/onlyoffice-release/transaction.json', runtime)


if __name__ == '__main__':
    unittest.main()
