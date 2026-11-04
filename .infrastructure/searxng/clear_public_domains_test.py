#!/usr/bin/env python3
"""Tests for clearing Lightsail public domain names."""

from __future__ import annotations

import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from clear_public_domains import classify, domain_status, update_document  # noqa: E402

SCRIPT = pathlib.Path(__file__).resolve().parent / "clear_public_domains.py"
DEPLOY = pathlib.Path(__file__).resolve().parent / "deploy.sh"


class StatusTest(unittest.TestCase):
    def test_absent_shapes_are_not_an_update(self) -> None:
        for payload in (
            None,
            {},
            {"search-thonbecker-biz": []},
            {"search-thonbecker-biz": [""]},
        ):
            self.assertEqual(domain_status(payload), "absent", payload)

    def test_attached_name_is_present(self) -> None:
        self.assertEqual(
            domain_status({"search-thonbecker-biz": ["search.thonbecker.biz"]}),
            "present",
        )

    def test_no_domain_names_skip_even_with_a_public_endpoint(self) -> None:
        self.assertEqual(
            classify(
                {
                    "publicDomainNames": None,
                    "publicEndpoint": {"containerName": "searxng", "containerPort": 8080},
                }
            ),
            "absent",
        )

    def test_missing_endpoint_skips_while_names_remain(self) -> None:
        self.assertEqual(
            classify(
                {
                    "publicDomainNames": {
                        "search-thonbecker-biz": ["search.thonbecker.biz"]
                    },
                    "publicEndpoint": None,
                }
            ),
            "endpoint-gone",
        )

    def test_names_and_endpoint_still_need_a_clear(self) -> None:
        self.assertEqual(
            classify(
                {
                    "publicDomainNames": {
                        "search-thonbecker-biz": ["search.thonbecker.biz"]
                    },
                    "publicEndpoint": {"containerPort": 8080},
                }
            ),
            "present",
        )


class BodyTest(unittest.TestCase):
    def test_body_clears_the_certificate_domain_list(self) -> None:
        document = update_document("searxng", "search-thonbecker-biz")
        self.assertEqual(
            document,
            {
                "serviceName": "searxng",
                "publicDomainNames": {"search-thonbecker-biz": []},
            },
        )
        self.assertNotEqual(document["publicDomainNames"], {})


class CliTest(unittest.TestCase):
    def test_deploy_status_invocation_exits_zero(self) -> None:
        deploy = DEPLOY.read_text(encoding="utf-8")
        self.assertNotIn('clear_public_domains.py', deploy)
        self.assertNotIn('aws ', deploy)
        stopped = subprocess.run(['bash', str(DEPLOY)], capture_output=True)
        self.assertNotEqual(stopped.returncode, 0)
        with tempfile.NamedTemporaryFile("w", encoding="utf-8") as handle:
            json.dump(
                {"publicDomainNames": {}, "publicEndpoint": {"containerPort": 8080}},
                handle,
            )
            handle.flush()
            done = subprocess.run(
                [sys.executable, str(SCRIPT), "status", handle.name],
                check=False,
                capture_output=True,
                text=True,
            )
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout, "absent\n")
        self.assertNotIn("usage:", done.stderr)

    def test_body_subcommand_writes_the_cli_input(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "clear.json"
            done = subprocess.run(
                [
                    sys.executable,
                    str(SCRIPT),
                    "body",
                    str(path),
                    "searxng",
                    "search-thonbecker-biz",
                ],
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(done.returncode, 0, done.stderr)
            self.assertEqual(
                json.loads(path.read_text(encoding="utf-8")),
                {
                    "serviceName": "searxng",
                    "publicDomainNames": {"search-thonbecker-biz": []},
                },
            )


if __name__ == "__main__":
    unittest.main()

