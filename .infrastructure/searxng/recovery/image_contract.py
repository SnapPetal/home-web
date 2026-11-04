"""Offline source and local Docker image contract. No credentials or network."""
import json
from pathlib import Path
import subprocess
import sys

FROM='FROM cloudflare/cloudflared:2026.10.3@sha256:faa8e0a1475f137c910be6025f43c8e4092fdd35461b31e19fd1390657a1ff39'
ENTRY=['cloudflared','--no-autoupdate','tunnel','run']


def source(path):
    lines=[s.strip() for s in Path(path).read_text().splitlines() if s.strip() and not s.lstrip().startswith('#')]
    if lines != [FROM, 'ENTRYPOINT ["cloudflared", "--no-autoupdate", "tunnel", "run"]']:
        raise ValueError('Unreviewed connector source')


def image(uri):
    data=json.loads(subprocess.check_output(['docker','image','inspect',uri]))[0]
    if data['Architecture']!='amd64' or data['Os']!='linux' or data['Config']['Entrypoint']!=ENTRY:
        raise ValueError('Connector runtime contract differs')
    version=subprocess.check_output(['docker','run','--rm','--entrypoint','cloudflared',uri,'--version'],text=True)
    if not version.startswith('cloudflared version 2026.10.3 '):
        raise ValueError('Unexpected connector version')


if __name__=='__main__':
    source(sys.argv[1])
    if len(sys.argv)>2:image(sys.argv[2])
