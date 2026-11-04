"""Resolve only the two approved current credentials, with sanitized failures."""
import json
import os
from pathlib import Path
import subprocess
import sys
import scoped_rollout


def main():
    # Repeat source, identity, current private service and memory gates immediately
    # before resolution. Submit repeats all gates and compares actual credentials.
    with_args = sys.argv
    try:
        sys.argv = [str(Path(__file__).with_name('scoped_rollout.py')), 'resolve-preflight']
        scoped_rollout.main()
    finally:
        sys.argv = with_args
    if any('{{resolve:' in value for value in os.environ.values()):
        raise ValueError('Unexpected inherited dynamic reference')
    here = Path(__file__).resolve().parent
    command = [sys.executable, str(here / 'asm-exec'), '--', 'env',
        'SECRET={{resolve:secretsmanager:searxng/secret:SecretString::AWSCURRENT}}',
        'TUNNEL_TOKEN={{resolve:secretsmanager:searxng/cloudflare-tunnel:SecretString:token:AWSCURRENT}}',
        sys.executable, str(here / 'scoped_rollout.py'), 'submit']
    completed = subprocess.run(command, stderr=subprocess.DEVNULL, check=False)
    if completed.returncode:
        raise ValueError('Resolver or rollout blocked; inspect sanitized receipts')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print(json.dumps({'stage':'limiter_launch','outcome':'blocked_or_uncertain'}),flush=True)
        sys.exit(1)
