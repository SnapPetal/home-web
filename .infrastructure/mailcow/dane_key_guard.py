#!/usr/bin/env python3
"""Fail closed unless Mailcow's current and ACME keys match validated TLSA."""

import argparse
import hashlib
import subprocess
import sys
from pathlib import Path

from dane_verify import VerificationError, tlsa_records, validated_answer


HOSTNAME = "mail.thonbecker.biz"
MINIMUM_CERT_LIFETIME = 7 * 24 * 60 * 60


def check_certificate(path):
    lifetime = subprocess.run(
        ["openssl", "x509", "-in", str(path), "-noout",
         "-checkend", str(MINIMUM_CERT_LIFETIME)],
        capture_output=True, text=True, timeout=15, check=False,
    )
    if lifetime.returncode:
        raise VerificationError(f"certificate expires within seven days or is invalid: {path}")
    hostname = subprocess.run(
        ["openssl", "x509", "-in", str(path), "-noout", "-checkhost", HOSTNAME],
        capture_output=True, text=True, timeout=15, check=False,
    )
    if hostname.returncode or "does match certificate" not in hostname.stdout:
        raise VerificationError(f"certificate does not match {HOSTNAME}: {path}")


def public_key_digest(path, certificate=False):
    if not path.is_file() or path.stat().st_size == 0:
        raise VerificationError(f"missing or empty file: {path}")
    if certificate:
        first = ["openssl", "x509", "-in", str(path), "-pubkey", "-noout"]
        second = ["openssl", "pkey", "-pubin", "-outform", "DER"]
    else:
        first = ["openssl", "pkey", "-in", str(path), "-pubout", "-outform", "DER"]
        second = None
    result = subprocess.run(first, capture_output=True, timeout=15, check=False)
    if result.returncode or not result.stdout:
        raise VerificationError(f"cannot read public key from {path}")
    if second:
        result = subprocess.run(
            second, input=result.stdout, capture_output=True, timeout=15, check=False
        )
        if result.returncode or not result.stdout:
            raise VerificationError(f"cannot parse certificate public key: {path}")
    return hashlib.sha256(result.stdout).hexdigest()


def guard_files(root, allowed):
    files = (
        (root / "cert.pem", True),
        (root / "key.pem", False),
        (root / HOSTNAME / "cert.pem", True),
        (root / HOSTNAME / "key.pem", False),
        (root / "acme" / "key.pem", False),
    )
    expected = None
    for path, is_certificate in files:
        digest = public_key_digest(path, is_certificate)
        if is_certificate:
            check_certificate(path)
        if digest not in allowed:
            raise VerificationError(f"public key is not in the validated TLSA RRset: {path}")
        if expected is not None and digest != expected:
            raise VerificationError(f"Mailcow certificate and keys do not match: {path}")
        expected = digest
    return expected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("/opt/mailcow-dockerized/data/assets/ssl"))
    parser.add_argument("--resolver", default="1.1.1.1")
    args = parser.parse_args()
    try:
        answers = validated_answer("_25._tcp." + HOSTNAME, "TLSA", args.resolver)
        allowed = {record.split()[-1] for record in tlsa_records(answers)}
        guard_files(args.root, allowed)
    except (VerificationError, OSError, subprocess.TimeoutExpired) as error:
        print(f"DANE key preflight failed: {error}", file=sys.stderr)
        return 1
    print("Mailcow default and ACME keys match a DNSSEC-validated TLSA record")
    return 0


if __name__ == "__main__":
    sys.exit(main())
