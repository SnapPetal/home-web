"""Reviewed execution entrypoint; never run during local preparation."""
import json
import os
from pathlib import Path
import subprocess
import sys
import recover


def main():
    # Perform all read-only checks and evidence validation before resolution.
    recover.main()
    if '--execute' not in sys.argv:
        return
    recover.evidence(os.environ['CAUSE_RESOLUTION_EVIDENCE'], os.environ['REVIEWED_EVIDENCE_SHA256'])
    if os.environ.get('RECOVERY_APPROVED') != 'resume-existing-searxng-rotation-73':
        raise ValueError('Recovery authorization required')
    here = Path(__file__).resolve().parent
    command = [sys.executable, str(here / 'asm-exec'), '--', 'env',
               'RECOVERY_APP_SECRET={{resolve:secretsmanager:searxng/secret:SecretString::AWSCURRENT}}',
               'RECOVERY_TUNNEL_TOKEN={{resolve:secretsmanager:searxng/cloudflare-tunnel:SecretString:token:AWSCURRENT}}',
               sys.executable, str(here / 'recover.py'), '--execute-resolved']
    # Resolver stderr is suppressed: exception bodies can contain sensitive data.
    completed = subprocess.run(command, stderr=subprocess.DEVNULL, check=False)
    if completed.returncode:
        raise ValueError('Resolver/recovery blocked; inspect sanitized receipts')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print(json.dumps({'stage':'launch', 'outcome':'blocked_or_uncertain'}), flush=True)
        sys.exit(1)
