#!/usr/bin/env python3
"""Tests for the Ente Cloudflare Tunnel creation script."""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from create_tunnel import HOSTNAME, ORIGIN, REPLACE_ENV, SECRET_ID, ingress_body  # noqa: E402

ROOT = pathlib.Path(__file__).resolve().parents[1]
TOKEN = "a" * 40
OTHER = "b" * 40
TUNNEL_A = "748595ab-d33a-4a87-9196-fe6f42999ecb"
TUNNEL_B = "11111111-2222-4333-8444-555555555555"


class EnteTunnelTest(unittest.TestCase):
    def test_ingress_is_localhost_and_has_no_dns(self) -> None:
        body = ingress_body()
        self.assertEqual(
            body["config"]["ingress"],
            [
                {"hostname": "photos-api.thonbecker.biz", "service": "http://localhost:8080"},
                {"service": "http_status:404"},
            ],
        )
        self.assertEqual(HOSTNAME, "photos-api.thonbecker.biz")
        self.assertEqual(ORIGIN, "http://localhost:8080")
        source = pathlib.Path(__file__).with_name("create_tunnel.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("dns_records", source)
        self.assertIn(SECRET_ID, source)
        self.assertIn('"config_src": "cloudflare"', source)
        self.assertIn(REPLACE_ENV, source)

    def test_other_tunnel_names_this_secret(self) -> None:
        searxng_dir = str(ROOT / "searxng")
        if searxng_dir not in sys.path:
            sys.path.append(searxng_dir)
        from tunnel_secret import decide

        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_B})
        with self.assertRaises(SystemExit) as caught:
            decide(
                raw,
                TUNNEL_A,
                TOKEN,
                False,
                secret_name=SECRET_ID,
                replace_env=REPLACE_ENV,
            )
        message = str(caught.exception)
        self.assertIn(SECRET_ID, message)
        self.assertIn(REPLACE_ENV, message)
        self.assertNotIn("SEARXNG_TUNNEL_REPLACE", message)


if __name__ == "__main__":
    unittest.main()
