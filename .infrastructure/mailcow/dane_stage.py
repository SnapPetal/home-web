#!/usr/bin/env python3
"""Create a private key and CSR for a future Mailcow certificate."""

import argparse
import os
import stat
import subprocess
import sys
from pathlib import Path

from dane_candidate import HOSTNAMES
from dane_key_guard import public_key_digest
from dane_verify import VerificationError


def create_candidate(directory, reuse_key=None):
    directory = Path(directory)
    if not directory.is_absolute():
        raise VerificationError("candidate directory must be an absolute path")
    key_data = None
    if reuse_key is not None:
        fd = os.open(reuse_key, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
                raise VerificationError("reused key must be a private regular file owned by the current user")
            with os.fdopen(fd, "rb") as source:
                fd = None
                key_data = source.read(1024 * 1024 + 1)
            if not key_data or len(key_data) > 1024 * 1024:
                raise VerificationError("reused key is empty or too large")
        finally:
            if fd is not None:
                os.close(fd)
    # Never overwrite an existing candidate or put a key into a shared directory.
    directory.mkdir(mode=0o700)
    key = directory / "key.pem"
    csr = directory / "request.pem"
    old_umask = os.umask(0o077)
    try:
        if key_data is None:
            subprocess.run(
                ["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt",
                 "rsa_keygen_bits:4096", "-out", str(key)],
                capture_output=True, timeout=120, check=True,
            )
        else:
            fd = os.open(key, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            with os.fdopen(fd, "wb") as target:
                target.write(key_data)
        subprocess.run(
            ["openssl", "req", "-new", "-sha256", "-key", str(key),
             "-out", str(csr), "-subj", "/CN=" + HOSTNAMES[0],
             "-addext", "subjectAltName=" + ",".join("DNS:" + n for n in HOSTNAMES)],
            capture_output=True, timeout=30, check=True,
        )
        digest = public_key_digest(key)
    except (OSError, subprocess.SubprocessError, VerificationError) as error:
        raise VerificationError(
            f"candidate creation failed; inspect the private directory {directory}"
        ) from error
    finally:
        os.umask(old_umask)
    return digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="new absolute private directory")
    parser.add_argument("--reuse-key", type=Path, help="copy an existing private key for renewal")
    args = parser.parse_args()
    try:
        digest = create_candidate(args.directory, args.reuse_key)
    except (OSError, VerificationError) as error:
        print(f"Candidate staging failed: {error}", file=sys.stderr)
        return 1
    print(f"Created staged key and CSR in {args.directory}; SHA-256 SPKI: {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
