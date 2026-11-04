#!/usr/bin/env python3
"""Write the Lightsail container deployment for searxng.

The tunnel token and SEARXNG_SECRET are read from the environment and
written only to the output file. This script does not print them.
"""

from __future__ import annotations

import json
import os
import re
import sys
from pathlib import Path

from tunnel_secret import usable_token

VERSION_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+")


def cloudflared_pin(text: str) -> tuple[str, str]:
    """Return the image reference and the stable version tag."""
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped.startswith("FROM "):
            continue
        parts = stripped.split()
        if len(parts) < 2:
            break
        reference = parts[1]
        prefix = "cloudflare/cloudflared:"
        if not reference.startswith(prefix) or "@sha256:" not in reference:
            raise SystemExit(
                "cloudflared Dockerfile must pin "
                "cloudflare/cloudflared:<version>@sha256:<digest>"
            )
        version = reference[len(prefix) :].split("@", 1)[0]
        if VERSION_RE.fullmatch(version) is None:
            raise SystemExit(
                f"cloudflared tag {version} is not a stable numeric version"
            )
        return reference, version
    raise SystemExit("cloudflared Dockerfile has no FROM line")


def build_deployment(
    *,
    service: str,
    image: str,
    secret: str,
    domain: str,
    port: int,
    health_path: str,
    cloudflared_image: str,
    tunnel_token: str,
    serving: str,
    valkey_image: str,
) -> dict:
    serving_yes = serving.strip().lower() == "yes"
    token = tunnel_token.strip()
    include_connector = usable_token(token)
    if serving_yes and not include_connector:
        raise SystemExit(
            "Refusing to remove the public endpoint until "
            "searxng/cloudflare-tunnel has a tunnel token."
        )
    if include_connector and not cloudflared_image:
        raise SystemExit(
            "cloudflared image is required when the tunnel token is set"
        )
    if not serving_yes or not include_connector:
        raise SystemExit("Limiter deployment requires the serving Cloudflare tunnel; no public origin is permitted.")
    if not valkey_image:
        raise SystemExit("Private Valkey image is required")
    containers: dict = {
        service: {
            "image": image,
            "environment": {
                "SEARXNG_SETTINGS_PATH": "/opt/searxng/settings.yml",
                "SEARXNG_BASE_URL": f"https://{domain}/",
                "SEARXNG_SECRET": secret,
                "SEARXNG_LIMITER": "true",
                "SEARXNG_IMAGE_PROXY": "true",
            },

        }
    }
    containers["valkey"] = {"image": valkey_image}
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
                "unhealthyThreshold": 2,
                "timeoutSeconds": 5,
                "intervalSeconds": 30,
            },
        }
    return document


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "cloudflared-pin":
        if len(argv) != 3:
            raise SystemExit("usage: render_deployment.py cloudflared-pin <Dockerfile>")
        reference, version = cloudflared_pin(Path(argv[2]).read_text(encoding="utf-8"))
        sys.stdout.write(reference + "\n" + version + "\n")
        return 0
    if len(argv) != 2:
        raise SystemExit("usage: render_deployment.py <output.json>")
    document = build_deployment(
        service=os.environ["SERVICE_NAME"],
        image=os.environ["IMAGE"],
        secret=os.environ["SECRET"],
        domain=os.environ["DOMAIN_NAME"],
        port=int(os.environ.get("SEARXNG_PORT", "8080")),
        health_path=os.environ.get("SEARXNG_HEALTH_PATH", "/healthz"),
        cloudflared_image=os.environ.get("CLOUDFLARED_IMAGE", ""),
        tunnel_token=os.environ.get("TUNNEL_TOKEN", ""),
        serving=os.environ.get("SEARXNG_TUNNEL_SERVING", "no"),
        valkey_image=os.environ["VALKEY_IMAGE"],
    )
    path = Path(argv[1])
    path.write_text(json.dumps(document), encoding="utf-8")
    os.chmod(path, 0o600)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

