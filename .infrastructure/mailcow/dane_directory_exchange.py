#!/usr/bin/env python3
"""Atomically exchange two SSL directories on the same filesystem."""

import ctypes
import os
import stat
from pathlib import Path

from dane_verify import VerificationError


class ExchangeDurabilityError(OSError):
    """The exchange occurred but its durability could not be confirmed."""


def exchange(first, second):
    first, second = Path(first), Path(second)
    if not first.is_absolute() or not second.is_absolute() or first == second:
        raise VerificationError("exchange requires two distinct absolute paths")
    if first.parent != second.parent:
        raise VerificationError("exchange directories must share a parent")
    parent = first.parent
    if parent.is_symlink() or not parent.is_dir():
        raise VerificationError("exchange parent must be a non-symlink directory")
    for path in (first, second):
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise VerificationError(f"exchange path is not a directory: {path}")
    if first.stat().st_dev != second.stat().st_dev:
        raise VerificationError("exchange directories must be on the same filesystem")
    directory = os.open(parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        rename = libc.renameat2
        rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        rename.restype = ctypes.c_int
        if rename(directory, os.fsencode(first.name), directory, os.fsencode(second.name), 2):
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))
        try:
            os.fsync(directory)
        except OSError as error:
            raise ExchangeDurabilityError(
                "directories were exchanged but parent fsync failed; inspect before retrying"
            ) from error
    finally:
        os.close(directory)
