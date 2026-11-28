import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import dane_key_switch as switch
from dane_directory_exchange import exchange
from dane_verify import VerificationError

OLD = 'a' * 64
NEW = 'b' * 64


class SwitchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=Path.cwd())
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name).resolve()
        self.root = self.base / 'mailcow'
        self.work = self.base / 'work'
        self.work.mkdir(mode=0o700)
        self.ssl = self.root / 'data/assets/ssl'
        self.ssl.mkdir(parents=True)
        self.backup = self.ssl.parent / 'ssl.dane-switch'
        self.candidate = self.work / 'next-certificate'
        self.candidate.mkdir()
        for path, key in ((self.ssl, OLD), (self.candidate, NEW)):
            (path / 'key.pem').write_text(key)
            (path / 'cert.pem').write_text(key)
            (path / 'chain.pem').write_text('chain')
            (path / 'key.pem').chmod(0o600)
        (self.ssl / switch.HOSTNAME).mkdir()
        for name in ('key.pem', 'cert.pem'):
            (self.ssl / switch.HOSTNAME / name).write_text(OLD)
        (self.ssl / switch.HOSTNAME / 'key.pem').chmod(0o600)
        self.now = 1.0
        self.boot = 'boot-a'
        self.overlap = 300
        self.calls = []
        patches = {
            'elapsed': lambda: self.now,
            'boot_id': lambda: self.boot,
            'validated_overlap': lambda old, new: self.overlap,
            'validate_tree': lambda ssl, require_valid=True: (ssl / 'key.pem').read_text(),
            'validate_staged': lambda candidate: (candidate / 'key.pem').read_text(),
            'check_writers': lambda *args: None,
            'check_initial_units': lambda: None,
            'check_current_key': lambda *args: None,
            'quiesce': lambda: self.calls.append('quiesce'),
            'restore_units': lambda: self.calls.append('restore'),
            'recreate': lambda *args: self.calls.append('recreate'),
            'alert': lambda message: self.calls.append('alert'),
            'command': lambda *args, **kwargs: subprocess.CompletedProcess(args, 0, '', ''),
        }
        for name, value in patches.items():
            p = patch.object(switch, name, side_effect=value)
            p.start()
            self.addCleanup(p.stop)

    def run_action(self, action, cache=None, max_ttl=None):
        return switch.operate(action, self.root, self.work, cache, max_ttl)

    def observe(self):
        self.run_action('observe', 3600, 1800)
        self.now += 3600

    def state(self):
        return json.loads((self.work / switch.STATE).read_text())

    def test_switch_preserves_old_and_recreates(self):
        self.observe()
        self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'done')
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)
        self.assertEqual((self.backup / 'key.pem').read_text(), OLD)
        self.assertEqual((self.ssl / switch.HOSTNAME / 'key.pem').read_text(), NEW)
        self.assertEqual((self.ssl / 'cert.pem').read_text(), (self.ssl / switch.HOSTNAME / 'cert.pem').read_text())
        self.assertEqual(self.calls, ['alert', 'quiesce', 'recreate', 'restore', 'alert'])
        with self.assertRaises(VerificationError):
            self.run_action('activate')

    def test_requires_full_overlap_boot_and_bound(self):
        self.run_action('observe', 3600, 1800)
        with self.assertRaises(VerificationError):
            self.run_action('activate')
        self.now += 3600
        self.boot = 'boot-b'
        with self.assertRaises(VerificationError):
            self.run_action('activate')
        self.run_action('observe', 3600, 1800)
        self.now += 3600
        self.overlap = 1801
        with self.assertRaises(VerificationError):
            self.run_action('activate')
        self.assertEqual((self.ssl / 'key.pem').read_text(), OLD)

    def test_ttl_bound_and_observed_resume_fail_closed(self):
        for wait, ttl in ((3599, 1800), (3600, 1801), (3600, 0), (3600, None)):
            with self.subTest(wait=wait, ttl=ttl), self.assertRaises(VerificationError):
                self.run_action('observe', wait, ttl)
        self.overlap = 1801
        with self.assertRaises(VerificationError):
            self.run_action('observe', 3600, 1800)
        self.overlap = 300
        self.run_action('observe', 3600, 1800)
        self.now += 3600
        with self.assertRaisesRegex(VerificationError, 'use activate'):
            self.run_action('resume')
        self.assertEqual(self.state()['phase'], 'observed')
        self.assertEqual((self.ssl / 'key.pem').read_text(), OLD)
        self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'done')

    def test_interruption_after_exchange_never_toggles_on_resume(self):
        self.observe()
        def interrupted(first, second):
            exchange(first, second)
            raise OSError('crash after exchange')
        with patch.object(switch, 'exchange', side_effect=interrupted):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'switching')
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)
        self.run_action('resume')
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)
        self.assertEqual((self.backup / 'key.pem').read_text(), OLD)

    def test_expired_source_does_not_block_recovery_to_valid_target(self):
        self.observe()
        with patch.object(switch, 'exchange', side_effect=OSError('before exchange')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        def validity(path, require_valid=True):
            digest = (path / 'key.pem').read_text()
            if digest == OLD and require_valid:
                raise VerificationError('source expired')
            return digest
        with patch.object(switch, 'validate_tree', side_effect=validity):
            self.run_action('resume')
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)
        self.assertEqual(self.state()['phase'], 'done')

    def test_rollback_resume_retains_recorded_direction(self):
        self.observe()
        with patch.object(switch, 'recreate', side_effect=OSError('crash')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)
        with patch.object(switch, 'recreate', side_effect=OSError('crash')):
            with self.assertRaises(OSError):
                self.run_action('rollback')
        self.assertEqual(self.state()['target'], 'old')
        self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'rolled-back')
        self.assertEqual((self.ssl / 'key.pem').read_text(), OLD)
        self.assertEqual((self.backup / 'key.pem').read_text(), NEW)

    def test_completed_switch_can_be_rolled_back(self):
        self.observe()
        self.run_action('activate')
        self.run_action('rollback')
        self.assertEqual(self.state()['phase'], 'rolled-back')
        self.assertEqual((self.ssl / 'key.pem').read_text(), OLD)
        self.assertEqual((self.backup / 'key.pem').read_text(), NEW)

    def test_rollback_before_prepared_can_resume_after_crash(self):
        self.observe()
        with patch.object(switch, 'prepare', side_effect=OSError('failure')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        with patch.object(switch, 'recreate', side_effect=OSError('failure')):
            with self.assertRaises(OSError):
                self.run_action('rollback')
        self.assertEqual(self.state()['phase'], 'unprepared-rollback')
        self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'rolled-back')

    def test_failed_dns_and_alert_never_switch(self):
        self.observe()
        with patch.object(switch, 'validated_overlap', side_effect=VerificationError('missing TLSA')):
            with self.assertRaises(VerificationError):
                self.run_action('activate')
        with patch.object(switch, 'alert', side_effect=OSError('SNS down')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'observed')
        self.assertEqual((self.ssl / 'key.pem').read_text(), OLD)
        self.assertFalse(self.backup.exists())

    def test_incomplete_preparation_is_rebuilt_only_if_marked(self):
        self.observe()
        def fail_copy(*args, **kwargs):
            raise OSError('power failure')
        with patch.object(switch.shutil, 'copytree', side_effect=fail_copy):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'quiescing')
        self.run_action('activate')
        self.assertEqual((self.backup / 'key.pem').read_text(), OLD)

    def test_unmarked_preparation_is_not_deleted(self):
        self.observe()
        with patch.object(switch, 'prepare', side_effect=OSError('interrupted')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.backup.mkdir()
        (self.backup / 'important').write_text('preserve')
        with self.assertRaises(VerificationError):
            self.run_action('activate')
        self.assertTrue((self.backup / 'important').exists())

    def test_restore_failure_requires_recovery(self):
        self.observe()
        with patch.object(switch, 'restore_units', side_effect=OSError('systemd error')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'restoring')
        self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'done')
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)

    def test_invalid_state_rejected(self):
        state = self.work / switch.STATE
        state.write_text('[]')
        state.chmod(0o600)
        with self.assertRaisesRegex(VerificationError, 'invalid switch state'):
            self.run_action('resume')

    def test_dns_loss_after_exchange_blocks_recreate_until_recovery(self):
        self.observe()
        with patch.object(switch, 'recreate', side_effect=OSError('interrupted')):
            with self.assertRaises(OSError):
                self.run_action('activate')
        self.calls.clear()
        with patch.object(switch, 'validated_overlap', side_effect=VerificationError('missing TLSA')):
            with self.assertRaises(VerificationError):
                self.run_action('activate')
        self.assertNotIn('recreate', self.calls)
        self.assertEqual((self.ssl / 'key.pem').read_text(), NEW)
        self.run_action('activate')
        self.assertEqual(self.state()['phase'], 'done')

    def test_existing_lock_blocks_switch(self):
        import fcntl
        lock = os.open(self.work / '.renew.lock', os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.run_action('observe', 3600, 1800)
        finally:
            os.close(lock)


class DnsTests(unittest.TestCase):
    def answer(self, digests, ttl=300):
        return '; fully validated\n' + ''.join(
            f'_25._tcp.{switch.HOSTNAME}. {ttl} IN TLSA 3 1 1 {digest}\n' for digest in digests)

    def test_both_resolvers_must_validate_both_keys(self):
        valid = self.answer([OLD, NEW])
        with patch.object(switch, 'command', return_value=subprocess.CompletedProcess([], 0, valid, '')):
            self.assertEqual(switch.validated_overlap(OLD, NEW), 300)
        for invalid in ('; negative response, fully validated\n', self.answer([OLD]),
                        self.answer([OLD, NEW]).replace('; fully validated', '; insecure'),
                        self.answer([OLD, 'c' * 64])):
            results = [subprocess.CompletedProcess([], 0, valid, ''),
                       subprocess.CompletedProcess([], 0, invalid, '')]
            with self.subTest(invalid=invalid), patch.object(switch, 'command', side_effect=results):
                with self.assertRaises(VerificationError):
                    switch.validated_overlap(OLD, NEW)

    def test_split_digest_and_ttl(self):
        response = self.answer([OLD]).strip() + '\n_25._tcp.' + switch.HOSTNAME + '. 7200 IN TLSA 3 1 1 ' + NEW[:32] + ' ' + NEW[32:] + '\n'
        with patch.object(switch, 'command', return_value=subprocess.CompletedProcess([], 0, response, '')):
            self.assertEqual(switch.validated_overlap(OLD, NEW), 7200)

    def test_signed_answer_ignores_rrsig_at_same_owner(self):
        response = self.answer([OLD, NEW]) + (
            f'_25._tcp.{switch.HOSTNAME}. 300 IN RRSIG TLSA 13 5 300 signature\n'
        )
        with patch.object(switch, 'command', return_value=subprocess.CompletedProcess([], 0, response, '')):
            self.assertEqual(switch.validated_overlap(OLD, NEW), 300)


class ServiceControlTests(unittest.TestCase):
    def test_disable_condition_and_restore_are_idempotent(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            base = Path(temp)
            systemd = base / 'systemd'
            systemd.mkdir()
            block = base / 'key-switch-block'
            calls = []

            def command(args, **kwargs):
                calls.append(args)
                return subprocess.CompletedProcess(args, 0, 'inactive\n', '')

            with patch.object(switch, 'SYSTEMD', systemd), \
                 patch.object(switch, 'BLOCK', block), \
                 patch.object(switch, 'command', side_effect=command):
                switch.quiesce()
                switch.quiesce()
                self.assertTrue(block.exists())
                self.assertEqual((systemd / 'docker.service.d' / switch.DROPIN).read_text(),
                                 switch.DOCKER_CONDITION)
                for unit in switch.UNITS:
                    dropin = systemd / (unit + '.service.d') / switch.DROPIN
                    self.assertEqual(dropin.read_text(), switch.CONDITION)
                    self.assertIn(['systemctl', 'disable', '--now', unit + '.timer'], calls)
                self.assertLess(calls.index(['systemctl', 'start', 'docker.service']),
                                next(i for i, call in enumerate(calls) if call[:2] == ['systemctl', 'show']))
                self.assertIn(['systemctl', 'reset-failed', 'docker.service'], calls)
                switch.restore_units()
                switch.restore_units()
                self.assertFalse(block.exists())
                self.assertFalse((systemd / 'docker.service.d' / switch.DROPIN).exists())
                for unit in switch.UNITS:
                    self.assertFalse((systemd / (unit + '.service.d') / switch.DROPIN).exists())
                    self.assertIn(['systemctl', 'enable', '--now', unit + '.timer'], calls)

    def test_dropin_interrupted_before_rename_is_recoverable(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            directory = Path(temp) / 'service.d'
            with patch.object(switch.os, 'replace', side_effect=OSError('crash')):
                with self.assertRaises(OSError):
                    switch.install_dropin(directory, switch.CONDITION)
            self.assertFalse((directory / switch.DROPIN).exists())
            switch.install_dropin(directory, switch.CONDITION)
            self.assertEqual((directory / switch.DROPIN).read_text(), switch.CONDITION)

    def test_systemd_failure_keeps_guards_and_retry_works(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            base = Path(temp)
            systemd = base / 'systemd'
            systemd.mkdir()
            block = base / 'block'
            calls = []
            def failing(args, **kwargs):
                calls.append(args)
                if args == ['systemctl', 'start', 'docker.service']:
                    raise subprocess.CalledProcessError(1, args)
                return subprocess.CompletedProcess(args, 0, 'inactive\n', '')
            with patch.object(switch, 'SYSTEMD', systemd), patch.object(switch, 'BLOCK', block):
                with patch.object(switch, 'command', side_effect=failing):
                    with self.assertRaises(subprocess.CalledProcessError):
                        switch.quiesce()
                self.assertTrue(block.exists())
                self.assertTrue((systemd / 'docker.service.d' / switch.DROPIN).exists())
                with patch.object(switch, 'command', return_value=subprocess.CompletedProcess([], 0, 'inactive\n', '')):
                    switch.quiesce()
                    switch.restore_units()
                self.assertFalse(block.exists())

    def test_alert_credentials_match_installed_script(self):
        script = (Path(switch.__file__).parent / 'mailcow-dane-renew-alert.sh').read_text()
        paths = re.findall(r'^(?:key_id_file|secret_file)=(\S+)$', script, re.MULTILINE)
        opened = []
        def fake_lstat(path):
            opened.append(str(path))
            return os.stat_result((0o100600, 0, 0, 1, 0, 0, 1, 0, 0, 0))
        with patch.object(Path, 'lstat', fake_lstat), patch.object(Path, 'read_text', return_value='value'), \
             patch.object(switch, 'command') as run:
            switch.alert('test')
        self.assertEqual(opened, paths)
        self.assertEqual(run.call_args.args[0][0], '/usr/local/bin/aws')
        self.assertIn(switch.TOPIC, run.call_args.args[0])

    def test_recreation_forces_all_bind_mounts(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            ssl = Path(temp)
            (ssl / switch.HOSTNAME).mkdir()
            for directory in (ssl, ssl / switch.HOSTNAME):
                for name in ('key.pem', 'cert.pem'):
                    (directory / name).write_text(name)
            calls = []

            def command(args, **kwargs):
                calls.append(args)
                if 'sha256sum' in args:
                    import hashlib
                    name = args[-1].removeprefix('/etc/ssl/mail/')
                    return subprocess.CompletedProcess(args, 0, hashlib.sha256((ssl / name).read_bytes()).hexdigest(), '')
                return subprocess.CompletedProcess(args, 0, '', '')

            with patch.object(switch, 'command', side_effect=command), \
                 patch.object(switch, 'verify_served_certificate') as verify:
                switch.recreate(Path(temp), ssl)
                self.assertEqual(calls[0], ['docker', 'compose', 'up', '-d', '--no-deps',
                                            '--force-recreate', *switch.SERVICES])
                self.assertEqual(len(calls), 13)
                verify.assert_called_once()

    def test_recreation_rejects_stale_mount(self):
        with tempfile.TemporaryDirectory(dir=Path.cwd()) as temp:
            ssl = Path(temp)
            (ssl / 'cert.pem').write_text('certificate')
            def command(args, **kwargs):
                return subprocess.CompletedProcess(args, 0, 'not-the-current-hash', '')
            with patch.object(switch, 'command', side_effect=command), \
                 patch.object(switch.time, 'monotonic', side_effect=[0, 181]), \
                 patch.object(switch, 'verify_served_certificate') as verify:
                with self.assertRaisesRegex(VerificationError, 'stale SSL mount'):
                    switch.recreate(ssl, ssl)
                verify.assert_not_called()

    def test_boot_guard_refuses_missing_dns_and_unknown_key(self):
        state = {'phase': 'switching', 'old': OLD, 'new': NEW, 'wait': 3600, 'max_ttl': 1800}
        with patch.object(switch, 'tlsa_required', return_value=True), \
             patch.object(switch, 'load', return_value=state), \
             patch.object(switch, 'validate_tree', return_value=NEW), \
             patch.object(switch, 'validated_overlap', side_effect=VerificationError('missing TLSA')):
            with self.assertRaises(VerificationError):
                switch.boot_check()
        with patch.object(switch, 'tlsa_required', return_value=True), \
             patch.object(switch, 'load', return_value=state), \
             patch.object(switch, 'validate_tree', return_value='c' * 64):
            with self.assertRaises(VerificationError):
                switch.boot_check()
        with patch.object(switch, 'tlsa_required', return_value=True), \
             patch.object(switch, 'load', return_value=state), \
             patch.object(switch, 'validate_tree', return_value=OLD), \
             patch.object(switch, 'validated_overlap', return_value=300):
            switch.boot_check()


if __name__ == '__main__':
    unittest.main()
