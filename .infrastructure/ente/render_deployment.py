#!/usr/bin/env python3
"""Render the Lightsail container deployment JSON for Ente museum.

Secrets and the optional Cloudflare Tunnel token are read from the environment
and written only to the output file. This script does not print them.
"""

from __future__ import annotations

import base64
import json
import os
import sys
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))
_SEARXNG_DIR = str(SCRIPT_DIR.parent / "searxng")
if _SEARXNG_DIR not in sys.path:
    sys.path.append(_SEARXNG_DIR)

from registration import parse_allow_registration  # noqa: E402
from tunnel_secret import usable_token  # noqa: E402

REQUIRED_RUNTIME_KEYS = (
    "dbHost",
    "dbPort",
    "dbUser",
    "dbPassword",
    "jwtSecret",
    "keyEncryption",
    "keyHash",
    "smtpHost",
    "smtpPort",
    "smtpFrom",
    "smtpUsername",
    "smtpPassword",
)

# Public sample values shipped in ente's configurations/local.yaml.
# Using them would mint a new key space and leave existing libraries unreadable.
SAMPLE_KEYS = {
    "jwtSecret": "i2DecQmfGreG6q1vBj5tCokhlN41gcfS2cjOs9Po-u8=",
    "keyEncryption": "yvmG/RnzKrbCb9L3mgsmoxXr9H7i2Z4qlbT0mL3ln4w=",
    "keyHash": "KXYiG07wC7GIgvCSdg+WmyWdXDAn6XKYJtp/wkEU7x573+byBRAYtpTP0wwvi8i/4l37uicX1dVTUzwH3sLZyw==",
}


def _quote(value: object) -> str:
    return json.dumps(str(value))


def render_museum_yaml(
    *,
    runtime: dict,
    s3: dict,
    photos_bucket: str,
    admin_user_id: str,
    web_origin: str,
    allow_registration: bool,
) -> str:
    missing = [
        key
        for key in REQUIRED_RUNTIME_KEYS
        if key not in runtime or str(runtime[key]).strip() == ""
    ]
    placeholders = [
        key
        for key in REQUIRED_RUNTIME_KEYS
        if str(runtime.get(key, "")).strip() in {"REPLACE_ME", "changeme"}
    ]
    samples = [key for key, value in SAMPLE_KEYS.items() if runtime.get(key) == value]
    if missing or placeholders or samples:
        lines = [
            "ente/runtime is not ready. Fill the database, JWT, key, and SMTP "
            "values from the existing Ente library. Do not generate new JWT, "
            "encryption, or hash keys."
        ]
        if missing:
            lines.append(f"missing: {', '.join(missing)}")
        if placeholders:
            lines.append(f"placeholders: {', '.join(placeholders)}")
        if samples:
            lines.append(f"public sample keys: {', '.join(samples)}")
        raise SystemExit("\n".join(lines))

    host = str(runtime["dbHost"]).strip()
    if host in {"localhost", "127.0.0.1", "postgres"}:
        raise SystemExit(f"dbHost {host} is not the Lightsail database endpoint")
    port = str(runtime["dbPort"]).strip()
    if not port.isdigit():
        raise SystemExit("dbPort must be numeric")

    for key in ("accessKeyId", "secretAccessKey", "region", "bucket"):
        if key not in s3 or str(s3[key]).strip() == "":
            raise SystemExit(f"ente S3 secret is missing {key}")
    if s3["bucket"] != photos_bucket:
        raise SystemExit(
            f"S3 secret bucket is {s3['bucket']}, expected {photos_bucket}"
        )
    if not admin_user_id.isdigit():
        raise SystemExit("admin user id must be numeric")

    endpoint = f"s3.{s3['region']}.amazonaws.com"

    def bucket_block(name: str) -> str:
        return "\n".join(
            [
                f"  {name}:",
                f"    key: {_quote(s3['accessKeyId'])}",
                f"    secret: {_quote(s3['secretAccessKey'])}",
                f"    endpoint: {_quote(endpoint)}",
                f"    region: {_quote(s3['region'])}",
                f"    bucket: {_quote(s3['bucket'])}",
            ]
        )

    return "\n".join(
        [
            "db:",
            f"  host: {_quote(host)}",
            f"  port: {int(port)}",
            "  name: ente_db",
            "  sslmode: require",
            f"  user: {_quote(runtime['dbUser'])}",
            f"  password: {_quote(runtime['dbPassword'])}",
            "",
            "s3:",
            "  are_local_buckets: false",
            "  use_path_style_urls: false",
            bucket_block("b2-eu-cen"),
            bucket_block("wasabi-eu-central-2-v3"),
            bucket_block("scw-eu-fr-v3"),
            "",
            "jwt:",
            f"  secret: {_quote(runtime['jwtSecret'])}",
            "",
            "key:",
            f"  encryption: {_quote(runtime['keyEncryption'])}",
            f"  hash: {_quote(runtime['keyHash'])}",
            "",
            "apps:",
            f"  photos: {web_origin}",
            "",
            "smtp:",
            f"  host: {_quote(runtime['smtpHost'])}",
            f"  port: {int(runtime['smtpPort'])}",
            f"  username: {_quote(runtime['smtpUsername'])}",
            f"  password: {_quote(runtime['smtpPassword'])}",
            f"  email: {_quote(runtime['smtpFrom'])}",
            "",
            "internal:",
            f"  disable-registration: {'false' if allow_registration else 'true'}",
            "  admins:",
            f"    - {admin_user_id}",
            "",
        ]
    )


