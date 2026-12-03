#!/usr/bin/env python3
"""Tests for the SearXNG Lightsail deployment document."""

from __future__ import annotations

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from render_deployment import build_deployment, cloudflared_pin  # noqa: E402

TOKEN = "a" * 40
SECRET = "searxng-secret-value"


def document(**overrides: object) -> dict:
    values = {
        "service": "searxng",
        "image": "123.dkr.ecr.us-east-1.amazonaws.com/searxng:abc",
        "secret": SECRET,
        "domain": "search.thonbecker.biz",
        "port": 8080,
        "health_path": "/healthz",
        "cloudflared_image": "",
        "tunnel_token": "",
        "serving": "no",
    }
    values.update(overrides)
    return build_deployment(**values)  # type: ignore[arg-type]


class DeploymentTest(unittest.TestCase):
    def test_placeholder_keeps_the_public_endpoint(self) -> None:
        body = document(tunnel_token="REPLACE_ME")
        self.assertEqual(list(body["containers"]), ["searxng"])
        self.assertEqual(body["publicEndpoint"]["containerPort"], 8080)
        self.assertEqual(body["publicEndpoint"]["healthCheck"]["path"], "/healthz")
        self.assertNotIn("TUNNEL_TOKEN", json_text(body))

    def test_token_adds_cloudflared_and_keeps_the_endpoint(self) -> None:
        body = document(
            tunnel_token=TOKEN,
            cloudflared_image="123.dkr.ecr.us-east-1.amazonaws.com/searxng:cloudflared-2026.10.3",
        )
        self.assertEqual(list(body["containers"]), ["searxng", "cloudflared"])
        connector = body["containers"]["cloudflared"]
        self.assertEqual(connector["environment"], {"TUNNEL_TOKEN": TOKEN})
        self.assertNotIn("ports", connector)
        self.assertNotIn("command", connector)
        self.assertEqual(body["publicEndpoint"]["containerName"], "searxng")
        self.assertNotIn("SEARXNG_SECRET", connector["environment"])
        self.assertNotIn("TUNNEL_TOKEN", body["containers"]["searxng"]["environment"])

    def test_serving_yes_omits_the_public_endpoint(self) -> None:
        body = document(
            tunnel_token=TOKEN,
            cloudflared_image="repo:cloudflared-2026.10.3",
            serving="YES",
        )
        self.assertNotIn("publicEndpoint", body)
        self.assertIn("cloudflared", body["containers"])

    def test_serving_yes_without_a_token_refuses(self) -> None:
        with self.assertRaises(SystemExit) as caught:
            document(serving="yes", tunnel_token="REPLACE_ME")
        self.assertIn("public endpoint", str(caught.exception))

    def test_cloudflared_pin_is_the_stable_digest(self) -> None:
        dockerfile = pathlib.Path(__file__).with_name("cloudflared") / "Dockerfile"
        reference, version = cloudflared_pin(dockerfile.read_text(encoding="utf-8"))
        self.assertEqual(version, "2026.10.3")
        self.assertTrue(reference.startswith("cloudflare/cloudflared:2026.10.3@sha256:"))

    def test_latest_and_fips_tags_are_rejected(self) -> None:
        with self.assertRaises(SystemExit):
            cloudflared_pin("FROM cloudflare/cloudflared:latest\n")
        with self.assertRaises(SystemExit):
            cloudflared_pin(
                "FROM cloudflare/cloudflared:2026.10.3-fips@sha256:abc\n"
            )


def json_text(body: dict) -> str:
    import json

    return json.dumps(body)


if __name__ == "__main__":
    unittest.main()
