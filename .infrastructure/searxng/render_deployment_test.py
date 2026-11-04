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
        "cloudflared_image": "repo:cloudflared",
        "valkey_image": "repo:valkey",
        "tunnel_token": TOKEN,
        "serving": "yes",
    }
    values.update(overrides)
    return build_deployment(**values)  # type: ignore[arg-type]


class DeploymentTest(unittest.TestCase):
    def test_missing_tunnel_refuses(self):
        with self.assertRaises(SystemExit):
            document(tunnel_token="REPLACE_ME")

    def test_public_origin_refuses(self):
        with self.assertRaises(SystemExit):
            document(serving="no")

    def test_private_valkey_required(self):
        with self.assertRaises(SystemExit):
            document(valkey_image="")

    def test_only_private_containers(self):
        body = document()
        self.assertEqual(set(body["containers"]), {"searxng", "cloudflared", "valkey"})
        self.assertNotIn("publicEndpoint", body)
        for container in body["containers"].values():
            self.assertNotIn("ports", container)
        self.assertEqual(body["containers"]["valkey"], {"image": "repo:valkey"})
        self.assertEqual(body["containers"]["searxng"]["environment"]["SEARXNG_LIMITER"], "true")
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

