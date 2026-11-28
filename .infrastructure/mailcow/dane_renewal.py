#!/usr/bin/env python3
"""Install a validated same-key certificate into a controlled SSL directory."""

import fcntl
import os
import stat
import tempfile
from pathlib import Path

from dane_candidate import validate_candidate
from dane_key_guard import public_key_digest
from dane_verify import VerificationError


def install_same_key(root, certificate, chain, key, ca_file=None):
    """Atomically replace only cert.pem; caller must disable all other writers."""
    root = Path(root)
    if not root.is_absolute() or root.is_symlink() or not root.is_dir():
        raise VerificationError("SSL root must be an absolute, non-symlink directory")
    cert_path = root / "cert.pem"
    key_path = root / "key.pem"
    backup_path = root / "cert.pem.previous"
    for path in (cert_path, key_path):
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode):
            raise VerificationError(f"active path is not a regular file: {path}")
    lock_fd = os.open(root / ".dane-renewal.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    temporary = None
    try:
        fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        candidate_digest = validate_candidate(Path(certificate), Path(key), Path(chain), ca_file)
        if candidate_digest != public_key_digest(key_path):
            raise VerificationError("candidate key differs from the active key")
        if candidate_digest != public_key_digest(cert_path, certificate=True):
            raise VerificationError("active certificate and key do not match")
        if Path(certificate) == Path(chain):
            fullchain = Path(certificate).read_bytes()
        else:
            fullchain = Path(certificate).read_bytes().rstrip() + b"\n" + Path(chain).read_bytes().lstrip()
        fd, temporary = tempfile.mkstemp(prefix=".dane-cert-", dir=root)
        with os.fdopen(fd, "wb") as target:
            target.write(fullchain)
            target.flush()
            os.fchmod(target.fileno(), stat.S_IMODE(cert_path.stat().st_mode))
            os.fsync(target.fileno())
        if validate_candidate(Path(temporary), key_path, Path(temporary), ca_file) != candidate_digest:
            raise VerificationError("prepared certificate does not match the active key")
        # Preserve the old file before replacing the active path.
        backup_fd, backup_temp = tempfile.mkstemp(prefix=".dane-backup-", dir=root)
        try:
            with os.fdopen(backup_fd, "wb") as target:
                target.write(cert_path.read_bytes())
                target.flush()
                os.fchmod(target.fileno(), stat.S_IMODE(cert_path.stat().st_mode))
                os.fsync(target.fileno())
            os.replace(backup_temp, backup_path)
        finally:
            if os.path.exists(backup_temp):
                os.unlink(backup_temp)
        directory_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory_fd)
            os.replace(temporary, cert_path)
            temporary = None
            os.fsync(directory_fd)
        finally:
            os.close(directory_fd)
        return candidate_digest
    finally:
        if temporary is not None and os.path.exists(temporary):
            os.unlink(temporary)
        os.close(lock_fd)
