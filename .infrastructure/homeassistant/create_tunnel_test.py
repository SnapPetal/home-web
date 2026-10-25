#!/usr/bin/env python3
"""Tests for the Home Assistant tunnel ingress and localhost proxy config."""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from create_tunnel import ORIGIN, SECRET_ID, ingress_body  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]
TOKEN = "a" * 40
OTHER = "b" * 40
TUNNEL_A = "748595ab-d33a-4a87-9196-fe6f42999ecb"
TUNNEL_B = "11111111-2222-4333-8444-555555555555"


class IngressTest(unittest.TestCase):
    def test_ingress_is_localhost_and_has_no_dns(self) -> None:
        body = ingress_body()
        self.assertEqual(
            body["config"]["ingress"],
            [
                {"hostname": "ha.thonbecker.biz", "service": ORIGIN},
                {"service": "http_status:404"},
            ],
        )
        self.assertEqual(ORIGIN, "http://localhost:8123")
        source = pathlib.Path(__file__).with_name("create_tunnel.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("dns_records", source)
        self.assertIn(SECRET_ID, source)
        self.assertIn('"config_src": "cloudflare"', source)
        self.assertIn("HOMEASSISTANT_TUNNEL_REPLACE", source)

    def test_other_tunnel_names_this_secret(self) -> None:
        sys.path.insert(0, str(ROOT / "searxng"))
        from tunnel_secret import decide

        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_B})
        with self.assertRaises(SystemExit) as caught:
            decide(
                raw,
                TUNNEL_A,
                TOKEN,
                False,
                secret_name=SECRET_ID,
                replace_env="HOMEASSISTANT_TUNNEL_REPLACE",
            )
        message = str(caught.exception)
        self.assertIn(SECRET_ID, message)
        self.assertIn("HOMEASSISTANT_TUNNEL_REPLACE", message)
        self.assertNotIn("SEARXNG_TUNNEL_REPLACE", message)


class ProxyConfigTest(unittest.TestCase):
    def test_seed_has_no_http_block_and_storage_trusts_the_proxy(self) -> None:
        text = (ROOT / "homeassistant" / "configuration.yaml").read_text(
            encoding="utf-8"
        )
        proxy = (ROOT / "homeassistant" / "http_proxy.py").read_text(encoding="utf-8")
        self.assertIn("default_config:", text)
        self.assertFalse(
            any(
                line.strip() == "http:" or line.strip().startswith("http:#")
                for line in text.splitlines()
            )
        )
        self.assertNotIn("use_x_forwarded_for", text)
        self.assertNotIn("trusted_proxies", text)
        for name in ("honeywell", "ring", "schlage"):
            self.assertIn(name, text.lower())
        self.assertIn("use_x_forwarded_for", proxy)
        self.assertIn("trusted_proxies", proxy)
        self.assertIn("127.0.0.1", proxy)
        self.assertIn("::1", proxy)
        self.assertIn("::ffff:127.0.0.1", proxy)
        self.assertIn("172.17.0.0/16", proxy)
        self.assertIn("server_host", proxy)
        self.assertIn("yaml_migration_done", proxy)
        self.assertNotIn("HTTP_BLOCK", proxy)


if __name__ == "__main__":
    unittest.main()
