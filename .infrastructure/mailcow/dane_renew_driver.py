#!/usr/bin/env python3
"""Renew a controlled Mailcow certificate with its existing private key."""

import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

from dane_issue import issue
from dane_key_guard import HOSTNAME, public_key_digest
from dane_renewal import install_same_key
from dane_verify import VerificationError, tlsa_records, validated_answer

RENEW_BEFORE = 30 * 24 * 60 * 60
SCRATCH_MARKER = "mailcow-dane-renewal-scratch-v1\n"


def renewal_label(work):
    digest = hashlib.sha256(os.fsencode(work.resolve())).hexdigest()
    return f"biz.thonbecker.mailcow-dane-renewal={digest}"


def sync_directory(path):
    directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def mark_scratch(candidate):
    marker = candidate / ".mailcow-dane-scratch"
    with marker.open("x", encoding="utf-8") as file:
        file.write(SCRATCH_MARKER)
        file.flush()
        os.fsync(file.fileno())
    sync_directory(candidate)
    sync_directory(candidate.parent)


def remove_renewal_containers(work):
    label = renewal_label(work)
    listing = subprocess.run(
        ["docker", "ps", "-aq", "--no-trunc", "--filter", f"label={label}"],
        capture_output=True, text=True, timeout=30, check=True,
    )
    ids = listing.stdout.split()
    if any(not re.fullmatch(r"[a-f0-9]{64}", item) for item in ids):
        raise VerificationError("invalid Docker container ID during renewal cleanup")
    if ids:
        subprocess.run(["docker", "rm", "-f", *ids], capture_output=True, timeout=60, check=True)


def cleanup_abandoned(work):
    remove_renewal_containers(work)
    for candidate in work.glob("candidate-*"):
        info = candidate.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise VerificationError(f"unsafe renewal scratch directory: {candidate}")
        marker = candidate / ".mailcow-dane-scratch"
        try:
            marker_info = marker.lstat()
        except FileNotFoundError:
            raise VerificationError(f"unmarked renewal scratch directory: {candidate}") from None
        if (not stat.S_ISREG(marker_info.st_mode) or marker_info.st_uid != os.geteuid()
                or marker.read_text(encoding="utf-8") != SCRATCH_MARKER):
            raise VerificationError(f"invalid renewal scratch marker: {candidate}")
        shutil.rmtree(candidate)
    sync_directory(work)


def internal_acme_disabled(config):
    values = []
    for line in config.read_text(encoding="utf-8").splitlines():
        name, separator, value = line.partition("=")
        if separator and name.strip() == "SKIP_LETS_ENCRYPT":
            values.append(value.strip())
    if values != ["y"]:
        raise VerificationError("mailcow.conf must explicitly disable internal ACME")


def overlaps(source, ssl):
    source = Path(source).resolve()
    ssl = ssl.resolve()
    return source == ssl or source in ssl.parents or ssl in source.parents


def no_compose_certificate_writers(root, ssl):
    result = subprocess.run(
        ["docker", "compose", "config", "--format", "json"], cwd=root,
        capture_output=True, text=True, timeout=30, check=True,
    )
    try:
        config = json.loads(result.stdout)
        services = config["services"]
        if services["acme-mailcow"]["environment"]["SKIP_LETS_ENCRYPT"] != "y":
            raise VerificationError("Compose does not disable internal ACME")
        for service in services.values():
            for mount in service.get("volumes", []):
                if mount.get("read_only") is True:
                    continue
                if mount["type"] == "bind" and overlaps(mount["source"], ssl):
                    raise VerificationError("Compose has a writable certificate directory bind mount")
                if mount["type"] == "volume":
                    volume = config["volumes"][mount["source"]]
                    device = volume.get("driver_opts", {}).get("device")
                    if device and (not Path(device).is_absolute() or overlaps(device, ssl)):
                        raise VerificationError("Compose has an unsafe writable volume device")
    except (ValueError, KeyError, TypeError, AttributeError) as error:
        raise VerificationError("could not inspect Compose certificate configuration") from error


def no_certificate_writers(ssl):
    listing = subprocess.run(
        ["docker", "ps", "-aq", "--no-trunc"], capture_output=True,
        text=True, timeout=30, check=True,
    )
    ids = listing.stdout.split()
    if not ids:
        raise VerificationError("no Docker containers found")
    inspection = subprocess.run(
        ["docker", "inspect", *ids], capture_output=True, text=True, timeout=30, check=True,
    )
    try:
        containers = json.loads(inspection.stdout)
        if not isinstance(containers, list) or len(containers) != len(ids):
            raise ValueError("incomplete container inspection")
        for container in containers:
            for mount in container["Mounts"]:
                if mount["Type"] not in ("bind", "volume") or not mount["RW"]:
                    continue
                if overlaps(mount["Source"], ssl):
                    raise VerificationError("Docker container has a writable certificate directory mount")
    except (ValueError, KeyError, TypeError) as error:
        raise VerificationError("could not inspect all Docker mounts") from error


def clear_pending(work, pending):
    pending.unlink()
    sync_directory(work)


def verify_served_certificate(cert):
    expected = subprocess.run(
        ["openssl", "x509", "-in", str(cert), "-outform", "DER"],
        capture_output=True, timeout=15, check=True,
    ).stdout
    for port in (25, 587, 465, 993, 443):
        for servername in ("mail.thonbecker.biz", None):
            args = ["openssl", "s_client", "-connect", f"127.0.0.1:{port}"]
            if port in (25, 587):
                args.extend(["-starttls", "smtp"])
            args.extend(["-servername", servername] if servername else ["-noservername"])
            served = subprocess.run(
                args, input=b"", capture_output=True, timeout=15, check=True,
            ).stdout
            actual = subprocess.run(
                ["openssl", "x509", "-outform", "DER"],
                input=served, capture_output=True, timeout=15, check=True,
            ).stdout
            if actual != expected:
                mode = "with SNI" if servername else "without SNI"
                raise VerificationError(f"port {port} {mode} serves a different certificate")


