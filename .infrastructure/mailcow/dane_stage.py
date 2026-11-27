#!/usr/bin/env python3
"""Create a private key and CSR for a future Mailcow certificate."""

import argparse
import os
import subprocess
import sys
from pathlib import Path

from dane_candidate import HOSTNAMES
from dane_key_guard import public_key_digest
from dane_verify import VerificationError


def create_candidate(directory):
    directory = Path(directory)
    if not directory.is_absolute():
        raise VerificationError("candidate directory must be an absolute path")
    # Never overwrite an existing candidate or put a key into a shared directory.
    directory.mkdir(mode=0o700)
    key = directory / "key.pem"
    csr = directory / "request.pem"
    old_umask = os.umask(0o077)
    try:
        subprocess.run(
            ["openssl", "genpkey", "-algorithm", "RSA", "-pkeyopt",
             "rsa_keygen_bits:4096", "-out", str(key)],
            capture_output=True, timeout=120, check=True,
        )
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
    args = parser.parse_args()
    try:
        digest = create_candidate(args.directory)
    except (OSError, VerificationError) as error:
        print(f"Candidate staging failed: {error}", file=sys.stderr)
        return 1
    print(f"Created staged key and CSR in {args.directory}; SHA-256 SPKI: {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
