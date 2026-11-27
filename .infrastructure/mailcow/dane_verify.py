#!/usr/bin/env python3
"""Verify the public SMTP endpoint against DNSSEC-validated TLSA records."""

import argparse
import hashlib
import ipaddress
import re
import subprocess
import sys


class VerificationError(Exception):
    pass


def validated_answer(name, record_type, resolver, allow_absent=False):
    result = subprocess.run(
        ["delv", "@" + resolver, name, record_type],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    if result.returncode:
        raise VerificationError(f"{name} {record_type} is not DNSSEC validated")
    if "; negative response, fully validated" in result.stdout.splitlines():
        if allow_absent:
            return []
        raise VerificationError(f"{name} has no validated {record_type} records")
    if "; fully validated" not in result.stdout.splitlines():
        raise VerificationError(f"{name} {record_type} is not DNSSEC validated")
    answers = []
    for line in result.stdout.splitlines():
        if line.startswith(";"):
            continue
        fields = line.split()
        if (
            len(fields) >= 5
            and fields[0].lower().rstrip(".") == name.lower().rstrip(".")
        ):
            if fields[2:4] == ["IN", record_type]:
                answers.append(fields[4:])
    if not answers:
        raise VerificationError(f"{name} has no validated {record_type} records")
    return answers


def check_mx(answers, hostname):
    if len(answers) != 1 or len(answers[0]) != 2:
        raise VerificationError("expected exactly one MX record")
    priority, target = answers[0]
    if (
        not priority.isdigit()
        or target.lower().rstrip(".") != hostname.lower().rstrip(".")
    ):
        raise VerificationError(f"MX does not point to {hostname}")


def tlsa_records(answers):
    records = []
    for fields in answers:
        if len(fields) < 4 or fields[:3] != ["3", "1", "1"]:
            raise VerificationError("TLSA RRset contains an unsupported record")
        digest = "".join(fields[3:]).lower()
        if not re.fullmatch(r"[0-9a-f]{64}", digest):
            raise VerificationError("TLSA digest must be a SHA-256 hex value")
        records.append(f"3 1 1 {digest}")
    return records


def addresses(answers, version):
    result = []
    for fields in answers:
        if len(fields) != 1:
            raise VerificationError("invalid address record")
        try:
            address = ipaddress.ip_address(fields[0])
        except ValueError as error:
            raise VerificationError("invalid address record") from error
        if address.version != version:
            raise VerificationError("unexpected address family")
        result.append(str(address))
    return result


def verify_smtp(hostname, address, records):
    endpoint = f"[{address}]:25" if ":" in address else f"{address}:25"
    command = [
        "openssl", "s_client",
        "-connect", endpoint,
        "-starttls", "smtp",
        "-servername", hostname,
        "-dane_tlsa_domain", hostname, "-verify_return_error",
    ]
    for record in records:
        command.extend(["-dane_tlsa_rrdata", record])
    result = subprocess.run(
        command, input="", capture_output=True, text=True, timeout=30, check=False
    )
    if result.returncode or "Verification: OK" not in result.stdout:
        raise VerificationError(f"SMTP STARTTLS failed DANE verification on {address}")


def verify_smtp_default(address, records):
    endpoint = f"[{address}]:25" if ":" in address else f"{address}:25"
    result = subprocess.run(
        ["openssl", "s_client", "-connect", endpoint, "-starttls", "smtp",
         "-noservername"],
        input="", capture_output=True, text=True, timeout=30, check=False,
    )
    match = re.search(
        r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----",
        result.stdout, re.DOTALL,
    )
    if result.returncode or not match:
        raise VerificationError(f"SMTP without SNI did not provide a certificate on {address}")
    cert = subprocess.run(
        ["openssl", "x509", "-pubkey", "-noout"], input=match.group(),
        capture_output=True, text=True, timeout=15, check=False,
    )
    if cert.returncode or not cert.stdout:
        raise VerificationError(f"cannot read default SMTP certificate on {address}")
    key = subprocess.run(
        ["openssl", "pkey", "-pubin", "-outform", "DER"], input=cert.stdout.encode(),
        capture_output=True, timeout=15, check=False,
    )
    if key.returncode or not key.stdout:
        raise VerificationError(f"cannot parse default SMTP key on {address}")
    if hashlib.sha256(key.stdout).hexdigest() not in {record.split()[-1] for record in records}:
        raise VerificationError(f"default SMTP certificate does not match TLSA on {address}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--resolver", default="1.1.1.1", help="recursive DNS resolver")
    args = parser.parse_args()
    hostname = "mail.thonbecker.biz"
    try:
        check_mx(validated_answer("thonbecker.biz", "MX", args.resolver), hostname)
        ips = addresses(validated_answer(hostname, "A", args.resolver, True), 4)
        ips += addresses(validated_answer(hostname, "AAAA", args.resolver, True), 6)
        if not ips:
            raise VerificationError(f"{hostname} has no DNSSEC-validated addresses")
        records = tlsa_records(
            validated_answer("_25._tcp." + hostname, "TLSA", args.resolver)
        )
        for address in ips:
            verify_smtp(hostname, address, records)
            verify_smtp_default(address, records)
    except (VerificationError, OSError, subprocess.TimeoutExpired) as error:
        print(f"DANE verification failed: {error}", file=sys.stderr)
        return 1
    print("DNSSEC-validated MX and TLSA match every SMTP endpoint")
    return 0


if __name__ == "__main__":
    sys.exit(main())
