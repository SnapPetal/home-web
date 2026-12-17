"""Unit tests for Ente museum registration toggle helpers."""

from __future__ import annotations

import base64
import unittest

import registration

SAMPLE_YAML = """db:
  host: "example-db.us-east-1.rds.amazonaws.com"
  port: 5432
  name: ente_db
  sslmode: require
  user: "ente_user"
  password: "super-secret-db-password"

jwt:
  secret: "keep-this-jwt-secret-intact"

key:
  encryption: "keep-this-encryption-key-intact"
  hash: "keep-this-hash-key-intact"

internal:
  disable-registration: true
  admins:
    - 1580559962386438
"""


def _make_service(museum_yaml: str = SAMPLE_YAML) -> dict:
    encoded = base64.b64encode(museum_yaml.encode("utf-8")).decode("ascii")
    return {
        "containerServiceName": "ente",
        "state": "RUNNING",
        "currentDeployment": {
            "version": 161,
            "state": "ACTIVE",
            "createdAt": "2026-12-01T00:00:00Z",
            "containers": {
                "ente": {
                    "image": "664759038511.dkr.ecr.us-east-1.amazonaws.com/ente-museum:abc123456789",
                    "command": [],
                    "environment": {
                        "ENTE_MUSEUM_YAML_B64": encoded,
                        "EXTRA_FLAG": "keep-me",
                    },
                    "ports": {"8080": "HTTP"},
                }
            },
            "publicEndpoint": {
                "containerName": "ente",
                "containerPort": 8080,
                "healthCheck": {
                    "healthyThreshold": 2,
                    "unhealthyThreshold": 3,
                    "timeoutSeconds": 10,
                    "intervalSeconds": 30,
                    "path": "/ping",
                    "successCodes": "200",
                },
            },
        },
    }


class RegistrationHelperTests(unittest.TestCase):
    def test_parse_allow_registration(self) -> None:
        for raw in (None, "", "  ", "false", "FALSE", "no", "off", "0"):
            self.assertFalse(registration.parse_allow_registration(raw))
        for raw in ("true", "TRUE", "yes", "on", "1", " On "):
            self.assertTrue(registration.parse_allow_registration(raw))
        with self.assertRaises(ValueError):
            registration.parse_allow_registration("maybe")

    def test_set_disable_registration_only_changes_target_line(self) -> None:
        enabled_yaml = registration.set_disable_registration(SAMPLE_YAML, disable=False)
        self.assertFalse(registration.read_disable_registration(enabled_yaml))
        self.assertIn("  disable-registration: false\n", enabled_yaml)
        self.assertEqual(
            enabled_yaml.replace("  disable-registration: false", "  disable-registration: true"),
            SAMPLE_YAML,
        )

        disabled_again = registration.set_disable_registration(enabled_yaml, disable=True)
        self.assertEqual(disabled_again, SAMPLE_YAML)

    def test_set_disable_registration_inserts_when_missing(self) -> None:
        without_flag = SAMPLE_YAML.replace("  disable-registration: true\n", "")
        updated = registration.set_disable_registration(without_flag, disable=False)
        self.assertFalse(registration.read_disable_registration(updated))
        self.assertIn("internal:\n  disable-registration: false\n  admins:\n", updated)

    def test_build_toggled_deployment_enables_and_preserves_state(self) -> None:
        service = _make_service()
        payload, changed = registration.build_toggled_deployment(
            service, "ente", allow_registration=True
        )
        self.assertTrue(changed)
        self.assertEqual(payload["serviceName"], "ente")
        self.assertNotIn("version", payload)
        self.assertNotIn("createdAt", payload)

        container = payload["containers"]["ente"]
        self.assertEqual(
            container["image"],
            "664759038511.dkr.ecr.us-east-1.amazonaws.com/ente-museum:abc123456789",
        )
        self.assertNotIn("command", container)
        self.assertEqual(container["environment"]["EXTRA_FLAG"], "keep-me")
        self.assertEqual(container["ports"], {"8080": "HTTP"})
        self.assertEqual(payload["publicEndpoint"]["containerPort"], 8080)

        decoded = base64.b64decode(container["environment"]["ENTE_MUSEUM_YAML_B64"]).decode(
            "utf-8"
        )
        self.assertFalse(registration.read_disable_registration(decoded))
        self.assertIn('secret: "keep-this-jwt-secret-intact"', decoded)
        self.assertIn('encryption: "keep-this-encryption-key-intact"', decoded)
        self.assertIn('hash: "keep-this-hash-key-intact"', decoded)

    def test_build_toggled_deployment_reports_unchanged(self) -> None:
        service = _make_service()
        _, changed = registration.build_toggled_deployment(
            service, "ente", allow_registration=False
        )
        self.assertFalse(changed)

    def test_build_toggled_deployment_preserves_cloudflared_and_no_public_endpoint(
        self,
    ) -> None:
        service = _make_service()
        service["currentDeployment"]["containers"]["cloudflared"] = {
            "image": "664759038511.dkr.ecr.us-east-1.amazonaws.com/ente-museum:cloudflared-2026.10.3",
            "command": [],
            "environment": {"TUNNEL_TOKEN": "a" * 40},
            "ports": {},
        }
        service["currentDeployment"].pop("publicEndpoint")

        payload, changed = registration.build_toggled_deployment(
            service, "ente", allow_registration=True
        )
        self.assertTrue(changed)
        self.assertNotIn("publicEndpoint", payload)
        self.assertEqual(
            payload["containers"]["cloudflared"],
            {
                "image": "664759038511.dkr.ecr.us-east-1.amazonaws.com/ente-museum:cloudflared-2026.10.3",
                "environment": {"TUNNEL_TOKEN": "a" * 40},
            },
        )

    def test_inspect_service_registration_omits_secrets(self) -> None:
        service = _make_service()
        info = registration.inspect_service_registration(service, "ente")
        self.assertEqual(info["serviceState"], "RUNNING")
        self.assertEqual(info["deploymentVersion"], 161)
        self.assertFalse(info["registrationEnabled"])
        self.assertTrue(info["disableRegistration"])
        serialized = str(info)
        self.assertNotIn("super-secret-db-password", serialized)
        self.assertNotIn("keep-this-jwt-secret-intact", serialized)


if __name__ == "__main__":
    unittest.main()
