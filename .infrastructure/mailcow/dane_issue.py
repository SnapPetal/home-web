#!/usr/bin/env python3
"""Issue a Mailcow certificate for a staged key without installing it."""

import argparse
import json
import os
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

from dane_candidate import validate_candidate
from dane_stage import create_candidate
from dane_verify import VerificationError

IMAGE = (
    "certbot/dns-cloudflare@sha256:"
    "6d5e1e84f687ce81786c97cbeccb9dda94d86bbb29a81dbb85527bd68008d77d"
)


READER_KEY_ID_PATH = Path("/etc/mailcow/reader-access-key-id")
READER_SECRET_KEY_PATH = Path("/etc/mailcow/reader-secret-access-key")


def command(args, timeout=30):
    return subprocess.run(args, capture_output=True, text=True, timeout=timeout, check=True).stdout


def _read_private_bytes(path, label):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise VerificationError(f"{label} must be private and owned by the current user")
        with os.fdopen(fd, "rb") as file:
            fd = None
            data = file.read(65537)
        if len(data) > 65536:
            raise VerificationError(f"{label} is too large")
        return data
    finally:
        if fd is not None:
            os.close(fd)


def _read_reader_credentials():
    if "AWS_ACCESS_KEY_ID" in os.environ or "AWS_SECRET_ACCESS_KEY" in os.environ:
        return None
    if not READER_KEY_ID_PATH.exists() and not READER_SECRET_KEY_PATH.exists():
        return None
    if not READER_KEY_ID_PATH.exists() or not READER_SECRET_KEY_PATH.exists():
        raise VerificationError("Mailcow AWS reader credentials are incomplete")
    try:
        key_id = _read_private_bytes(READER_KEY_ID_PATH, "Mailcow AWS reader key file").decode("utf-8").strip()
        secret = _read_private_bytes(READER_SECRET_KEY_PATH, "Mailcow AWS reader secret file").decode("utf-8").strip()
    except UnicodeDecodeError as error:
        raise VerificationError("Mailcow AWS reader credentials are not valid UTF-8") from error
    if not key_id or not secret or any(c.isspace() for c in key_id) or any(c.isspace() for c in secret):
        raise VerificationError("Mailcow AWS reader credentials are empty or invalid")
    return key_id, secret


def read_token(token_file):
    if token_file is None:
        creds = _read_reader_credentials()
        saved = {}
        try:
            if creds is not None:
                for key, value in (
                    ("AWS_ACCESS_KEY_ID", creds[0]),
                    ("AWS_SECRET_ACCESS_KEY", creds[1]),
                    ("AWS_DEFAULT_REGION", os.environ.get("AWS_DEFAULT_REGION", "us-east-1")),
                ):
                    saved[key] = os.environ.get(key)
                    os.environ[key] = value
            secret_text = command([
                "aws", "secretsmanager", "get-secret-value", "--region", "us-east-1",
                "--secret-id", "mailcow/dane-cloudflare-dns", "--query", "SecretString",
                "--output", "text",
            ])
        finally:
            for key, previous in saved.items():
                if previous is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = previous
    else:
        secret_text = _read_private_bytes(token_file, "Cloudflare token file")
    try:
        token = json.loads(secret_text)["token"]
    except (ValueError, KeyError, TypeError) as error:
        raise VerificationError("Cloudflare secret is not valid token JSON") from error
    if not isinstance(token, str) or not token or any(c.isspace() for c in token) or token == "REPLACE_ME":
        raise VerificationError("Cloudflare token is missing or invalid")
    return token


def save_failure_log(path, error, token):
    path = Path(path)
    parent = path.parent
    info = parent.lstat()
    if (not path.is_absolute() or not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.geteuid() or info.st_mode & 0o077):
        raise VerificationError("issuance failure log must be in a private owned directory")
    parts = []
    for output in (error.stdout, error.stderr):
        if isinstance(output, bytes):
            output = output.decode("utf-8", errors="replace")
        if output:
            parts.append(output.replace(token, "[redacted]"))
    content = "\n".join(parts)[-1024 * 1024:]
    fd, temporary = tempfile.mkstemp(prefix=".issuance-error-", dir=parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(content or f"{type(error).__name__}: no diagnostic output\n")
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
        directory_fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def issue(directory, ca_file, reuse_key=None, production=False, container_label=None,
          token_file=None, failure_log=None):
    directory = Path(directory)
    if not directory.is_absolute():
        raise VerificationError("candidate directory must be absolute")
    if production:
        if ca_file is not None:
            raise VerificationError("production issuance must use the system trust store")
    elif ca_file is None or not ca_file.is_file():
        raise VerificationError("staging CA file is missing")

    token = read_token(token_file)

    if reuse_key is None:
        create_candidate(directory)
    else:
        create_candidate(directory, reuse_key)
    credential = directory / "credentials.ini"
    container = None
    try:
        fd = os.open(credential, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write("dns_cloudflare_api_token = " + token + "\n")
        options = [
            "docker", "create", "--user", f"{os.getuid()}:{os.getgid()}",
            "--mount", f"type=bind,src={directory},dst=/work",
        ]
        if container_label is not None:
            options.extend(["--label", container_label])
        options.extend([IMAGE, "certonly"])
        if not production:
            options.append("--staging")
        options.extend([
            "--non-interactive", "--agree-tos",
            "--email", "thon.becker@gmail.com", "--dns-cloudflare",
            "--dns-cloudflare-credentials", "/work/credentials.ini",
            "--dns-cloudflare-propagation-seconds", "120",
            "--config-dir", "/work/config", "--work-dir", "/work/work",
            "--logs-dir", "/work/logs", "--csr", "/work/request.pem",
            "--cert-path", "/work/cert.pem", "--chain-path", "/work/chain.pem",
            "--fullchain-path", "/work/fullchain.pem",
        ])
        container = command(options).strip()
        if not container:
            raise VerificationError("Docker did not return a container ID")
        try:
            command(["docker", "start", "-a", container], timeout=600)
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            if failure_log is None:
                raise
            save_failure_log(failure_log, error, token)
            raise VerificationError(
                f"certificate issuance failed; inspect private log {failure_log}"
            ) from error
        digest = validate_candidate(
            directory / "cert.pem", directory / "key.pem",
            directory / "chain.pem", ca_file,
        )
    finally:
        try:
            if container:
                command(["docker", "rm", "-f", container])
        finally:
            credential.unlink(missing_ok=True)
    return digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="new absolute private directory")
    environment = parser.add_mutually_exclusive_group(required=True)
    environment.add_argument("--staging-ca", type=Path,
                             help="Let’s Encrypt staging root, used only for validation")
    environment.add_argument("--production", action="store_true",
                             help="issue a real certificate, validating with the system trust store")
    parser.add_argument("--reuse-key", type=Path, help="reuse a protected key for staged renewal")
    parser.add_argument("--token-file", type=Path, help="private JSON token file instead of Secrets Manager")
    args = parser.parse_args()
    try:
        digest = issue(args.directory, args.staging_ca, args.reuse_key, args.production,
                       token_file=args.token_file)
    except (VerificationError, OSError, subprocess.SubprocessError) as error:
        print(f"Certificate issuance failed ({type(error).__name__}); inspect protected logs "
              "and temporary DNS challenge records.", file=sys.stderr)
        return 1
    kind = "production" if args.production else "staging"
    print(f"Validated {kind} certificate in {args.directory}; SHA-256 SPKI: {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
