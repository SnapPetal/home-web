#!/usr/bin/env python3
"""Tests for Ente Lightsail container deployment rendering with cloudflared."""

from __future__ import annotations

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from render_deployment import build_deployment, render_museum_yaml  # noqa: E402

TOKEN = "a" * 40
SAMPLE_RUNTIME = {
    "dbHost": "ls-example.us-east-1.rds.amazonaws.com",
    "dbPort": "5432",
    "dbUser": "ente_user",
    "dbPassword": "db-password-value",
    "jwtSecret": "prod-jwt-secret",
    "keyEncryption": "prod-encryption-key",
    "keyHash": "prod-hash-key",
    "smtpHost": "email-smtp.us-east-1.amazonaws.com",
    "smtpPort": "587",
    "smtpFrom": "photos@thonbecker.biz",
    "smtpUsername": "smtp-user",
    "smtpPassword": "smtp-password",
}
SAMPLE_S3 = {
    "accessKeyId": "AKIAEXAMPLE",
    "secretAccessKey": "secret-access-key",
    "region": "us-east-1",
    "bucket": "ente-photos-thonbecker",
}


class EnteDeploymentRenderTests(unittest.TestCase):
    def test_without_tunnel_token_keeps_public_endpoint(self) -> None:
        doc = build_deployment(
            service="ente",
            image="repo/ente-museum:abc123",
            museum_yaml_b64="ZW5jb2RlZA==",
            port=8080,
            health_path="/ping",
            cloudflared_image="",
            tunnel_token="REPLACE_ME",
            serving="no",
        )
        self.assertEqual(list(doc["containers"].keys()), ["ente"])
        self.assertIn("publicEndpoint", doc)
        self.assertEqual(doc["publicEndpoint"]["healthCheck"]["path"], "/ping")

    def test_with_tunnel_token_and_serving_no_keeps_public_endpoint(self) -> None:
        doc = build_deployment(
            service="ente",
            image="repo/ente-museum:abc123",
            museum_yaml_b64="ZW5jb2RlZA==",
            port=8080,
            health_path="/ping",
            cloudflared_image="repo/ente-museum:cloudflared-2026.10.3",
            tunnel_token=TOKEN,
            serving="no",
        )
        self.assertEqual(set(doc["containers"].keys()), {"ente", "cloudflared"})
        self.assertEqual(
            doc["containers"]["cloudflared"],
            {
                "image": "repo/ente-museum:cloudflared-2026.10.3",
                "environment": {"TUNNEL_TOKEN": TOKEN},
            },
        )
        self.assertIn("publicEndpoint", doc)

    def test_with_tunnel_token_and_serving_yes_omits_public_endpoint(self) -> None:
        doc = build_deployment(
            service="ente",
            image="repo/ente-museum:abc123",
            museum_yaml_b64="ZW5jb2RlZA==",
            port=8080,
            health_path="/ping",
            cloudflared_image="repo/ente-museum:cloudflared-2026.10.3",
            tunnel_token=TOKEN,
            serving="yes",
        )
        self.assertEqual(set(doc["containers"].keys()), {"ente", "cloudflared"})
        self.assertNotIn("publicEndpoint", doc)

    def test_serving_yes_without_token_refuses(self) -> None:
        with self.assertRaises(SystemExit) as caught:
            build_deployment(
                service="ente",
                image="repo/ente-museum:abc123",
                museum_yaml_b64="ZW5jb2RlZA==",
                port=8080,
                health_path="/ping",
                cloudflared_image="",
                tunnel_token="REPLACE_ME",
                serving="yes",
            )
        self.assertIn("ente/cloudflare-tunnel", str(caught.exception))

    def test_render_museum_yaml_respects_registration_toggle(self) -> None:
        disabled = render_museum_yaml(
            runtime=SAMPLE_RUNTIME,
            s3=SAMPLE_S3,
            photos_bucket="ente-photos-thonbecker",
            admin_user_id="1580559962386438",
            web_origin="https://photos.thonbecker.biz",
            allow_registration=False,
        )
        self.assertIn("  disable-registration: true\n", disabled)

        enabled = render_museum_yaml(
            runtime=SAMPLE_RUNTIME,
            s3=SAMPLE_S3,
            photos_bucket="ente-photos-thonbecker",
            admin_user_id="1580559962386438",
            web_origin="https://photos.thonbecker.biz",
            allow_registration=True,
        )
        self.assertIn("  disable-registration: false\n", enabled)

    def test_render_museum_yaml_rejects_placeholder(self) -> None:
        bad = dict(SAMPLE_RUNTIME, jwtSecret="REPLACE_ME")
        with self.assertRaises(SystemExit):
            render_museum_yaml(
                runtime=bad,
                s3=SAMPLE_S3,
                photos_bucket="ente-photos-thonbecker",
                admin_user_id="1580559962386438",
                web_origin="https://photos.thonbecker.biz",
                allow_registration=False,
            )


if __name__ == "__main__":
    unittest.main()
