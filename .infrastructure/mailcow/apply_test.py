"""Offline regression tests of the actual embedded apply-script fragments.

Run: python3 -m unittest discover -s mailcow -p '*_test.py' -v
No Docker, AWS, credentials, network, or live host is used.
"""
import ast
import contextlib
import io
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

SOURCE = Path(__file__).with_name("user-data.sh").read_text()
APPLY = SOURCE.split("cat >/usr/local/sbin/mailcow-apply <<'EOF'\n", 1)[1].split("\nEOF\n", 1)[0]
PYTHON = re.findall(r"python3 - <<'PY'\n(.*?)\nPY", APPLY, re.S)[-1]
TREE = ast.parse(PYTHON)
FUNCTIONS = [node for node in TREE.body if isinstance(node, ast.FunctionDef)
             and node.name in {"compose", "wait_for_postfix"}]
SES = next(node for node in TREE.body if isinstance(node, ast.If)
           and 'mailcow-ses-changed' in ast.unparse(node.test))
CODE = compile(ast.Module(body=FUNCTIONS + [SES], type_ignores=[]), "embedded-SES", "exec")
START = APPLY[APPLY.index('cd "$root"'):APPLY.index("python3 - <<'PY'", APPLY.index('cd "$root"'))]
NEXTHOP = "[smtp.example.test]:587"


class ApplyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path("/var/lib/mailcow-ses-changed").write_text("1\n")
        self.path("/var/lib/mailcow-ses-new.sha").write_text("new-digest\n")
        self.stamp = self.path("/var/lib/mailcow-ses.sha")
        self.stamp.write_text("old-digest\n")
        self.calls = []
        self.probes = []
        self.failure = None
        self.sleep = Mock()
        self.stderr = io.StringIO()

    def path(self, name):
        return self.root / Path(name).name

    def run_compose(self, command, **kwargs):
        self.calls.append((command, kwargs))
        self.assertEqual(command[:2], ["docker", "compose"])
        self.assertNotIn("run", command)
        self.assertEqual(kwargs["cwd"], str(self.root))
        self.assertTrue(kwargs["capture_output"])
        args = command[2:]
        if args == ["exec", "-T", "postfix-mailcow", "true"]:
            self.assertEqual(kwargs["timeout"], 10)
            result = self.probes.pop(0) if self.probes else 0
            if result == "timeout":
                raise subprocess.TimeoutExpired(command, 10)
            return SimpleNamespace(returncode=result, stdout="", stderr="")
        if args[:4] == ["exec", "-T", "postfix-mailcow", "bash"]:
            self.assertEqual(args[4], "-c")
            self.assertIn("postmap /opt/postfix/conf/sasl_passwd && chown root:postfix", args[5])
            self.assertIn("&& chmod 640", args[5])
            return SimpleNamespace(returncode=int(self.failure == "postmap"), stdout="", stderr="map failed")
        if args == ["restart", "postfix-mailcow"]:
            return SimpleNamespace(returncode=int(self.failure == "restart"), stdout="", stderr="restart failed")
        if args[:4] == ["exec", "-T", "postfix-mailcow", "postconf"]:
            return SimpleNamespace(returncode=int(self.failure == "postconf"),
                                   stdout="wrong\n" if self.failure == "relay" else NEXTHOP + "\n", stderr="")
        self.fail(f"Unexpected compose command: {args}")

    def apply(self):
        namespace = {"subprocess": SimpleNamespace(run=self.run_compose, TimeoutExpired=subprocess.TimeoutExpired),
                     "root": str(self.root), "time": SimpleNamespace(sleep=self.sleep),
                     "sys": sys, "Path": self.path, "nexthop": NEXTHOP}
        with contextlib.redirect_stderr(self.stderr):
            exec(CODE, namespace)

    def failed_apply(self):
        with self.assertRaises(SystemExit) as error:
            self.apply()
        self.assertEqual(error.exception.code, 1)
        self.assertEqual(self.stamp.read_text(), "old-digest\n")

    def test_existing_container_uses_exec_and_stamps_after_verification(self):
        self.apply()
        self.assertEqual(self.stamp.read_text(), "new-digest\n")
        self.assertEqual([call[0][2] for call in self.calls], ["exec", "exec", "restart", "exec", "exec"])

    def test_unchanged_ses_does_nothing(self):
        self.path("/var/lib/mailcow-ses-changed").write_text("0\n")
        self.apply()
        self.assertEqual(self.calls, [])
        self.assertEqual(self.stamp.read_text(), "old-digest\n")

    def test_starting_container_retries_before_mapping(self):
        self.probes = [1, "timeout", 0]
        self.apply()
        self.assertEqual(self.sleep.call_count, 2)
        self.assertEqual(self.stamp.read_text(), "new-digest\n")

    def test_not_ready_is_bounded_and_never_maps_or_stamps(self):
        self.probes = [1] * 12
        self.failed_apply()
        self.assertEqual(len(self.calls), 12)
        self.assertEqual(self.sleep.call_count, 11)
        self.assertIn("did not become ready", self.stderr.getvalue())

    def test_hung_probes_are_bounded(self):
        self.probes = ["timeout"] * 12
        self.failed_apply()
        self.assertEqual(len(self.calls), 12)
        self.assertEqual(self.sleep.call_count, 11)

    def test_postmap_failure_does_not_restart_or_stamp(self):
        self.failure = "postmap"
        self.failed_apply()
        self.assertEqual(len(self.calls), 2)

    def test_restart_failure_does_not_stamp(self):
        self.failure = "restart"
        self.failed_apply()
        self.assertEqual(len(self.calls), 3)

    def test_not_ready_after_restart_does_not_stamp(self):
        self.probes = [0] + [1] * 12
        self.failed_apply()
        self.assertEqual(len(self.calls), 15)

    def test_delayed_restart_retries(self):
        self.probes = [0, 1, 0]
        self.apply()
        self.assertEqual(self.sleep.call_count, 1)
        self.assertEqual(self.stamp.read_text(), "new-digest\n")

    def test_relay_mismatch_does_not_stamp(self):
        self.failure = "relay"
        self.failed_apply()

    def test_failed_postconf_with_matching_stdout_does_not_stamp(self):
        self.failure = "postconf"
        self.failed_apply()

    def test_failure_without_previous_stamp_does_not_create_one(self):
        self.stamp.unlink()
        self.failure = "postmap"
        with self.assertRaises(SystemExit):
            self.apply()
        self.assertFalse(self.stamp.exists())

    def startup(self, running, up_status=0):
        docker = self.root / "docker"
        docker.write_text('''#!/bin/bash
printf '%s\\n' "$*" >> "$TEST_LOG"
if [ "$2" = ps ]; then
  [ "$TEST_RUNNING" = yes ] && echo postfix-mailcow
  exit 0
fi
exit "$TEST_UP_STATUS"
''')
        docker.chmod(0o755)
        log = self.root / "calls"
        result = subprocess.run(["bash", "-c", 'set -euo pipefail\nroot="$TEST_ROOT"\n' + START + '\necho continued'],
                                env={**os.environ, "PATH": f"{self.root}:/usr/bin:/bin", "TEST_ROOT": str(self.root),
                                     "TEST_LOG": str(log), "TEST_RUNNING": "yes" if running else "no",
                                     "TEST_UP_STATUS": str(up_status)}, capture_output=True, text=True)
        return result, log.read_text().splitlines()

    def test_existing_startup_does_not_run_up(self):
        result, calls = self.startup(True)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(len(calls), 1)

    def test_first_start_runs_up_before_python(self):
        result, calls = self.startup(False)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(calls[-1], "compose up -d")
        self.assertIn("continued", result.stdout)
        # Configuration creation remains a separate successful timer tick.
        self.assertIn('    exit 0\n    ;;\n  *) exit 1 ;;\nesac\nset -e', APPLY)

    def test_failed_first_start_stops_before_python(self):
        result, calls = self.startup(False, 1)
        self.assertEqual(result.returncode, 1)
        self.assertEqual(calls[-1], "compose up -d")
        self.assertNotIn("continued", result.stdout)

    def test_all_embedded_python_and_shell_compile(self):
        for snippet in re.findall(r"python3 - <<'PY'\n(.*?)\nPY", APPLY, re.S):
            compile(snippet, "embedded", "exec")
        result = subprocess.run(["bash", "-n"], input=SOURCE, text=True, capture_output=True)
        self.assertEqual(result.returncode, 0, result.stderr)


if __name__ == "__main__":
    unittest.main()
