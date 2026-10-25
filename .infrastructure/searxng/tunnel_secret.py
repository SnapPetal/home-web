#!/usr/bin/env python3
"""Decide what to do with searxng/cloudflare-tunnel.

The deploy script and the tunnel script both import this. Nothing here
prints a token. `extract-token` writes the token to stdout for the caller
to mask; it does not log it.
"""

from __future__ import annotations

import json
import re
import sys

PLACEHOLDER = "REPLACE_ME"
TOKEN_RE = re.compile(r"[A-Za-z0-9_\-.=+/]+")
UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)
ACCOUNT_ID_RE = re.compile(r"[0-9a-fA-F]{32}")


def valid_account_id(account_id: str) -> bool:
    return ACCOUNT_ID_RE.fullmatch(account_id.strip()) is not None


def usable_token(token: str) -> bool:
    token = token.strip()
    if token == "" or token == PLACEHOLDER or len(token) < 20:
        return False
    return TOKEN_RE.fullmatch(token) is not None


def _document(
    raw: str, *, secret_name: str = "searxng/cloudflare-tunnel"
) -> dict:
    raw = raw.strip()
    if raw == "" or raw == "None":
        return {}
    try:
        document = json.loads(raw)
    except json.JSONDecodeError as error:
        raise SystemExit(f"{secret_name} is not JSON") from error
    if not isinstance(document, dict):
        raise SystemExit(f"{secret_name} is not a JSON object")
    return document


def extract_token(
    raw: str, *, secret_name: str = "searxng/cloudflare-tunnel"
) -> str:
    document = _document(raw, secret_name=secret_name)
    if not document:
        return ""
    token = str(document.get("token", "")).strip()
    if token == "" or token == PLACEHOLDER:
        return ""
    if not usable_token(token):
        raise SystemExit(f"{secret_name} token is not a tunnel token")
    return token


def tunnel_id_from_secret(
    raw: str, *, secret_name: str = "searxng/cloudflare-tunnel"
) -> str:
    document = _document(raw, secret_name=secret_name)
    tunnel_id = str(document.get("tunnelId", "")).strip()
    if tunnel_id == "" or tunnel_id == PLACEHOLDER:
        return ""
    if UUID_RE.fullmatch(tunnel_id) is None:
        raise SystemExit(f"{secret_name} tunnelId is not a UUID")
    return tunnel_id


def decide(
    current_raw: str,
    tunnel_id: str,
    token: str,
    replace: bool,
    *,
    secret_name: str = "searxng/cloudflare-tunnel",
    replace_env: str = "SEARXNG_TUNNEL_REPLACE",
) -> str:
    """Return 'write' or 'keep'. A live token for a different tunnel is kept."""
    if not usable_token(token):
        raise SystemExit("Refusing to store a token that is not a tunnel token")
    if UUID_RE.fullmatch(tunnel_id) is None:
        raise SystemExit("Tunnel id is not a UUID")
    document = _document(current_raw, secret_name=secret_name)
    current_token = str(document.get("token", "")).strip()
    current_id = str(document.get("tunnelId", "")).strip()
    if usable_token(current_token) and not replace:
        if current_id == tunnel_id:
            return "keep"
        shown = current_id if current_id and current_id != PLACEHOLDER else "unknown"
        raise SystemExit(
            f"{secret_name} already has a token for tunnel "
            f"{shown}. The Cloudflare tunnel is {tunnel_id}. "
            f"Set {replace_env}=yes to store that token."
        )
    return "write"


def select_tunnel(tunnels: object, name: str) -> dict | None:
    if not isinstance(tunnels, list):
        raise SystemExit("Cloudflare tunnel list was not a list")
    matches = []
    for tunnel in tunnels:
        if not isinstance(tunnel, dict):
            continue
        if tunnel.get("deleted_at"):
            continue
        if tunnel.get("name") != name:
            continue
        matches.append(tunnel)
    if len(matches) > 1:
        raise SystemExit(f"More than one active Cloudflare Tunnel is named {name}")
    if not matches:
        return None
    return matches[0]


def require_remote(tunnel: dict) -> None:
    source = str(tunnel.get("config_src") or "").strip()
    if source == "":
        return
    if source != "cloudflare":
        raise SystemExit(
            f"Tunnel {tunnel.get('name', '')} {tunnel.get('id', '')} has "
            f"config_src={source}. Refusing to store a token for a locally "
            "managed tunnel."
        )


def token_from_result(result: object) -> str:
    if isinstance(result, str):
        token = result.strip()
    elif isinstance(result, dict):
        token = str(result.get("token", "")).strip()
    else:
        token = ""
    if not usable_token(token):
        raise SystemExit("Cloudflare did not return a tunnel token")
    return token


def cloudflare_error(raw: str, code: int) -> str:
    """Operator-facing error. Uses Cloudflare's message strings only."""
    try:
        payload = json.loads(raw)
    except json.JSONDecodeError:
        return f"Cloudflare request failed ({code})"
    errors = payload.get("errors") if isinstance(payload, dict) else None
    parts: list[str] = []
    if isinstance(errors, list):
        for item in errors:
            if isinstance(item, dict) and item.get("message"):
                parts.append(str(item["message"]))
    detail = "; ".join(parts) if parts else "request failed"
    return f"Cloudflare request failed ({code}): {detail}"


def main(argv: list[str]) -> int:
    command = argv[1] if len(argv) > 1 else ""
    raw = sys.stdin.read()
    if command == "extract-token":
        sys.stdout.write(extract_token(raw))
        return 0
    if command == "extract-tunnel-id":
        sys.stdout.write(tunnel_id_from_secret(raw))
        return 0
    sys.stderr.write(
        "usage: tunnel_secret.py extract-token|extract-tunnel-id\n"
    )
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
