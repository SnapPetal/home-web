#!/usr/bin/env python3
"""Tests for the Home Assistant reverse-proxy config reconciler."""

from __future__ import annotations

import contextlib
import io
import json
import pathlib
import subprocess
import sys
import tempfile
import textwrap
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import http_proxy  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]


class YamlTest(unittest.TestCase):
    def test_repository_seed_keeps_default_config_and_proxies(self) -> None:
        text = (ROOT / "homeassistant" / "configuration.yaml").read_text(
            encoding="utf-8"
        )
        self.assertIn("default_config:", text)
        self.assertIn("use_x_forwarded_for: true", text)
        self.assertIn("172.17.0.0/16", text)
        self.assertIn('"::1"', text)
        self.assertIn("::ffff:127.0.0.1", text)
        self.assertTrue(http_proxy.http_block_ok(text))
        self.assertEqual(http_proxy.ensure_yaml(text), text)

    def test_empty_file_gets_default_config_and_http(self) -> None:
        text = http_proxy.ensure_yaml("")
        self.assertIn("default_config:", text)
        self.assertIn("172.17.0.0/16", text)
        self.assertEqual(http_proxy.ensure_yaml(text), text)

    def test_other_top_level_keys_stay(self) -> None:
        original = textwrap.dedent(
            """\
            homeassistant:
              name: Home

            default_config:

            http:
              server_host:
                - 0.0.0.0

            sensor:
              - platform: time
            """
        )
        updated = http_proxy.ensure_yaml(original)
        self.assertIn("sensor:", updated)
        self.assertIn("platform: time", updated)
        self.assertIn("default_config:", updated)
        self.assertIn("172.17.0.0/16", updated)
        self.assertNotIn("0.0.0.0", updated)
        self.assertEqual(http_proxy.ensure_yaml(updated), updated)


class StorageTest(unittest.TestCase):
    def test_reverted_stable_gains_proxies_without_a_new_trial(self) -> None:
        original = {
            "version": 2,
            "minor_version": 2,
            "key": "http",
            "data": {
                "stable": {
                    "server_port": 8123,
                    "cors_allowed_origins": ["https://cast.home-assistant.io"],
                    "login_attempts_threshold": -1,
                    "ip_ban_enabled": True,
                    "ssl_profile": "modern",
                    "use_x_frame_options": True,
                    "created_at": "2026-10-25T10:20:00+00:00",
                    "error": None,
                    "error_message": None,
                },
                "pending": {
                    "use_x_forwarded_for": True,
                    "trusted_proxies": ["127.0.0.1/32", "::1/128"],
                    "server_port": 8123,
                    "error": "not_promoted",
                    "error_message": None,
                    "created_at": "2026-10-25T10:20:00+00:00",
                },
                "yaml_migration_done": True,
            },
        }
        updated = http_proxy.ensure_storage(original)
        stable = updated["data"]["stable"]
        self.assertTrue(stable["use_x_forwarded_for"])
        self.assertEqual(stable["server_host"], ["127.0.0.1", "::1"])
        self.assertIn("127.0.0.1/32", stable["trusted_proxies"])
        self.assertIn("::1/128", stable["trusted_proxies"])
        # ipaddress compresses ::ffff:127.0.0.1 to this canonical form.
        self.assertIn("::ffff:7f00:1/128", stable["trusted_proxies"])
        self.assertIn("172.17.0.0/16", stable["trusted_proxies"])
        self.assertEqual(updated["data"]["pending"]["error"], "not_promoted")
        self.assertTrue(updated["data"]["yaml_migration_done"])
        self.assertEqual(original["data"]["stable"].get("use_x_forwarded_for"), None)
        self.assertEqual(http_proxy.ensure_storage(updated), updated)

    def test_unconfirmed_pending_is_updated_too(self) -> None:
        updated = http_proxy.ensure_storage(
            {
                "version": 2,
                "minor_version": 2,
                "key": "http",
                "data": {
                    "stable": {"server_port": 8123},
                    "pending": {"server_port": 8123, "error": None},
                    "yaml_migration_done": False,
                },
            }
        )
        self.assertIn("172.17.0.0/16", updated["data"]["pending"]["trusted_proxies"])
        self.assertTrue(updated["data"]["yaml_migration_done"])


class EnsureTest(unittest.TestCase):
    def test_second_run_is_unchanged(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            first = http_proxy.ensure(tmp)
            second = http_proxy.ensure(tmp)
        self.assertEqual(first, "changed")
        self.assertEqual(second, "unchanged")

    def test_running_config_is_rewritten_once(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "configuration.yaml").write_text(
                "default_config:\n\nhttp:\n  use_x_forwarded_for: false\n",
                encoding="utf-8",
            )
            storage = root / ".storage"
            storage.mkdir()
            (storage / "http").write_text(
                json.dumps(
                    {
                        "version": 2,
                        "minor_version": 2,
                        "key": "http",
                        "data": {
                            "stable": {"server_port": 8123},
                            "pending": None,
                            "yaml_migration_done": True,
                        },
                    }
                ),
                encoding="utf-8",
            )
            self.assertEqual(http_proxy.ensure(tmp), "changed")
            saved = json.loads((storage / "http").read_text(encoding="utf-8"))
            self.assertIn(
                "172.17.0.0/16",
                saved["data"]["stable"]["trusted_proxies"],
            )
            yaml_text = (root / "configuration.yaml").read_text(encoding="utf-8")
            self.assertIn("default_config:", yaml_text)
            self.assertIn("use_x_forwarded_for: true", yaml_text)
            self.assertEqual(http_proxy.ensure(tmp), "unchanged")


class MainTest(unittest.TestCase):
    def test_main_takes_the_config_dir_from_sliced_argv(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = http_proxy.main([tmp])
            self.assertEqual(code, 0)
            self.assertEqual(output.getvalue(), "changed\n")
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = http_proxy.main([tmp])
            self.assertEqual(code, 0)
            self.assertEqual(output.getvalue(), "unchanged\n")

    def test_main_rejects_the_program_name_plus_path(self) -> None:
        for argv in (
            [],
            ["homeassistant-http-proxy.py", "/ha/config"],
        ):
            with self.assertRaises(SystemExit) as caught:
                http_proxy.main(argv)
            self.assertIn(
                "usage: homeassistant-http-proxy.py /ha/config",
                str(caught.exception),
            )

    def test_script_invocation_passes_sliced_argv(self) -> None:
        script = ROOT / "homeassistant" / "http_proxy.py"
        with tempfile.TemporaryDirectory() as tmp:
            done = subprocess.run(
                [sys.executable, str(script), tmp],
                check=False,
                capture_output=True,
                text=True,
            )
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout, "changed\n")
        self.assertNotIn("usage:", done.stderr)

    def test_embedded_copies_match_the_sliced_argv_source(self) -> None:
        source = (ROOT / "homeassistant" / "http_proxy.py").read_text(
            encoding="utf-8"
        )
        paste = (ROOT / "homeassistant" / "ensure-http-proxy.sh").read_text(
            encoding="utf-8"
        )
        user_data = (ROOT / "homeassistant" / "user-data.sh").read_text(
            encoding="utf-8"
        )
        self.assertIn("if len(argv) != 1:", source)
        self.assertIn("ensure(argv[0])", source)
        self.assertIn("main(sys.argv[1:])", source)
        self.assertNotIn("len(argv) != 2", source)
        self.assertNotIn("len(argv) != 2", paste)
        self.assertIn(source.rstrip(), paste)
        self.assertIn("__HTTP_PROXY_PY__", user_data)


if __name__ == "__main__":
    unittest.main()
