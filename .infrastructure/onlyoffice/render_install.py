#!/usr/bin/env python3
"""Render a credential-free installer for the existing OnlyOffice host."""
from pathlib import Path
import sys


def render():
    base = Path(__file__).resolve().parent
    text = (base / 'install-updater.sh').read_text()
    for token, filename in [
        ('__ONLYOFFICE_IMAGE_APPLY_PYTHON__', 'image_apply.py'),
        ('__ONLYOFFICE_IMAGE_APPLY_SCRIPT__', 'image-apply.sh'),
        ('__ONLYOFFICE_RUNTIME_APPLY_SCRIPT__', 'runtime-apply.sh'),
    ]:
        text = text.replace(token, (base / filename).read_text().rstrip())
    return (text.replace('__IMAGE_SECRET_ID__', 'onlyoffice/images')
                .replace('__RUNTIME_SECRET_ID__', 'onlyoffice/runtime')
                .replace('__AWS_REGION__', 'us-east-1'))


if __name__ == '__main__':
    sys.stdout.write(render())