def build_deployment(
    *,
    service: str,
    image: str,
    museum_yaml_b64: str,
    port: int,
    health_path: str,
    cloudflared_image: str,
    tunnel_token: str,
    serving: str,
) -> dict:
    serving_yes = serving.strip().lower() == "yes"
    token = tunnel_token.strip()
    include_connector = usable_token(token)
    if serving_yes and not include_connector:
        raise SystemExit(
            "Refusing to remove the public endpoint until "
            "ente/cloudflare-tunnel has a tunnel token."
        )
    if include_connector and not cloudflared_image:
        raise SystemExit("cloudflared image is required when the tunnel token is set")

    containers: dict = {
        service: {
            "image": image,
            "environment": {"ENTE_MUSEUM_YAML_B64": museum_yaml_b64},
            "ports": {str(port): "HTTP"},
        }
    }
    if include_connector:
        # The image entrypoint is `cloudflared --no-autoupdate tunnel run`.
        # TUNNEL_TOKEN selects the remotely managed tunnel. Ingress is remote.
        containers["cloudflared"] = {
            "image": cloudflared_image,
            "environment": {"TUNNEL_TOKEN": token},
        }

    document: dict = {"serviceName": service, "containers": containers}
    if not serving_yes:
        document["publicEndpoint"] = {
            "containerName": service,
            "containerPort": port,
            "healthCheck": {
                "path": health_path,
                "successCodes": "200",
                "healthyThreshold": 2,
                "unhealthyThreshold": 3,
                "timeoutSeconds": 10,
                "intervalSeconds": 30,
            },
        }
    return document


def main(argv: list[str]) -> int:
    if len(argv) != 2:
        raise SystemExit("usage: render_deployment.py <output.json>")
    runtime = json.loads(os.environ["RUNTIME_JSON"])
    s3 = json.loads(os.environ["S3_JSON"])
    allow_registration = parse_allow_registration(
        os.environ.get("ENTE_ALLOW_REGISTRATION")
    )
    museum_yaml = render_museum_yaml(
        runtime=runtime,
        s3=s3,
        photos_bucket=os.environ["PHOTOS_BUCKET"],
        admin_user_id=os.environ["ADMIN_USER_ID"],
        web_origin=os.environ["WEB_ORIGIN"],
        allow_registration=allow_registration,
    )
    print(
        f"Ente registration: {'ENABLED' if allow_registration else 'DISABLED'} "
        f"(disable-registration: {'false' if allow_registration else 'true'})"
    )
    encoded = base64.b64encode(museum_yaml.encode("utf-8")).decode("ascii")
    if os.environ.get("GITHUB_ACTIONS"):
        for value in (
            runtime["dbPassword"],
            runtime["jwtSecret"],
            runtime["keyEncryption"],
            runtime["keyHash"],
            runtime["smtpPassword"],
            s3["secretAccessKey"],
            encoded,
        ):
            print(f"::add-mask::{value}")

    document = build_deployment(
        service=os.environ["SERVICE_NAME"],
        image=os.environ["IMAGE"],
        museum_yaml_b64=encoded,
        port=int(os.environ.get("ENTE_PORT", "8080")),
        health_path=os.environ.get("ENTE_HEALTH_PATH", "/ping"),
        cloudflared_image=os.environ.get("CLOUDFLARED_IMAGE", ""),
        tunnel_token=os.environ.get("TUNNEL_TOKEN", ""),
        serving=os.environ.get("ENTE_TUNNEL_SERVING", "no"),
    )
    out = Path(argv[1])
    out.write_text(json.dumps(document), encoding="utf-8")
    os.chmod(out, 0o600)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
