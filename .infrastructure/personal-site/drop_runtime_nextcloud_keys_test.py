#!/usr/bin/env python3
"""The live secret loses only the two Nextcloud keys."""

from __future__ import annotations

import json
import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from drop_runtime_nextcloud_keys import (  # noqa: E402
    ACCOUNT_ID,
    DROP_KEYS,
    REGION,
    SECRET_NAME,
    assert_same_values,
    drop_keys,
    encode_secret,
    secret_is_personal_web_runtime,
)

PEM = "-----BEGIN CERTIFICATE-----\nMIIA\n-----END CERTIFICATE-----\n"
ORIGIN_KEY = '-----BEGIN PRIVATE KEY-----\nline "quoted" \\ slash\n-----END PRIVATE KEY-----\n'


def sample() -> dict:
    return {
        "dbPassword": "p@ss/word",
        "originCert": PEM,
        "originKey": ORIGIN_KEY,
        "nextcloudUsername": "old-user",
        "nextcloudAppPassword": "old-app",
        "cutoverReady": "yes",
        "posthogApiKey": "",
        "generatedUnused": "abc123",
    }


class DropKeysTest(unittest.TestCase):
    def test_drops_only_the_two_keys_and_keeps_values(self) -> None:
        original = sample()
        updated = drop_keys(original)
        assert updated is not None
        self.assertNotIn("nextcloudUsername", updated)
        self.assertNotIn("nextcloudAppPassword", updated)
        self.assertIs(updated["dbPassword"], original["dbPassword"])
        self.assertIs(updated["originCert"], original["originCert"])
        self.assertIs(updated["originKey"], original["originKey"])
        self.assertEqual(updated["cutoverReady"], "yes")
        self.assertEqual(updated["posthogApiKey"], "")
        self.assertEqual(updated["generatedUnused"], "abc123")
        self.assertEqual(set(original) - set(updated), set(DROP_KEYS))

    def test_one_remaining_key_is_still_removed(self) -> None:
        original = sample()
        del original["nextcloudAppPassword"]
        updated = drop_keys(original)
        assert updated is not None
        self.assertNotIn("nextcloudUsername", updated)
        self.assertEqual(updated["dbPassword"], "p@ss/word")

    def test_absent_keys_do_not_need_a_write(self) -> None:
        original = sample()
        del original["nextcloudUsername"]
        del original["nextcloudAppPassword"]
        self.assertIsNone(drop_keys(original))

    def test_changed_password_is_rejected(self) -> None:
        original = sample()
        updated = drop_keys(original)
        assert updated is not None
        updated["dbPassword"] = "rotated"
        with self.assertRaises(RuntimeError):
            assert_same_values(original, updated)

    def test_extra_key_is_rejected(self) -> None:
        original = sample()
        updated = drop_keys(original)
        assert updated is not None
        updated["added"] = "no"
        with self.assertRaises(RuntimeError):
            assert_same_values(original, updated)

    def test_encode_round_trip_keeps_pem_and_password(self) -> None:
        updated = drop_keys(sample())
        assert updated is not None
        encoded = encode_secret(updated)
        parsed = json.loads(encoded)
        self.assertEqual(parsed, updated)
        self.assertNotIn("nextcloud", encoded)
        self.assertIn("p@ss/word", encoded)
        self.assertIn("quoted", encoded)

    def test_non_object_is_rejected(self) -> None:
        with self.assertRaises(TypeError):
            drop_keys(["not", "an", "object"])  # type: ignore[arg-type]

    def test_only_this_secret_matches(self) -> None:
        arn = (
            f"arn:aws:secretsmanager:{REGION}:{ACCOUNT_ID}:secret:{SECRET_NAME}-AbCdEf"
        )
        self.assertTrue(secret_is_personal_web_runtime(SECRET_NAME, arn))
        self.assertFalse(
            secret_is_personal_web_runtime("personal-web/cloudflare-tunnel", arn)
        )
        self.assertFalse(
            secret_is_personal_web_runtime(
                SECRET_NAME,
                arn.replace(ACCOUNT_ID, "111111111111"),
            )
        )


class ScriptSourceTest(unittest.TestCase):
    def test_only_get_and_put_are_used(self) -> None:
        source = pathlib.Path(__file__).with_name(
            "drop_runtime_nextcloud_keys.py"
        ).read_text()
        self.assertIn("get-secret-value", source)
        self.assertIn("put-secret-value", source)
        for forbidden in (
            "rotate-secret",
            "update-secret",
            "delete-secret",
            "create-secret",
            "restore-secret",
            "cancel-rotate-secret",
            "get-random-password",
            "put-resource-policy",
        ):
            self.assertNotIn(forbidden, source)


if __name__ == "__main__":
    unittest.main()
