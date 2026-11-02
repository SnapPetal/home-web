#!/usr/bin/env python3
"""Remove two unused keys from the live personal-web/runtime secret.

GenerateSecretString republishes the whole JSON when SecretStringTemplate
changes, including dbPassword, originCert, and originKey. Those two
Nextcloud keys stay in the template so CloudFormation does not publish a
new version. This script copies the current JSON and writes it back
without nextcloudUsername and nextcloudAppPassword.

It calls GetSecretValue and PutSecretValue on personal-web/runtime only.
It does not call RotateSecret or UpdateSecret. A second run finds the keys
already gone and does not write.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import time
from typing import Any

ACCOUNT_ID = "664759038511"
REGION = "us-east-1"
SECRET_NAME = "personal-web/runtime"
DROP_KEYS = ("nextcloudUsername", "nextcloudAppPassword")


def drop_keys(secret: dict[str, Any]) -> dict[str, Any] | None:
    """Return a copy without the Nextcloud keys, or None when they are absent.

    Every other key keeps the same value object. No key is added.
    """
    if not isinstance(secret, dict):
        raise TypeError("secret JSON must be an object")
    present = [key for key in DROP_KEYS if key in secret]
    if not present:
        return None
    updated = {
        key: value for key, value in secret.items() if key not in DROP_KEYS
    }
    assert_same_values(secret, updated)
    return updated


def assert_same_values(before: dict[str, Any], after: dict[str, Any]) -> None:
    """Fail unless after is before minus the Nextcloud keys, values unchanged."""
    if not isinstance(after, dict):
        raise RuntimeError("secret JSON must stay an object")
    dropped = [key for key in DROP_KEYS if key in before]
    if set(after) != set(before) - set(dropped):
        raise RuntimeError("refusing to add or remove any other secret key")
    for key, value in after.items():
        if before[key] != value:
            raise RuntimeError(f"refusing to change the value of {key}")


def encode_secret(value: dict[str, Any]) -> str:
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if json.loads(encoded) != value:
        raise RuntimeError("refusing to write JSON that does not round-trip")
    return encoded


def aws(argv: list[str]) -> dict[str, Any]:
    command = ["aws", "--region", REGION, "--output", "json", *argv]
    last_error = ""
    for attempt in range(1, 6):
        proc = subprocess.run(
            command,
            check=False,
            text=True,
            capture_output=True,
        )
        if proc.returncode == 0:
            text = proc.stdout.strip()
            if not text:
                return {}
            parsed = json.loads(text)
            if not isinstance(parsed, dict):
                raise RuntimeError(f"{argv[0]} did not return a JSON object")
            return parsed
        last_error = (proc.stderr or proc.stdout).strip()
        if "Throttl" in last_error and attempt < 5:
            time.sleep(2 * attempt)
            continue
        raise RuntimeError(last_error or f"{argv[0]} failed")
    raise RuntimeError(last_error)


def require_account() -> None:
    identity = aws(["sts", "get-caller-identity"])
    account = str(identity.get("Account") or "")
    if account != ACCOUNT_ID:
        raise RuntimeError(
            f"refusing to edit secrets in account {account or 'unknown'}"
        )


def secret_is_personal_web_runtime(name: str, arn: str) -> bool:
    prefix = f"arn:aws:secretsmanager:{REGION}:{ACCOUNT_ID}:secret:{SECRET_NAME}-"
    return name == SECRET_NAME and arn.startswith(prefix)


def read_secret() -> tuple[str, str]:
    body = aws(
        ["secretsmanager", "get-secret-value", "--secret-id", SECRET_NAME]
    )
    name = str(body.get("Name") or "")
    arn = str(body.get("ARN") or "")
    if not secret_is_personal_web_runtime(name, arn):
        raise RuntimeError(f"refusing to edit secret {name or 'unknown'}")
    if "SecretString" not in body or not isinstance(body["SecretString"], str):
        raise RuntimeError("personal-web/runtime has no SecretString")
    return body["SecretString"], str(body.get("VersionId") or "")


def write_secret(secret_string: str) -> str:
    payload = json.dumps({"SecretId": SECRET_NAME, "SecretString": secret_string})
    fd, path = tempfile.mkstemp(prefix="pw-runtime-", suffix=".json")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
        os.chmod(path, 0o600)
        body = aws(
            [
                "secretsmanager",
                "put-secret-value",
                "--cli-input-json",
                f"file://{path}",
            ]
        )
    finally:
        try:
            os.remove(path)
        except OSError:
            pass
    version = str(body.get("VersionId") or "")
    name = str(body.get("Name") or "")
    arn = str(body.get("ARN") or "")
    if name and not secret_is_personal_web_runtime(name, arn):
        raise RuntimeError(f"put-secret-value returned secret {name}")
    return version


def main() -> int:
    if SECRET_NAME != "personal-web/runtime":
        raise RuntimeError(
            "refusing to edit any secret other than personal-web/runtime"
        )
    if set(DROP_KEYS) != {"nextcloudUsername", "nextcloudAppPassword"}:
        raise RuntimeError("refusing to drop any other secret keys")
    require_account()
    raw, _version = read_secret()
    try:
        current = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError("personal-web/runtime SecretString is not JSON") from exc
    updated = drop_keys(current)
    if updated is None:
        print(
            "personal-web/runtime has no nextcloudUsername or nextcloudAppPassword"
        )
        return 0
    encoded = encode_secret(updated)
    version = write_secret(encoded)
    try:
        confirmed_raw, _confirmed_version = read_secret()
        confirmed = json.loads(confirmed_raw)
        assert_same_values(current, confirmed)
    except Exception as exc:
        try:
            write_secret(raw)
        except Exception as restore_error:
            raise RuntimeError(
                "live secret did not match and restoring the previous JSON failed: "
                + str(restore_error)
            ) from exc
        raise
    print(
        "personal-web/runtime version "
        + version
        + " drops nextcloudUsername and nextcloudAppPassword"
    )
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        sys.stderr.write(f"{exc}\n")
        sys.exit(1)
