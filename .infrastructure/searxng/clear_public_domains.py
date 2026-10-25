#!/usr/bin/env python3
"""Clear Lightsail container-service public domain names.

The AWS CLI and botocore both drop an empty map before signing, so
``{"serviceName": "...", "publicDomainNames": {}}`` reaches the service as
a request with no update field and Lightsail returns InvalidInputException:
"must specify at least one parameter to update". The service does accept an
empty publicDomainNames object. This script signs that body itself.

``status`` prints ``present``, ``absent``, or ``unreadable``. ``clear``
sends the update. A second clear is not required: the deploy skips ``clear``
when status is ``absent``.
"""

from __future__ import annotations

import datetime
import hashlib
import hmac
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

SERVICE = "lightsail"
TARGET = "Lightsail_20161128.UpdateContainerService"
ALGORITHM = "AWS4-HMAC-SHA256"


def domain_status(payload: object) -> str:
    if payload is None:
        return "absent"
    if not isinstance(payload, dict):
        return "unreadable"
    for value in payload.values():
        if isinstance(value, str) and value.strip():
            return "present"
        if isinstance(value, list) and any(str(item).strip() for item in value):
            return "present"
    return "absent"


def update_body(service: str) -> bytes:
    if not service or any(ch.isspace() for ch in service):
        raise SystemExit("container service name is empty")
    return json.dumps(
        {"publicDomainNames": {}, "serviceName": service},
        separators=(",", ":"),
        sort_keys=True,
    ).encode("utf-8")


def _canonical_headers(headers: dict[str, str]) -> tuple[str, str]:
    pairs = sorted((name.lower().strip(), " ".join(value.strip().split())) for name, value in headers.items())
    canonical = "".join(f"{name}:{value}\n" for name, value in pairs)
    signed = ";".join(name for name, _value in pairs)
    return canonical, signed


def authorization_header(
    *,
    method: str,
    path: str,
    query: str,
    headers: dict[str, str],
    body: bytes,
    region: str,
    service: str,
    access_key: str,
    secret_key: str,
    amz_date: str,
) -> str:
    """Return the SigV4 Authorization header value for this request."""
    canonical_headers, signed_headers = _canonical_headers(headers)
    payload_hash = hashlib.sha256(body).hexdigest()
    canonical = "\n".join(
        [
            method,
            path,
            query,
            canonical_headers,
            signed_headers,
            payload_hash,
        ]
    )
    date_stamp = amz_date[:8]
    scope = f"{date_stamp}/{region}/{service}/aws4_request"
    string_to_sign = "\n".join(
        [
            ALGORITHM,
            amz_date,
            scope,
            hashlib.sha256(canonical.encode("utf-8")).hexdigest(),
        ]
    )
    key = ("AWS4" + secret_key).encode("utf-8")
    for part in (date_stamp, region, service, "aws4_request"):
        key = hmac.new(key, part.encode("utf-8"), hashlib.sha256).digest()
    signature = hmac.new(key, string_to_sign.encode("utf-8"), hashlib.sha256).hexdigest()
    return (
        f"{ALGORITHM} Credential={access_key}/{scope}, "
        f"SignedHeaders={signed_headers}, Signature={signature}"
    )


def _credentials() -> tuple[str, str, str]:
    access_key = os.environ.get("AWS_ACCESS_KEY_ID", "").strip()
    secret_key = os.environ.get("AWS_SECRET_ACCESS_KEY", "").strip()
    token = os.environ.get("AWS_SESSION_TOKEN", "").strip()
    if access_key and secret_key:
        return access_key, secret_key, token
    raise SystemExit("AWS credentials are not in the environment")


def clear_public_domains(service: str, region: str) -> None:
    access_key, secret_key, token = _credentials()
    body = update_body(service)
    amz_date = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    host = f"lightsail.{region}.amazonaws.com"
    headers = {
        "content-type": "application/x-amz-json-1.1",
        "host": host,
        "x-amz-date": amz_date,
        "x-amz-target": TARGET,
    }
    if token:
        headers["x-amz-security-token"] = token
    authorization = authorization_header(
        method="POST",
        path="/",
        query="",
        headers=headers,
        body=body,
        region=region,
        service=SERVICE,
        access_key=access_key,
        secret_key=secret_key,
        amz_date=amz_date,
    )
    request = urllib.request.Request(
        f"https://{host}/",
        data=body,
        method="POST",
    )
    for name, value in headers.items():
        if name == "host":
            continue
        request.add_header(name, value)
    request.add_header("Authorization", authorization)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            status = response.status
            raw = response.read()
    except urllib.error.HTTPError as error:
        detail = error.read().decode("utf-8", "replace")
        raise SystemExit(
            f"UpdateContainerService failed ({error.code}): {detail}"
        ) from None
    if status != 200:
        raise SystemExit(
            f"UpdateContainerService failed ({status}): {raw.decode('utf-8', 'replace')}"
        )


def main(argv: list[str]) -> int:
    if len(argv) >= 2 and argv[1] == "status":
        if len(argv) != 3:
            raise SystemExit("usage: clear_public_domains.py status <names.json>")
        raw = Path(argv[2]).read_text(encoding="utf-8")
        if not raw.strip():
            sys.stdout.write("unreadable\n")
            return 0
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            sys.stdout.write("unreadable\n")
            return 0
        sys.stdout.write(domain_status(payload) + "\n")
        return 0
    if len(argv) == 4 and argv[1] == "clear":
        clear_public_domains(argv[2], argv[3])
        return 0
    raise SystemExit(
        "usage: clear_public_domains.py status <names.json> | clear <service> <region>"
    )


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
