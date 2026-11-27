#!/usr/bin/env python3
"""Validate a staged Mailcow certificate without installing it."""

import argparse
import subprocess
import sys
from pathlib import Path

from dane_key_guard import MINIMUM_CERT_LIFETIME, public_key_digest
from dane_verify import VerificationError


HOSTNAMES = (
    "mail.thonbecker.biz",
    "mta-sts.thonbecker.biz",
    "autoconfig.thonbecker.biz",
    "autodiscover.thonbecker.biz",
)


def validate_candidate(certificate, key, chain, ca_file=None):
    for path in (certificate, key, chain):
        if not path.is_file() or path.stat().st_size == 0:
            raise VerificationError(f"missing or empty candidate file: {path}")
    cert_digest = public_key_digest(certificate, certificate=True)
    if cert_digest != public_key_digest(key):
        raise VerificationError("candidate certificate and private key do not match")
    expiry = subprocess.run(
        ["openssl", "x509", "-in", str(certificate), "-noout",
         "-checkend", str(MINIMUM_CERT_LIFETIME)],
        capture_output=True, timeout=15, check=False,
    )
    if expiry.returncode:
        raise VerificationError("candidate certificate is invalid or expires within seven days")
    for hostname in HOSTNAMES:
        command = [
            "openssl", "verify", "-purpose", "sslserver", "-verify_hostname",
            hostname, "-untrusted", str(chain),
        ]
        if ca_file is not None:
            command.extend(["-CAfile", str(ca_file), "-no-CApath", "-no-CAstore"])
        command.append(str(certificate))
        verification = subprocess.run(
            command, capture_output=True, text=True, timeout=15, check=False
        )
        if verification.returncode:
            raise VerificationError(
                f"candidate chain or hostname verification failed for {hostname}"
            )
    return cert_digest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cert", type=Path, required=True)
    parser.add_argument("--key", type=Path, required=True)
    parser.add_argument("--chain", type=Path, required=True)
    args = parser.parse_args()
    try:
        digest = validate_candidate(args.cert, args.key, args.chain)
    except (VerificationError, OSError, subprocess.TimeoutExpired) as error:
        print(f"Candidate validation failed: {error}", file=sys.stderr)
        return 1
    print(f"Candidate is trusted, matches all required names and key; SHA-256 SPKI: {digest}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
