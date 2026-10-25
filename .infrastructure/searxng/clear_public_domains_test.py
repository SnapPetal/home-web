#!/usr/bin/env python3
"""Tests for clearing Lightsail public domain names."""

from __future__ import annotations

import contextlib
import io
import json
import pathlib
import sys
import tempfile
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from clear_public_domains import (  # noqa: E402
    authorization_header,
    domain_status,
    main,
    update_body,
)


class StatusTest(unittest.TestCase):
    def test_absent_shapes_are_not_an_update(self) -> None:
        for payload in (None, {}, {"search-thonbecker-biz": []}, {"search-thonbecker-biz": [""]}):
            self.assertEqual(domain_status(payload), "absent", payload)

    def test_attached_name_is_present(self) -> None:
        self.assertEqual(
            domain_status({"search-thonbecker-biz": ["search.thonbecker.biz"]}),
            "present",
        )

    def test_non_object_is_unreadable(self) -> None:
        self.assertEqual(domain_status(["search.thonbecker.biz"]), "unreadable")
        self.assertEqual(domain_status("null"), "unreadable")

    def test_empty_status_file_is_unreadable(self) -> None:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8") as handle:
            handle.write("\n")
            handle.flush()
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                code = main(["clear_public_domains.py", "status", handle.name])
            self.assertEqual(code, 0)
            self.assertEqual(output.getvalue(), "unreadable\n")


class BodyTest(unittest.TestCase):
    def test_body_contains_an_empty_domain_map(self) -> None:
        body = json.loads(update_body("searxng"))
        self.assertEqual(body["serviceName"], "searxng")
        self.assertEqual(body["publicDomainNames"], {})
        raw = update_body("searxng")
        self.assertIn(b'"publicDomainNames":{}', raw)


class SignatureTest(unittest.TestCase):
    def test_s3_get_object_example(self) -> None:
        # AWS docs, "GET Object" SigV4 example. The signature covers the
        # payload hash, so an empty map cannot be dropped before signing.
        payload_hash = (
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        )
        authorization = authorization_header(
            method="GET",
            path="/test.txt",
            query="",
            headers={
                "host": "examplebucket.s3.amazonaws.com",
                "range": "bytes=0-9",
                "x-amz-content-sha256": payload_hash,
                "x-amz-date": "20130524T000000Z",
            },
            body=b"",
            region="us-east-1",
            service="s3",
            access_key="AKIAIOSFODNN7EXAMPLE",
            secret_key="wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            amz_date="20130524T000000Z",
        )
        self.assertIn(
            "Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request",
            authorization,
        )
        self.assertIn(
            "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date",
            authorization,
        )
        self.assertTrue(
            authorization.endswith(
                "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41"
            )
        )


if __name__ == "__main__":
    unittest.main()
