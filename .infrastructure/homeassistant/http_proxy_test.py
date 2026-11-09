#!/usr/bin/env python3
"""Tests for the Home Assistant reverse-proxy config reconciler."""

from __future__ import annotations

import contextlib
import io
import ipaddress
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


def _http_key_lines(text: str) -> list[str]:
    return [
        line
        for line in text.splitlines()
        if line.strip() == "http:" or line.strip().startswith("http:#")
    ]


class YamlTest(unittest.TestCase):
    def test_repository_seed_has_no_http_block(self) -> None:
        text = (ROOT / "homeassistant" / "configuration.yaml").read_text(
            encoding="utf-8"
        )
        self.assertIn("default_config:", text)
        self.assertEqual(_http_key_lines(text), [])
        self.assertNotIn("use_x_forwarded_for", text)
        self.assertNotIn("trusted_proxies", text)
        for name in ("honeywell", "ring", "schlage"):
            self.assertIn(name, text.lower())
        self.assertTrue(http_proxy.http_block_ok(text))
        self.assertEqual(http_proxy.ensure_yaml(text), text)

    def test_empty_file_gets_default_config_without_http(self) -> None:
        text = http_proxy.ensure_yaml("")
        self.assertIn("default_config:", text)
        self.assertIn("homeassistant:", text)
        self.assertEqual(_http_key_lines(text), [])
        self.assertNotIn("172.17.0.0/16", text)
        self.assertNotIn("use_x_forwarded_for", text)
        self.assertTrue(http_proxy.http_block_ok(text))
        self.assertEqual(http_proxy.ensure_yaml(text), text)

    def test_yaml_without_proxy_keys_is_left_alone(self) -> None:
        text = "default_config:\n\nautomation: !include automations.yaml\n"
        self.assertTrue(http_proxy.http_block_ok(text))
        self.assertEqual(http_proxy.ensure_yaml(text), text)

    def test_top_level_http_block_is_removed(self) -> None:
        original = textwrap.dedent(
            """\
            homeassistant:
              name: Home

            default_config:

            http:
              server_host:
                - 0.0.0.0
              use_x_forwarded_for: true
              trusted_proxies:
                - 172.17.0.0/16

            sensor:
              - platform: time
            """
        )
        updated = http_proxy.ensure_yaml(original)
        self.assertIn("name: Home", updated)
        self.assertIn("sensor:", updated)
        self.assertIn("platform: time", updated)
        self.assertIn("default_config:", updated)
        self.assertEqual(_http_key_lines(updated), [])
        self.assertNotIn("0.0.0.0", updated)
        self.assertNotIn("use_x_forwarded_for", updated)
        self.assertNotIn("172.17.0.0/16", updated)
        self.assertFalse(http_proxy.http_block_ok(original))
        self.assertTrue(http_proxy.http_block_ok(updated))
        self.assertEqual(http_proxy.ensure_yaml(updated), updated)

    def test_indented_http_key_stays(self) -> None:
        text = "shell_command:\n  http: curl http://127.0.0.1:8123/\n"
        self.assertTrue(http_proxy.http_block_ok(text))
        self.assertEqual(http_proxy.ensure_yaml(text), text)

    def test_only_http_block_becomes_the_seed(self) -> None:
        updated = http_proxy.ensure_yaml("http:\n  use_x_forwarded_for: true\n")
        self.assertEqual(updated, http_proxy.ensure_yaml(""))
        self.assertEqual(_http_key_lines(updated), [])
        self.assertIn("default_config:", updated)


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
        # Python 3.14 renders mapped IPv6 addresses with dotted-decimal IPv4.
        # Assert the exact network, rather than a version-dependent spelling.
        self.assertIn(
            ipaddress.ip_network("::ffff:127.0.0.1/128"),
            [ipaddress.ip_network(proxy) for proxy in stable["trusted_proxies"]],
        )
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

    def test_running_config_drops_the_yaml_block_once(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            (root / "configuration.yaml").write_text(
                "default_config:\n\nhttp:\n  use_x_forwarded_for: false\n\nsensor:\n  - platform: time\n",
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
            self.assertTrue(saved["data"]["yaml_migration_done"])
            yaml_text = (root / "configuration.yaml").read_text(encoding="utf-8")
            self.assertIn("default_config:", yaml_text)
            self.assertIn("platform: time", yaml_text)
            self.assertEqual(_http_key_lines(yaml_text), [])
            self.assertNotIn("use_x_forwarded_for", yaml_text)
            self.assertEqual(http_proxy.ensure(tmp), "unchanged")


class ApplyScriptTest(unittest.TestCase):
    def test_already_patched_apply_drops_the_seed_and_old_marker(self) -> None:
        original = textwrap.dedent(
            """\
            config_file=${config_dir}/configuration.yaml
            if [ ! -f "$config_file" ]; then
              cat >"$config_file" <<'HA_CONFIG_EOF'
            homeassistant:
              name: Home

            default_config:

            http:
              use_x_forwarded_for: true
              trusted_proxies:
                - 172.17.0.0/16

            sensor:
              - platform: time
            HA_CONFIG_EOF
              chmod 644 "$config_file"
            fi
            if [ "$state" = "true" ] && [ "$current" = "$image" ]; then
              proxy_status=$(python3 /usr/local/sbin/homeassistant-http-proxy.py /ha/config)
              if [ "$proxy_status" = "changed" ] && [ ! -f /var/lib/homeassistant-http-proxy.restarted ]; then
                echo "Restarting Home Assistant once so the proxy config is loaded"
                touch /var/lib/homeassistant-http-proxy.restarted
                docker stop -t 30 homeassistant
                python3 /usr/local/sbin/homeassistant-http-proxy.py /ha/config >/dev/null
                docker start homeassistant
              fi
              exit 0
            fi
            curl http://127.0.0.1:8123/
            """
        )
        updated = http_proxy.patch_apply_script(original)
        self.assertEqual(_http_key_lines(updated), [])
        self.assertIn("name: Home", updated)
        self.assertIn("platform: time", updated)
        self.assertIn("curl http://127.0.0.1:8123/", updated)
        self.assertNotIn("use_x_forwarded_for", updated)
        self.assertNotIn("172.17.0.0/16", updated)
        self.assertNotIn(http_proxy.OLD_PROXY_STAMP, updated)
        self.assertIn(http_proxy.PROXY_STAMP, updated)
        self.assertEqual(updated.count("homeassistant-http-proxy.py"), 2)
        self.assertEqual(http_proxy.patch_apply_script(updated), updated)

    def test_first_boot_apply_gains_one_restart_and_loses_the_seed_block(self) -> None:
        original = (
            "if [ ! -f \"$config_file\" ]; then\n"
            "  cat >\"$config_file\" <<'HA_CONFIG_EOF'\n"
            "default_config:\n"
            "\n"
            "http:\n"
            "  server_host:\n"
            "    - 0.0.0.0\n"
            "HA_CONFIG_EOF\n"
            "  chmod 644 \"$config_file\"\n"
            "fi\n"
            "  if [ \"$state\" = \"true\" ] && [ \"$current\" = \"$image\" ]; then\n"
            "    exit 0\n"
            "  fi\n"
        )
        updated = http_proxy.patch_apply_script(original)
        self.assertEqual(_http_key_lines(updated), [])
        self.assertNotIn("0.0.0.0", updated)
        self.assertIn("default_config:", updated)
        self.assertIn(http_proxy.PROXY_STAMP, updated)
        self.assertEqual(updated.count("homeassistant-http-proxy.py"), 2)
        self.assertEqual(updated.count("docker stop -t 30 homeassistant"), 1)
        self.assertEqual(http_proxy.patch_apply_script(updated), updated)

    def test_repository_apply_seed_is_not_rewritten(self) -> None:
        config = (ROOT / "homeassistant" / "configuration.yaml").read_text(
            encoding="utf-8"
        )
        apply = (ROOT / "homeassistant" / "apply.sh").read_text(encoding="utf-8")
        self.assertIn(http_proxy.PROXY_STAMP, apply)
        self.assertNotIn(http_proxy.OLD_PROXY_STAMP, apply)
        script = (
            "cat >\"$config_file\" <<'HA_CONFIG_EOF'\n"
            + config
            + "HA_CONFIG_EOF\n"
            + f"proxy_stamp={http_proxy.PROXY_STAMP}\n"
            + "python3 /usr/local/sbin/homeassistant-http-proxy.py /ha/config\n"
        )
        self.assertEqual(http_proxy.patch_apply_script(script), script)
        rendered = apply.replace("__HA_CONFIG__", config.rstrip("\n"))
        self.assertEqual(_http_key_lines(rendered), [])
        self.assertEqual(http_proxy.patch_apply_script(rendered), rendered)

    def test_missing_apply_script_is_rejected(self) -> None:
        with self.assertRaises(SystemExit) as caught:
            http_proxy.patch_apply_script("   \n")
        self.assertIn("homeassistant-apply is not on disk", str(caught.exception))

    def test_unknown_apply_script_is_rejected(self) -> None:
        with self.assertRaises(SystemExit) as caught:
            http_proxy.patch_apply_script("echo only\n")
        self.assertIn(
            "homeassistant-apply does not have the image early-exit this paste knows",
            str(caught.exception),
        )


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
        apply = (ROOT / "homeassistant" / "apply.sh").read_text(encoding="utf-8")
        self.assertIn("if len(argv) != 1:", source)
        self.assertIn("ensure(argv[0])", source)
        self.assertIn("main(sys.argv[1:])", source)
        self.assertNotIn("len(argv) != 2", source)
        self.assertNotIn("len(argv) != 2", paste)
        self.assertNotIn("HTTP_BLOCK", source)
        self.assertNotIn("HTTP_BLOCK", paste)
        self.assertIn("def ensure_storage", source)
        self.assertIn("yaml_migration_done", source)
        self.assertIn(http_proxy.PROXY_STAMP, source)
        self.assertIn(http_proxy.OLD_PROXY_STAMP, source)
        self.assertIn(source.rstrip(), paste)
        self.assertIn("patch_apply_script", paste)
        self.assertNotIn("already runs the proxy script", paste)
        self.assertIn(http_proxy.PROXY_STAMP, apply)
        self.assertNotIn(http_proxy.OLD_PROXY_STAMP, apply)
        self.assertIn("__HTTP_PROXY_PY__", user_data)


if __name__ == "__main__":
    unittest.main()