def reload_and_verify(root, cert):
    expected = hashlib.sha256(cert.read_bytes()).hexdigest()
    services = ("postfix-mailcow", "dovecot-mailcow", "nginx-mailcow")
    for service in services:
        subprocess.run(["docker", "compose", "restart", service], cwd=root,
                       capture_output=True, timeout=180, check=True)
        actual = subprocess.run(
            ["docker", "compose", "exec", "-T", service, "sha256sum", "/etc/ssl/mail/cert.pem"],
            cwd=root, capture_output=True, text=True, timeout=30, check=True,
        )
        if actual.stdout.split()[:1] != [expected]:
            raise VerificationError(f"{service} did not load the current certificate mount")
    verify_served_certificate(cert)


def synchronize_sni_certificate(ssl):
    domain = ssl / HOSTNAME
    install_same_key(domain, ssl / "cert.pem", ssl / "cert.pem", ssl / "key.pem")


def tlsa_required(work):
    marker = work / "tlsa-required"
    try:
        info = marker.lstat()
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
        raise VerificationError("TLSA-required marker must be a private regular file owned by the current user")
    return True


def check_current_key(ssl, require_tlsa=False):
    digest = public_key_digest(ssl / "key.pem")
    for path, is_certificate in (
        (ssl / "cert.pem", True),
        (ssl / HOSTNAME / "key.pem", False),
        (ssl / HOSTNAME / "cert.pem", True),
    ):
        if public_key_digest(path, certificate=is_certificate) != digest:
            raise VerificationError(f"Mailcow certificate and keys do not match: {path}")
    answers = []
    for resolver in ("1.1.1.1", "8.8.8.8"):
        records = validated_answer("_25._tcp." + HOSTNAME, "TLSA", resolver, allow_absent=True)
        allowed = {record.split()[-1] for record in tlsa_records(records)}
        if require_tlsa and not allowed:
            raise VerificationError(f"required TLSA RRset is absent at {resolver}")
        if allowed and digest not in allowed:
            raise VerificationError(f"active key is not in the validated TLSA RRset at {resolver}")
        answers.append(bool(allowed))
    if answers[0] != answers[1]:
        raise VerificationError("DNSSEC resolvers disagree about TLSA presence")


def run(root, work, force=False, token_file=None):
    root = Path(root)
    work = Path(work)
    if not root.is_absolute() or not work.is_absolute() or root.is_symlink() or work.is_symlink():
        raise VerificationError("Mailcow and work directories must be absolute non-symlinks")
    if not work.is_dir() or work.stat().st_uid != os.geteuid() or work.stat().st_mode & 0o077:
        raise VerificationError("work directory must be private and owned by the current user")
    lock = os.open(work / ".renew.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        cleanup_abandoned(work)
        internal_acme_disabled(root / "mailcow.conf")
        ssl = root / "data/assets/ssl"
        no_compose_certificate_writers(root, ssl)
        no_certificate_writers(ssl)
        cert = ssl / "cert.pem"
        key = ssl / "key.pem"
        pending = work / "reload-pending"
        check_current_key(ssl, tlsa_required(work))
        if pending.exists():
            synchronize_sni_certificate(ssl)
            reload_and_verify(root, cert)
            clear_pending(work, pending)
        due = subprocess.run(
            ["openssl", "x509", "-in", str(cert), "-noout", "-checkend", str(RENEW_BEFORE)],
            capture_output=True, timeout=15, check=False,
        )
        expected = {0: b"Certificate will not expire", 1: b"Certificate will expire"}
        if due.returncode not in expected or expected[due.returncode] not in due.stdout:
            raise VerificationError("cannot determine certificate expiry")
        if due.returncode == 0 and not force:
            return False
        candidate_parent = Path(tempfile.mkdtemp(prefix="candidate-", dir=work))
        candidate = candidate_parent / "issued"
        marked = False
        try:
            mark_scratch(candidate_parent)
            marked = True
            digest = issue(candidate, None, key, production=True, container_label=renewal_label(work),
                           token_file=token_file, failure_log=work / "last-issuance-error.log")
            internal_acme_disabled(root / "mailcow.conf")
            no_compose_certificate_writers(root, ssl)
            no_certificate_writers(ssl)
            check_current_key(ssl, tlsa_required(work))
            fd = os.open(pending, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
            sync_directory(work)
            installed = install_same_key(ssl, candidate / "cert.pem", candidate / "chain.pem", candidate / "key.pem")
            if installed != digest:
                raise VerificationError("installed key digest differs from the issued key")
            synchronize_sni_certificate(ssl)
            reload_and_verify(root, cert)
            clear_pending(work, pending)
            return True
        finally:
            if marked:
                remove_renewal_containers(work)
            shutil.rmtree(candidate_parent)
    finally:
        os.close(lock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path("/opt/mailcow-dockerized"))
    parser.add_argument("--work", type=Path, default=Path("/var/lib/mailcow-dane"))
    parser.add_argument("--force", action="store_true")
    parser.add_argument("--token-file", type=Path, help="private JSON token file instead of Secrets Manager")
    args = parser.parse_args()
    try:
        changed = run(args.root, args.work, args.force, args.token_file)
    except (OSError, VerificationError, subprocess.SubprocessError) as error:
        print(f"Mailcow renewal failed ({type(error).__name__}): {error}", file=sys.stderr)
        return 1
    print("Renewed Mailcow certificate" if changed else "Mailcow certificate is not due")
    return 0


if __name__ == "__main__":
    sys.exit(main())
