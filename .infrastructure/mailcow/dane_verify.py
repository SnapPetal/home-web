#!/usr/bin/env python3
"""Verify the public SMTP endpoint against DNSSEC-validated TLSA records."""

import argparse
import hashlib
import ipaddress
import re
import subprocess
import sys
import time

DELV_RETRY_DELAYS = (2, 5)
DEFAULT_RESOLVERS = "1.1.1.1,8.8.8.8,9.9.9.9"
SMTP_TIMEOUT_RETRIES = 2
SMTP_TIMEOUT_RETRY_DELAY = 3


class VerificationError(Exception):
    pass


def _delv_error_detail(result):
    stderr_lines = [line.strip() for line in (result.stderr or "").splitlines() if line.strip()]
    if stderr_lines:
        return stderr_lines[-1][:200]
    stdout_lines = [line.strip() for line in (result.stdout or "").splitlines() if line.strip()]
    if result.returncode:
        if stdout_lines:
            return stdout_lines[-1][:200]
        return f"exit status {result.returncode}"
    comment_lines = [line for line in stdout_lines if line.startswith(";")]
    if comment_lines:
        return comment_lines[-1][:200]
    return "missing DNSSEC validation"


def _parse_resolvers(resolver):
    if isinstance(resolver, (list, tuple)):
        resolvers = [str(r).strip() for r in resolver if str(r).strip()]
    else:
        resolvers = [r.strip() for r in str(resolver).split(",") if r.strip()]
    if not resolvers:
        raise VerificationError("at least one DNS resolver is required")
    return resolvers


def _validated_answer_single(name, record_type, resolver, allow_absent=False):
    total_attempts = len(DELV_RETRY_DELAYS) + 1
    last_detail = None
    for attempt in range(total_attempts):
        command = ["delv", "@" + resolver]
        if attempt > 0:
            command.append("+tcp")
        command.extend([name, record_type])
        try:
            result = subprocess.run(
                command,
                capture_output=True,
                text=True,
                timeout=30,
                check=False,
            )
        except subprocess.TimeoutExpired:
            last_detail = "delv timed out after 30s"
        else:
            if not result.returncode:
                break
            last_detail = _delv_error_detail(result)
        if attempt < len(DELV_RETRY_DELAYS):
            time.sleep(DELV_RETRY_DELAYS[attempt])
    else:
        return None, f"{name} {record_type} is not DNSSEC validated at {resolver} ({last_detail})"

    lines = result.stdout.splitlines()
    if "; negative response, fully validated" in lines:
        if allow_absent:
            return [], None
        raise VerificationError(f"{name} has no validated {record_type} records at {resolver}")
    if "; fully validated" not in lines:
        detail = _delv_error_detail(result)
        raise VerificationError(
            f"{name} {record_type} is not DNSSEC validated at {resolver} ({detail})"
        )
    answers = []
    for line in lines:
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
        raise VerificationError(f"{name} has no validated {record_type} records at {resolver}")
    return answers, None


def validated_answer(name, record_type, resolver, allow_absent=False):
    errors = []
    for current in _parse_resolvers(resolver):
        answers, transient_error = _validated_answer_single(
            name, record_type, current, allow_absent=allow_absent
        )
        if transient_error is None:
            return answers
        errors.append(transient_error)
    raise VerificationError("; ".join(errors))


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


def _run_smtp_client(command):
    for attempt in range(SMTP_TIMEOUT_RETRIES + 1):
        try:
            return subprocess.run(
                command, input="", capture_output=True, text=True, timeout=30, check=False
            )
        except subprocess.TimeoutExpired:
            if attempt >= SMTP_TIMEOUT_RETRIES:
                raise
            time.sleep(SMTP_TIMEOUT_RETRY_DELAY)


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
    result = _run_smtp_client(command)
    if result.returncode or "Verification: OK" not in result.stdout:
        raise VerificationError(f"SMTP STARTTLS failed DANE verification on {address}")


def verify_smtp_default(address, records):
    endpoint = f"[{address}]:25" if ":" in address else f"{address}:25"
    result = _run_smtp_client(
        ["openssl", "s_client", "-connect", endpoint, "-starttls", "smtp",
         "-noservername"],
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
    parser.add_argument(
        "--resolver",
        default=DEFAULT_RESOLVERS,
        help="comma-separated recursive DNS resolvers (tried in order on transient errors)",
    )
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
