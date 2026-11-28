#!/usr/bin/env python3
"""Exercise atomic directory exchange with Docker bind mounts in isolation."""

import subprocess
import tempfile
from pathlib import Path

from dane_directory_exchange import exchange

IMAGE = (
    "ghcr.io/mailcow/acme@sha256:"
    "ebbd0e6a7d5313189f847d0d6219507a693f6d77d257c1671ebab9656680a5ba"
)


def docker(*args):
    return subprocess.run(
        ["docker", *args], check=True, capture_output=True, text=True, timeout=60,
    ).stdout.strip()


def main():
    with tempfile.TemporaryDirectory(prefix="mailcow-dane-mount-") as directory:
        root = Path(directory)
        active = root / "active"
        candidate = root / "candidate"
        active.mkdir()
        candidate.mkdir()
        for path, contents in ((active, "old"), (candidate, "new")):
            (path / "cert.pem").write_text(contents)
            (path / "key.pem").write_text(contents)
        container = docker(
            "create", "--network", "none", "--mount",
            f"type=bind,src={active},dst=/test,readonly", "--entrypoint", "/bin/sh",
            IMAGE, "-c", "sleep 300",
        )
        try:
            docker("start", container)

            def observed():
                return docker("exec", container, "/bin/sh", "-c",
                              "cat /test/cert.pem /test/key.pem")

            assert observed() == "oldold"
            try:
                exchange(active, root / "missing")
            except FileNotFoundError:
                pass
            else:
                raise AssertionError("exchange unexpectedly succeeded for missing candidate")
            assert observed() == "oldold"
            exchange(active, candidate)
            assert observed() == "oldold"
            assert (candidate / "cert.pem").read_text() == "old"
            assert (candidate / "key.pem").read_text() == "old"
            docker("restart", container)
            assert observed() == "newnew"
            exchange(active, candidate)
            assert observed() == "newnew"
            docker("restart", container)
            assert observed() == "oldold"
        finally:
            docker("rm", "-f", container)
    print("Atomic exchange and rollback preserved complete bind-mounted pairs.")


if __name__ == "__main__":
    main()
