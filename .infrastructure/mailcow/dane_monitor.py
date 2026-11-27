#!/usr/bin/env python3
"""Check public Mailcow SMTP, certificates and DNSSEC without changing them."""

import argparse
import re
import subprocess
import sys

from dane_key_guard import MINIMUM_CERT_LIFETIME
from dane_verify import (
    VerificationError,
    addresses,
    check_mx,
    tlsa_records,
    validated_answer,
    verify_smtp,
    verify_smtp_default,
)

HOSTNAME = "mail.thonbecker.biz"
TLSA_NAME = "_25._tcp." + HOSTNAME


def check_pkix(address, servername):
    endpoint = f"[{address}]:25" if ":" in address else f"{address}:25"
    command = [
        "openssl", "s_client", "-connect", endpoint, "-starttls", "smtp",
        "-verify_hostname", HOSTNAME, "-verify_return_error",
    ]
    command.extend(["-servername", HOSTNAME] if servername else ["-noservername"])
    result = subprocess.run(
        command, input="", capture_output=True, text=True, timeout=30, check=False,
    )
    if result.returncode or "Verification: OK" not in result.stdout:
        raise VerificationError(f"SMTP certificate verification failed on {address}, SNI={servername}")
    cert = re.search(
        r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
        result.stdout, re.DOTALL,
    )
    if not cert:
        raise VerificationError(f"SMTP certificate missing on {address}, SNI={servername}")
    expiry = subprocess.run(
        ["openssl", "x509", "-noout", "-checkend", str(MINIMUM_CERT_LIFETIME)],
        input=cert.group(), capture_output=True, text=True, timeout=15, check=False,
    )
    if expiry.returncode:
        raise VerificationError(f"SMTP certificate invalid or expires within seven days on {address}, SNI={servername}")


def monitor(resolver, expect_tlsa):
    check_mx(validated_answer("thonbecker.biz", "MX", resolver), HOSTNAME)
    ips = addresses(validated_answer(HOSTNAME, "A", resolver, True), 4)
    ips += addresses(validated_answer(HOSTNAME, "AAAA", resolver, True), 6)
    if not ips:
        raise VerificationError("no DNSSEC-validated SMTP addresses")
    answers = validated_answer(TLSA_NAME, "TLSA", resolver, allow_absent=not expect_tlsa)
    if not expect_tlsa and answers:
        raise VerificationError("TLSA published while monitor expects no TLSA")
    records = tlsa_records(answers) if expect_tlsa else []
    for address in ips:
        check_pkix(address, True)
        check_pkix(address, False)
        if expect_tlsa:
            verify_smtp(HOSTNAME, address, records)
            verify_smtp_default(address, records)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--resolver", default="1.1.1.1")
    parser.add_argument("--expect-tlsa", action="store_true")
    args = parser.parse_args()
    try:
        monitor(args.resolver, args.expect_tlsa)
    except (VerificationError, OSError, subprocess.SubprocessError) as error:
        print(f"Mailcow monitoring failed: {error}", file=sys.stderr)
        return 1
    print("Mailcow DNSSEC and SMTP certificate checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
