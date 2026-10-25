#!/usr/bin/env python3
"""Create remotely managed Cloudflare Tunnel homeassistant and store its token.

Idempotent. A second run reuses the tunnel named homeassistant, keeps a
token that is already stored for that tunnel id, and writes the remote
ingress again. It does not create or change DNS records.

Requires CLOUDFLARE_API_TOKEN (Account / Cloudflare Tunnel / Edit),
CLOUDFLARE_ACCOUNT_ID, and AWS credentials that can read and put
homeassistant/cloudflare-tunnel in us-east-1.

The request flow matches searxng/create_tunnel.py. The decision helper is
shared. This file does not call the Cloudflare DNS API.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "searxng"))

from tunnel_secret import (  # noqa: E402
    UUID_RE,
    cloudflare_error,
    decide,
    require_remote,
    select_tunnel,
    token_from_result,
    valid_account_id,
)

TUNNEL_NAME = "homeassistant"
HOSTNAME = "ha.thonbecker.biz"
ORIGIN = "http://localhost:8123"
SECRET_ID = "homeassistant/cloudflare-tunnel"
REPLACE_ENV = "HOMEASSISTANT_TUNNEL_REPLACE"
DEFAULT_REGION = "us-east-1"
API = "https://api.cloudflare.com/client/v4"


def ingress_body() -> dict:
    return {
        "config": {
            "ingress": [
                {"hostname": HOSTNAME, "service": ORIGIN},
                {"service": "http_status:404"},
            ]
        }
    }


def mask(value: str) -> None:
    if os.environ.get("GITHUB_ACTIONS") and value:
        print(f"::add-mask::{value}", flush=True)


def cf_request(method: str, path: str, body: dict | None, api_token: str) -> object:
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(API + path, data=data, method=method)
    request.add_header("Authorization", f"Bearer {api_token}")
    request.add_header("Accept", "application/json")
    request.add_header("Content-Type", "application/json")
    request.add_header("User-Agent", "homeweb-homeassistant-tunnel")
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            payload = json.load(response)
    except urllib.error.HTTPError as error:
        raw = error.read().decode("utf-8", "replace")
        raise SystemExit(cloudflare_error(raw, error.code)) from None
    if not isinstance(payload, dict) or not payload.get("success"):
        raise SystemExit(cloudflare_error(json.dumps(payload), 0))
    return payload.get("result")


def list_tunnels(account_id: str, api_token: str) -> list:
    found: list = []
    page = 1
    while page <= 20:
        result = cf_request(
            "GET",
            (
                f"/accounts/{account_id}/cfd_tunnel"
                f"?is_deleted=false&per_page=50&page={page}"
            ),
            None,
            api_token,
        )
        if result is None:
            break
        if not isinstance(result, list):
            raise SystemExit("Cloudflare tunnel list was not a list")
        if not result:
            break
        found.extend(result)
        if len(result) < 50:
            break
        page += 1
    return found


def aws(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["aws", *args],
        check=False,
        capture_output=True,
        text=True,
    )


def sys_stderr(text: str) -> None:
    if text:
        sys.stderr.write(text if text.endswith("\n") else text + "\n")


def read_secret(secret_id: str, region: str) -> str:
    result = aws(
        "secretsmanager",
        "get-secret-value",
        "--secret-id",
        secret_id,
        "--region",
        region,
        "--query",
        "SecretString",
        "--output",
        "text",
    )
    if result.returncode != 0:
        error = result.stderr or ""
        if "ResourceNotFoundException" in error:
            raise SystemExit(
                f"{secret_id} does not exist. Deploy homeassistant-stack before creating the tunnel."
            )
        sys_stderr(error)
        raise SystemExit(f"Could not read {secret_id}")
    return result.stdout.strip()


def write_secret(secret_id: str, region: str, token: str, tunnel_id: str) -> None:
    payload = json.dumps({"token": token, "tunnelId": tunnel_id})
    fd, path = tempfile.mkstemp(prefix="homeassistant-tunnel-", suffix=".json")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        result = aws(
            "secretsmanager",
            "put-secret-value",
            "--secret-id",
            secret_id,
            "--region",
            region,
            "--secret-string",
            f"file://{path}",
        )
        if result.returncode != 0:
            sys_stderr(result.stderr)
            raise SystemExit(f"Could not store the token in {secret_id}")
    finally:
        shred = subprocess.run(["shred", "-u", path], check=False)
        if shred.returncode != 0 and os.path.exists(path):
            os.remove(path)


def main() -> int:
    api_token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account_id = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    mask(api_token)
    if not api_token or not account_id:
        raise SystemExit(
            "CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID are required. "
            "Set them on the production GitHub environment, or export them "
            "for a local run."
        )
    if api_token == "REPLACE_ME" or len(api_token) < 20:
        raise SystemExit("CLOUDFLARE_API_TOKEN is not a token")
    if not valid_account_id(account_id):
        raise SystemExit("CLOUDFLARE_ACCOUNT_ID is not a Cloudflare account id")
    region = (
        os.environ.get("AWS_REGION")
        or os.environ.get("AWS_DEFAULT_REGION")
        or DEFAULT_REGION
    )
    replace = os.environ.get(REPLACE_ENV, "").strip().lower() in {
        "1",
        "true",
        "yes",
    }

    tunnels = list_tunnels(account_id, api_token)
    selected = select_tunnel(tunnels, TUNNEL_NAME)
    if selected is None:
        print(f"Creating remotely managed Cloudflare Tunnel {TUNNEL_NAME}")
        created = cf_request(
            "POST",
            f"/accounts/{account_id}/cfd_tunnel",
            {"name": TUNNEL_NAME, "config_src": "cloudflare"},
            api_token,
        )
        if not isinstance(created, dict) or not created.get("id"):
            raise SystemExit("Cloudflare did not return a tunnel id")
        tunnel_id = str(created["id"])
    else:
        tunnel_id = str(selected.get("id") or "")
        print(f"Reusing Cloudflare Tunnel {TUNNEL_NAME} {tunnel_id}")
    if UUID_RE.fullmatch(tunnel_id) is None:
        raise SystemExit("Cloudflare tunnel id is not a UUID")

    detail = cf_request(
        "GET",
        f"/accounts/{account_id}/cfd_tunnel/{tunnel_id}",
        None,
        api_token,
    )
    if not isinstance(detail, dict):
        raise SystemExit("Cloudflare did not return the tunnel")
    require_remote(detail)

    token = token_from_result(
        cf_request(
            "GET",
            f"/accounts/{account_id}/cfd_tunnel/{tunnel_id}/token",
            None,
            api_token,
        )
    )
    mask(token)

    cf_request(
        "PUT",
        f"/accounts/{account_id}/cfd_tunnel/{tunnel_id}/configurations",
        ingress_body(),
        api_token,
    )
    print(f"Ingress {HOSTNAME} -> {ORIGIN}")

    current = read_secret(SECRET_ID, region)
    action = decide(
        current,
        tunnel_id,
        token,
        replace,
        secret_name=SECRET_ID,
        replace_env=REPLACE_ENV,
    )
    if action == "write":
        write_secret(SECRET_ID, region, token, tunnel_id)
        print(f"Stored the tunnel token in {SECRET_ID}")
    else:
        print(f"Token already stored in {SECRET_ID}")
    print("DNS was not changed.")
    print(f"Proxied CNAME for {HOSTNAME}: {tunnel_id}.cfargotunnel.com")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
