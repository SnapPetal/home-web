#!/usr/bin/env python3
"""Decide whether SearXNG still has Lightsail public domain names to clear.

``status`` reads the ``publicDomainNames`` / ``publicEndpoint`` object from
``get-container-services`` and prints ``absent``, ``endpoint-gone``,
``present``, or ``unreadable``.

``body`` writes an UpdateContainerService document that sets the
certificate's domain list to an empty array. AWS CLI 2.37.13, the CLI on
the ubuntu-24.04 runner image 20261012.334, keeps that empty array.
``{"publicDomainNames":{}}`` is also sent intact by that CLI, and Lightsail
rejects it with InvalidInputException: "must specify at least one parameter
to update".
"""

from __future__ import annotations

import json
import sys
from pathlib import Path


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


def _endpoint_gone(endpoint: object) -> bool:
    return endpoint is None or endpoint == {}


def classify(payload: object) -> str:
    if payload is None:
        return "absent"
    if not isinstance(payload, dict):
        return "unreadable"
    if "publicDomainNames" in payload or "publicEndpoint" in payload:
        names = domain_status(payload.get("publicDomainNames"))
        if names == "unreadable":
            return "unreadable"
        if names == "absent":
            return "absent"
        if _endpoint_gone(payload.get("publicEndpoint")):
            return "endpoint-gone"
        return "present"
    return domain_status(payload)


def update_document(service: str, certificate: str) -> dict:
    if not service or any(ch.isspace() for ch in service):
        raise SystemExit("container service name is empty")
    if not certificate or any(ch.isspace() for ch in certificate):
        raise SystemExit("certificate name is empty")
    return {
        "serviceName": service,
        "publicDomainNames": {certificate: []},
    }


def main(argv: list[str]) -> int:
    if len(argv) == 3 and argv[1] == "status":
        raw = Path(argv[2]).read_text(encoding="utf-8")
        if not raw.strip():
            sys.stdout.write("unreadable\n")
            return 0
        try:
            payload = json.loads(raw)
        except json.JSONDecodeError:
            sys.stdout.write("unreadable\n")
            return 0
        sys.stdout.write(classify(payload) + "\n")
        return 0
    if len(argv) == 5 and argv[1] == "body":
        document = update_document(argv[3], argv[4])
        Path(argv[2]).write_text(json.dumps(document), encoding="utf-8")
        return 0
    raise SystemExit(
        "usage: clear_public_domains.py status <state.json>"
        " | body <out.json> <service> <certificate>"
    )


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
