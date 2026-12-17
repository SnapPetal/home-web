"""Helpers for reading and toggling Ente museum registration settings."""

from __future__ import annotations

import base64
import copy
import json
import re
import sys
from typing import Any

_TRUTHY = {"true", "yes", "on", "1"}
_FALSY = {"false", "no", "off", "0"}
_DISABLE_REG_RE = re.compile(r"^(\s+disable-registration:\s*)(true|false)(\s*)$")
_TOP_LEVEL_KEY_RE = re.compile(r"^[A-Za-z0-9_-]+:")


def parse_allow_registration(raw: str | None) -> bool:
    """Parse an allow-registration flag. Defaults to False (disabled)."""
    if raw is None:
        return False
    value = raw.strip().lower()
    if value == "":
        return False
    if value in _TRUTHY:
        return True
    if value in _FALSY:
        return False
    raise ValueError(
        f"invalid allow-registration value {raw!r}; expected true/false/on/off"
    )


def _find_internal_block(lines: list[str]) -> tuple[int, int]:
    """Return (start_index, end_index) of the top-level `internal:` block."""
    start = -1
    for idx, line in enumerate(lines):
        if line.rstrip() == "internal:":
            if start != -1:
                raise ValueError("multiple top-level internal: blocks in museum.yaml")
            start = idx
    if start == -1:
        raise ValueError("museum.yaml is missing top-level internal: block")

    end = len(lines)
    for idx in range(start + 1, len(lines)):
        line = lines[idx]
        if line.strip() == "" or line.lstrip().startswith("#"):
            continue
        if _TOP_LEVEL_KEY_RE.match(line):
            end = idx
            break
    return start, end


def read_disable_registration(museum_yaml: str) -> bool:
    """Read `internal.disable-registration` from a rendered museum.yaml."""
    lines = museum_yaml.splitlines()
    start, end = _find_internal_block(lines)
    matches = []
    for idx in range(start + 1, end):
        match = _DISABLE_REG_RE.match(lines[idx])
        if match:
            matches.append(match.group(2))
    if not matches:
        raise ValueError("museum.yaml internal block is missing disable-registration")
    if len(matches) > 1:
        raise ValueError("museum.yaml internal block has multiple disable-registration entries")
    return matches[0] == "true"


def set_disable_registration(museum_yaml: str, disable: bool) -> str:
    """Return museum.yaml with only `internal.disable-registration` updated."""
    trailing_newline = museum_yaml.endswith("\n")
    lines = museum_yaml.splitlines()
    start, end = _find_internal_block(lines)
    rendered_bool = "true" if disable else "false"

    match_indices = [
        idx for idx in range(start + 1, end) if _DISABLE_REG_RE.match(lines[idx])
    ]
    if len(match_indices) > 1:
        raise ValueError("museum.yaml internal block has multiple disable-registration entries")

    updated = list(lines)
    if len(match_indices) == 1:
        idx = match_indices[0]
        match = _DISABLE_REG_RE.match(lines[idx])
        assert match is not None
        updated[idx] = f"{match.group(1)}{rendered_bool}{match.group(3)}"
    else:
        updated.insert(start + 1, f"  disable-registration: {rendered_bool}")

    result = "\n".join(updated)
    if trailing_newline:
        result += "\n"
    return result


def _sanitize_container(container: dict[str, Any]) -> dict[str, Any]:
    cleaned: dict[str, Any] = {
        "image": container["image"],
        "environment": dict(container.get("environment") or {}),
    }
    ports = container.get("ports")
    if ports:
        cleaned["ports"] = dict(ports)
    command = container.get("command")
    if command:
        cleaned["command"] = list(command)
    return cleaned


def _sanitize_public_endpoint(endpoint: dict[str, Any] | None) -> dict[str, Any] | None:
    if not endpoint:
        return None
    cleaned: dict[str, Any] = {
        "containerName": endpoint["containerName"],
        "containerPort": int(endpoint["containerPort"]),
    }
    health_check = endpoint.get("healthCheck")
    if health_check:
        cleaned["healthCheck"] = copy.deepcopy(health_check)
    return cleaned


