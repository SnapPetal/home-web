#!/usr/bin/env python3
"""Tests for the searxng tunnel token decision and ingress document."""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from create_tunnel import ORIGIN, SECRET_ID, ingress_body  # noqa: E402
from tunnel_secret import (  # noqa: E402
    cloudflare_error,
    decide,
    extract_token,
    require_remote,
    select_tunnel,
    token_from_result,
    tunnel_id_from_secret,
    valid_account_id,
)

TOKEN = "a" * 40
OTHER = "b" * 40
TUNNEL_A = "748595ab-d33a-4a87-9196-fe6f42999ecb"
TUNNEL_B = "11111111-2222-4333-8444-555555555555"


class DecideTest(unittest.TestCase):
    def test_placeholder_is_replaced(self) -> None:
        raw = json.dumps(
            {"token": "REPLACE_ME", "tunnelId": "REPLACE_ME", "generatedUnused": "x"}
        )
        self.assertEqual(decide(raw, TUNNEL_A, TOKEN, False), "write")

    def test_empty_secret_is_written(self) -> None:
        self.assertEqual(decide("", TUNNEL_A, TOKEN, False), "write")

    def test_same_tunnel_keeps_the_stored_token(self) -> None:
        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_A})
        self.assertEqual(decide(raw, TUNNEL_A, TOKEN, False), "keep")

    def test_replace_refreshes_the_same_tunnel(self) -> None:
        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_A})
        self.assertEqual(decide(raw, TUNNEL_A, TOKEN, True), "write")

    def test_other_tunnel_is_not_overwritten(self) -> None:
        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_B})
        with self.assertRaises(SystemExit) as caught:
            decide(raw, TUNNEL_A, TOKEN, False)
        self.assertIn(TUNNEL_B, str(caught.exception))
        self.assertIn("SEARXNG_TUNNEL_REPLACE", str(caught.exception))

    def test_replace_flag_writes_the_new_tunnel(self) -> None:
        raw = json.dumps({"token": OTHER, "tunnelId": TUNNEL_B})
        self.assertEqual(decide(raw, TUNNEL_A, TOKEN, True), "write")

    def test_malformed_secret_is_kept(self) -> None:
        with self.assertRaises(SystemExit):
            decide("not-json", TUNNEL_A, TOKEN, False)

    def test_short_token_is_rejected(self) -> None:
        with self.assertRaises(SystemExit):
            decide("", TUNNEL_A, "REPLACE_ME", False)


class ExtractTest(unittest.TestCase):
    def test_placeholder_extracts_nothing(self) -> None:
        raw = json.dumps({"token": "REPLACE_ME", "tunnelId": "REPLACE_ME"})
        self.assertEqual(extract_token(raw), "")
        self.assertEqual(tunnel_id_from_secret(raw), "")

    def test_real_token_round_trips(self) -> None:
        raw = json.dumps({"token": TOKEN, "tunnelId": TUNNEL_A})
        self.assertEqual(extract_token(raw), TOKEN)
        self.assertEqual(tunnel_id_from_secret(raw), TUNNEL_A)

    def test_garbage_token_fails(self) -> None:
        raw = json.dumps({"token": "not a token", "tunnelId": TUNNEL_A})
        with self.assertRaises(SystemExit):
            extract_token(raw)


class CloudflareShapeTest(unittest.TestCase):
    def test_ingress_is_localhost_and_has_no_dns(self) -> None:
        body = ingress_body()
        self.assertEqual(
            body["config"]["ingress"],
            [
                {"hostname": "search.thonbecker.biz", "service": ORIGIN},
                {"service": "http_status:404"},
            ],
        )
        self.assertEqual(ORIGIN, "http://localhost:8080")
        source = pathlib.Path(__file__).with_name("create_tunnel.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("dns_records", source)
        self.assertIn(SECRET_ID, source)
        self.assertIn('"config_src": "cloudflare"', source)

    def test_account_id_is_32_hex(self) -> None:
        self.assertTrue(valid_account_id("a" * 32))
        self.assertTrue(valid_account_id("A" * 32))
        self.assertFalse(valid_account_id("a" * 31))
        self.assertFalse(valid_account_id("not-an-id"))
        self.assertFalse(valid_account_id("a" * 32 + "/cfd_tunnel"))

    def test_selects_one_live_tunnel(self) -> None:
        tunnels = [
            {"name": "personal-web", "id": TUNNEL_B, "deleted_at": None},
            {"name": "searxng", "id": TUNNEL_A, "deleted_at": "2020-01-01"},
            {"name": "searxng", "id": TUNNEL_A, "deleted_at": None},
        ]
        selected = select_tunnel(tunnels, "searxng")
        self.assertIsNotNone(selected)
        assert selected is not None
        self.assertEqual(selected["id"], TUNNEL_A)

    def test_two_live_tunnels_fail(self) -> None:
        tunnels = [
            {"name": "searxng", "id": TUNNEL_A},
            {"name": "searxng", "id": TUNNEL_B},
        ]
        with self.assertRaises(SystemExit):
            select_tunnel(tunnels, "searxng")

    def test_local_tunnel_is_refused(self) -> None:
        require_remote({"name": "searxng", "id": TUNNEL_A, "config_src": "cloudflare"})
        require_remote({"name": "searxng", "id": TUNNEL_A})
        with self.assertRaises(SystemExit):
            require_remote({"name": "searxng", "id": TUNNEL_A, "config_src": "local"})

    def test_token_result_shapes(self) -> None:
        self.assertEqual(token_from_result(TOKEN), TOKEN)
        self.assertEqual(token_from_result({"token": TOKEN}), TOKEN)
        with self.assertRaises(SystemExit):
            token_from_result({"token": "REPLACE_ME"})

    def test_cloudflare_error_drops_the_body(self) -> None:
        raw = json.dumps(
            {"success": False, "errors": [{"message": "not found"}], "result": TOKEN}
        )
        message = cloudflare_error(raw, 404)
        self.assertIn("not found", message)
        self.assertNotIn(TOKEN, message)


if __name__ == "__main__":
    unittest.main()
