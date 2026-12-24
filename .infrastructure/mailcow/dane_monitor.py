#!/usr/bin/env python3
"""Check public Mailcow SMTP, certificates and DNSSEC without changing them."""

import argparse
import re
import subprocess
import sys
import time

from dane_verify import (
    SMTP_TIMEOUT_RETRIES,
    SMTP_TIMEOUT_RETRY_DELAY,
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
ALERT_CERT_LIFETIME = 21 * 24 * 60 * 60


def check_pkix(address, servername):
    endpoint = f"[{address}]:25" if ":" in address else f"{address}:25"
    command = [
        "openssl", "s_client", "-connect", endpoint, "-starttls", "smtp",
        "-verify_hostname", HOSTNAME, "-verify_return_error",
    ]
    command.extend(["-servername", HOSTNAME] if servername else ["-noservername"])
    for attempt in range(SMTP_TIMEOUT_RETRIES + 1):
        try:
            result = subprocess.run(
                command, input="", capture_output=True, text=True, timeout=30, check=False,
            )
            break
        except subprocess.TimeoutExpired:
            if attempt >= SMTP_TIMEOUT_RETRIES:
                raise
            time.sleep(SMTP_TIMEOUT_RETRY_DELAY)
    if result.returncode or "Verification: OK" not in result.stdout:
        raise VerificationError(f"SMTP certificate verification failed on {address}, SNI={servername}")
    cert = re.search(
        r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
        result.stdout, re.DOTALL,
    )
    if not cert:
        raise VerificationError(f"SMTP certificate missing on {address}, SNI={servername}")
    expiry = subprocess.run(
        ["openssl", "x509", "-noout", "-checkend", str(ALERT_CERT_LIFETIME)],
        input=cert.group(), capture_output=True, text=True, timeout=15, check=False,
    )
    if expiry.returncode:
        raise VerificationError(f"SMTP certificate invalid or expires within 21 days on {address}, SNI={servername}")


def retry_once(label, func, *args):
    """Retry one SMTP TLS connection once before declaring it failed."""
    try:
        return func(*args)
    except (VerificationError, OSError, subprocess.SubprocessError) as first:
        print(f"{label} failed ({first}); retrying once", file=sys.stderr)
        time.sleep(5)
        return func(*args)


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
        retry_once(f"SMTP PKIX SNI {address}", check_pkix, address, True)
        retry_once(f"SMTP PKIX no-SNI {address}", check_pkix, address, False)
        if expect_tlsa:
            retry_once(f"SMTP DANE {address}", verify_smtp, HOSTNAME, address, records)
            retry_once(
                f"SMTP default-cert {address}", verify_smtp_default, address, records
            )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--resolver", default="1.1.1.1")
    parser.add_argument(
        "--fallback-resolver",
        default="8.8.8.8",
        help="tried before declaring DNSSEC/mail broken if the primary fails",
    )
    parser.add_argument("--expect-tlsa", action="store_true")
    parser.add_argument(
        "--attempts", type=int, default=3,
        help="sustained-failure gate: only fail after this many attempts",
    )
    parser.add_argument("--retry-delay", type=int, default=60)
    args = parser.parse_args()
    for attempt in range(1, args.attempts + 1):
        if run_once(args) == 0:
            return 0
        if attempt < args.attempts:
            print(
                f"Attempt {attempt}/{args.attempts} failed; "
                f"waiting {args.retry_delay}s before retry",
                file=sys.stderr,
            )
            time.sleep(args.retry_delay)
    print(f"Mailcow monitoring failed all {args.attempts} attempts", file=sys.stderr)
    return 1


def run_once(args):
    try:
        monitor(args.resolver, args.expect_tlsa)
    except (VerificationError, OSError, subprocess.SubprocessError) as primary_error:
        if not args.fallback_resolver or args.fallback_resolver == args.resolver:
            print(f"Mailcow monitoring failed: {primary_error}", file=sys.stderr)
            return 1
        print(
            f"Primary resolver {args.resolver} check failed ({primary_error}); "
            f"retrying via fallback resolver {args.fallback_resolver}",
            file=sys.stderr,
        )
        try:
            monitor(args.fallback_resolver, args.expect_tlsa)
        except (VerificationError, OSError, subprocess.SubprocessError) as fallback_error:
            print(
                "Mailcow monitoring failed: "
                f"primary {args.resolver}: {primary_error}; "
                f"fallback {args.fallback_resolver}: {fallback_error}",
                file=sys.stderr,
            )
            return 1
    print("Mailcow DNSSEC and SMTP certificate checks passed")
    return 0


if __name__ == "__main__":
    sys.exit(main())