def inspect_service_registration(service: dict[str, Any], service_name: str) -> dict[str, Any]:
    """Return non-secret registration status metadata from a Lightsail service."""
    deployment = service.get("currentDeployment") or {}
    containers = deployment.get("containers") or {}
    if service_name not in containers:
        raise ValueError(f"currentDeployment has no container named {service_name!r}")
    env = containers[service_name].get("environment") or {}
    encoded = env.get("ENTE_MUSEUM_YAML_B64")
    if not encoded:
        raise ValueError(f"container {service_name!r} is missing ENTE_MUSEUM_YAML_B64")
    museum_yaml = base64.b64decode(encoded).decode("utf-8")
    disabled = read_disable_registration(museum_yaml)
    return {
        "serviceState": service.get("state", "UNKNOWN"),
        "deploymentState": deployment.get("state", "UNKNOWN"),
        "deploymentVersion": deployment.get("version"),
        "image": containers[service_name].get("image", ""),
        "registrationEnabled": not disabled,
        "disableRegistration": disabled,
    }


def build_toggled_deployment(
    service: dict[str, Any],
    service_name: str,
    allow_registration: bool,
) -> tuple[dict[str, Any], bool]:
    """Build a CreateContainerServiceDeployment payload toggling registration.

    Returns (payload, changed). Preserves the live image, ports, publicEndpoint,
    and every non-registration line in museum.yaml verbatim.
    """
    deployment = service.get("currentDeployment") or {}
    containers_raw = deployment.get("containers") or {}
    if service_name not in containers_raw:
        raise ValueError(f"currentDeployment has no container named {service_name!r}")

    containers: dict[str, dict[str, Any]] = {}
    for name, cfg in containers_raw.items():
        containers[name] = _sanitize_container(cfg)

    env = containers[service_name]["environment"]
    encoded = env.get("ENTE_MUSEUM_YAML_B64")
    if not encoded:
        raise ValueError(f"container {service_name!r} is missing ENTE_MUSEUM_YAML_B64")

    museum_yaml = base64.b64decode(encoded).decode("utf-8")
    current_disabled = read_disable_registration(museum_yaml)
    target_disabled = not allow_registration
    changed = current_disabled != target_disabled

    updated_yaml = set_disable_registration(museum_yaml, disable=target_disabled)
    env["ENTE_MUSEUM_YAML_B64"] = base64.b64encode(updated_yaml.encode("utf-8")).decode(
        "ascii"
    )

    payload: dict[str, Any] = {
        "serviceName": service_name,
        "containers": containers,
    }
    endpoint = _sanitize_public_endpoint(deployment.get("publicEndpoint"))
    if endpoint is not None:
        payload["publicEndpoint"] = endpoint

    return payload, changed


def _main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(
            "usage: registration.py <status|render> <service-json-path> [service-name] [on|off] [out-path]",
            file=sys.stderr,
        )
        return 2

    command = argv[1]
    service_path = argv[2]
    with open(service_path, encoding="utf-8") as handle:
        raw = json.load(handle)
    services = raw.get("containerServices")
    service = services[0] if isinstance(services, list) and services else raw

    if command == "status":
        service_name = argv[3] if len(argv) > 3 else "ente"
        info = inspect_service_registration(service, service_name)
        print(json.dumps(info, indent=2))
        return 0

    if command == "render":
        if len(argv) != 6:
            print(
                "usage: registration.py render <service-json-path> <service-name> <on|off> <out-path>",
                file=sys.stderr,
            )
            return 2
        service_name, mode, out_path = argv[3], argv[4], argv[5]
        allow = parse_allow_registration(mode)
        payload, changed = build_toggled_deployment(service, service_name, allow)
        with open(out_path, "w", encoding="utf-8") as handle:
            json.dump(payload, handle)
        print("changed" if changed else "unchanged")
        return 0

    print(f"unknown command: {command}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(_main(sys.argv))
