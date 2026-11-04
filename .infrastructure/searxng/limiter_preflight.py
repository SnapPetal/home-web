#!/usr/bin/env python3
"""Conservative capacity gate; no secrets or infrastructure mutations."""
import json
import sys


def validate(service, metrics):
    if service.get('power') != 'nano' or service.get('scale') != 1:
        raise ValueError('Review capacity/topology: expected existing Nano, scale 1; no automatic resize')
    dep = service.get('currentDeployment') or {}
    if dep.get('state') != 'ACTIVE' or dep.get('publicEndpoint'):
        raise ValueError('An active tunnel-only deployment must be verified before limiter rollout')
    if not all((dep.get('containers') or {}).get(k) for k in ('searxng', 'cloudflared')):
        raise ValueError('Expected SearXNG and cloudflared containers are not active')
    points = metrics.get('metricData') or []
    values = [p['maximum'] for p in points if isinstance(p.get('maximum'), (float, int))]
    if len(values) < 6:
        raise ValueError('Insufficient recent memory observations; collect at least 30 minutes')
    if max(values) >= 70:
        raise ValueError('Insufficient measured memory headroom on Nano; review capacity before deploy')
    return {'memory_peak_percent': max(values), 'observations': len(values)}


if __name__ == '__main__':
    try:
        print(json.dumps(validate(json.load(open(sys.argv[1])), json.load(open(sys.argv[2])))))
    except ValueError as exc:
        sys.exit(str(exc))

