"""Private SearXNG-only deployment. No secret values are printed or persisted.

Credentials arrive through the reviewed asm-exec runtime, never GetSecretValue.
Only image/config deployment changes are permitted. No public domain updates.
"""
import copy
import datetime as dt
import hashlib
import fcntl
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time

ACCOUNT = '664759038511'
REGION = 'us-east-1'
SERVICE = 'searxng'
REPOSITORY = ACCOUNT + '.dkr.ecr.' + REGION + '.amazonaws.com/searxng'
CONFIRM = 'deploy-private-searxng-limiter'
SECRET_KEYS = {'SEARXNG_SECRET', 'TUNNEL_TOKEN'}


def aws(service, operation, params):
    # AWS CLI can load cli-input-json more than once. A pipe is exhausted
    # after its first read; a private, sealed memory file can be reopened safely.
    # Only a descriptor path reaches argv. No payload is written to disk/logs.
    fd = os.memfd_create('searxng-aws-input', os.MFD_CLOEXEC | os.MFD_ALLOW_SEALING)
    try:
        with os.fdopen(os.dup(fd), 'wb') as stream:
            stream.write(json.dumps(params).encode())
        # Linux UAPI constants; some Python builds omit their fcntl names.
        fcntl.fcntl(fd, getattr(fcntl, 'F_ADD_SEALS', 1033), 0x000F)
        p = subprocess.run(
            ['aws', service, operation, '--region', REGION,
             '--cli-input-json', f'file:///proc/self/fd/{fd}', '--output', 'json', '--no-paginate'],
            pass_fds=(fd,), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, check=False, timeout=120,
            env={**os.environ, 'AWS_MAX_ATTEMPTS': '1', 'AWS_PAGER': ''})
    finally:
        os.close(fd)
    if p.returncode:
        raise RuntimeError('AWS operation failed; inspect non-secret metadata before retry')
    return json.loads(p.stdout)


def utc(value):
    parsed = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if parsed.utcoffset() != dt.timedelta(0):
        raise ValueError('Evidence timestamps must be UTC')
    return parsed


def validate_evidence(evidence, expected_version, now=None):
    now = now or dt.datetime.now(dt.timezone.utc)
    if evidence.get('account') != ACCOUNT or evidence.get('region') != REGION or evidence.get('service') != SERVICE:
        raise ValueError('Evidence belongs to another service')
    if type(evidence.get('deployment_version')) is not int or evidence['deployment_version'] != expected_version:
        raise ValueError('Evidence deployment version does not match')
    if evidence.get('metric') != 'MemoryUtilization' or evidence.get('statistic') != 'Maximum' or evidence.get('period') != 300:
        raise ValueError('Unexpected evidence metric')
    if not isinstance(evidence.get('source_principal'), str) or re.fullmatch(r'arn:aws:(?:iam|sts)::' + ACCOUNT + r':(?:user|role|assumed-role)/[A-Za-z0-9+=,.@_/-]+', evidence['source_principal']) is None:
        raise ValueError('Evidence must identify its already-authorized collector')
    start, end, collected = (utc(evidence[k]) for k in ('window_start', 'window_end', 'collected_at'))
    if not dt.timedelta(minutes=30) <= end - start <= dt.timedelta(minutes=65):
        raise ValueError('Evidence must cover a recent 30-65 minute window')
    if not end <= collected <= now + dt.timedelta(seconds=30):
        raise ValueError('Evidence collection time is invalid')
    if now - end > dt.timedelta(minutes=15) or now - collected > dt.timedelta(minutes=15):
        raise ValueError('Evidence expired; collect fresh observations')
    points = evidence.get('points')
    if not isinstance(points, list) or len(points) < 6 or len(points) > 14:
        raise ValueError('Expected 6-14 five-minute memory samples')
    timestamps, values = [], []
    for point in points:
        timestamp, value = utc(point['timestamp']), point['maximum']
        if type(value) not in (int, float) or not math.isfinite(value) or not 0 <= value < 70:
            raise ValueError('Insufficient measured Nano memory headroom')
        if not start <= timestamp <= end:
            raise ValueError('Memory sample falls outside the declared window')
        timestamps.append(timestamp)
        values.append(value)
    timestamps.sort()
    if len(set(timestamps)) != len(timestamps) or timestamps[-1] - timestamps[0] < dt.timedelta(minutes=25):
        raise ValueError('Memory observations are duplicated or too sparse')
    if any(b-a > dt.timedelta(minutes=10) for a,b in zip(timestamps, timestamps[1:])) or end-timestamps[-1] > dt.timedelta(minutes=10):
        raise ValueError('Memory observations have gaps or stale final sample')
    peak = evidence.get('peak_percent')
    if type(peak) not in (int, float) or peak != max(values):
        raise ValueError('Evidence peak does not match its samples')
    return max(values)


def validated_domains(service):
    domains = service.get('publicDomainNames')
    if domains is None:
        domains = {}
    if not isinstance(domains, dict) or len(domains) > 1:
        raise ValueError('Malformed dormant domain mappings')
    if any(not isinstance(key, str) or not key.strip() or value != ['search.thonbecker.biz'] for key, value in domains.items()):
        raise ValueError('Unexpected dormant domain mapping')
    return copy.deepcopy(domains)


def validate_service(service, expected_version):
    if service.get('containerServiceName') != SERVICE or service.get('power') != 'nano' or service.get('scale') != 1:
        raise ValueError('Unexpected service topology')
    dep = service.get('currentDeployment') or {}
    if service.get('state') != 'RUNNING' or dep.get('state') != 'ACTIVE' or dep.get('version') != expected_version:
        raise ValueError('Expected ACTIVE deployment is not current')
    if service.get('nextDeployment') is not None or dep.get('publicEndpoint') is not None:
        raise ValueError('Origin must be private and free of pending deployments')
    validated_domains(service)
    containers = dep.get('containers') or {}
    if set(containers) != {'searxng', 'cloudflared'}:
        raise ValueError('Expected two-container baseline; repeat rollouts require review')
    for name, container in containers.items():
        if not isinstance(container.get('image'), str) or not container['image'].startswith(REPOSITORY + ':') and not container['image'].startswith(REPOSITORY + '@sha256:'):
            raise ValueError('Unexpected baseline image repository')
        # A port declaration alone is not public; only publicEndpoint exposes
        # it. Preserve any existing declaration rather than mutate the baseline.
    app_env = containers['searxng'].get('environment') or {}
    allowed = {'SEARXNG_SECRET', 'SEARXNG_SETTINGS_PATH', 'SEARXNG_BASE_URL', 'SEARXNG_LIMITER', 'SEARXNG_IMAGE_PROXY'}
    if set(app_env) != allowed or app_env.get('SEARXNG_SETTINGS_PATH') != '/opt/searxng/settings.yml' or app_env.get('SEARXNG_BASE_URL') != 'https://search.thonbecker.biz/' or app_env.get('SEARXNG_IMAGE_PROXY') != 'true' or app_env.get('SEARXNG_LIMITER') not in ('true', 'false'):
        raise ValueError('Baseline runtime settings differ from the tested contract')
    if set(containers['cloudflared'].get('environment') or {}) != {'TUNNEL_TOKEN'}:
        raise ValueError('Unexpected connector environment')
    if any(c.get('command') for c in containers.values()):
        raise ValueError('Runtime command override is outside the tested image contract')
    if not containers['searxng'].get('environment', {}).get('SEARXNG_SECRET') or not containers['cloudflared'].get('environment', {}).get('TUNNEL_TOKEN'):
        raise ValueError('Rotated credentials are not injected in baseline')
    return copy.deepcopy(containers)


def bind_evidence(evidence, service):
    created = utc(service['currentDeployment']['createdAt'])
    if utc(evidence['window_start']) < created:
        raise ValueError('Collect the complete memory window after this deployment was created')


def service_now():
    services = aws('lightsail', 'get-container-services', {'serviceName': SERVICE})['containerServices']
    if len(services) != 1:
        raise RuntimeError('Unexpected service response')
    return services[0]


def validate_image(image):
    if re.fullmatch(re.escape(REPOSITORY) + r'@sha256:[0-9a-f]{64}', image) is None:
        raise ValueError('Images must be immutable digests in the existing repository')
    return image


def plan(baseline, image, valkey_image, secret, token):
    if not secret or not token or '{{resolve:' in secret or '{{resolve:' in token:
        raise ValueError('Secure credential resolution is unavailable')
    if secret != baseline['searxng']['environment']['SEARXNG_SECRET'] or token != baseline['cloudflared']['environment']['TUNNEL_TOKEN']:
        raise ValueError('Current secret versions and rotated deployment disagree')
    containers = copy.deepcopy(baseline)
    containers['searxng']['image'] = validate_image(image)
    containers['searxng']['environment']['SEARXNG_LIMITER'] = 'true'
    # Explicitly use resolved current credentials; never source injection from
    # old deployment history, and never overwrite other configuration values.
    containers['searxng']['environment']['SEARXNG_SECRET'] = secret
    containers['cloudflared']['environment']['TUNNEL_TOKEN'] = token
    containers['valkey'] = {'image': validate_image(valkey_image)}
    return containers


def canonical_containers(containers):
    result = copy.deepcopy(containers)
    for container in result.values():
        for key, empty in (('command', []), ('environment', {}), ('ports', {})):
            if container.get(key) == empty:
                container.pop(key, None)
    return result


def baseline_fingerprint(service):
    sanitized = copy.deepcopy(service['currentDeployment']['containers'])
    for container in sanitized.values():
        for key in SECRET_KEYS:
            container.get('environment', {}).pop(key, None)
    data = {'containers': sanitized, 'domains': validated_domains(service),
            'version': service['currentDeployment']['version']}
    return hashlib.sha256(json.dumps(data, sort_keys=True).encode()).hexdigest()


def main():
    if (os.environ.get('GITHUB_REPOSITORY') != 'SnapPetal/home-web' or
        os.environ.get('GITHUB_EVENT_NAME') != 'workflow_dispatch' or
        os.environ.get('GITHUB_REF') != 'refs/heads/main' or
        os.environ.get('ROLLOUT_CONFIRMATION') != CONFIRM or
        os.environ.get('GITHUB_SHA') != os.environ.get('EXPECTED_SOURCE_SHA')):
        raise RuntimeError('Only the reviewed manual main rollout is permitted')
    expected = int(os.environ['EXPECTED_DEPLOYMENT_VERSION'])
    evidence = json.loads(os.environ['CAPACITY_EVIDENCE'])
    peak = validate_evidence(evidence, expected)
    identity = aws('sts', 'get-caller-identity', {})
    if identity.get('Account') != ACCOUNT or ':assumed-role/GitHubActionsHomeWebProdDeploy/' not in identity.get('Arn', ''):
        raise RuntimeError('Unexpected deployment principal')
    current = service_now()
    baseline = validate_service(current, expected)
    bind_evidence(evidence, current)
    if sys.argv[1:] == ['preflight']:
        Path(os.environ['RUNNER_TEMP'], 'searxng-baseline.sha256').write_text(baseline_fingerprint(current))
        print(json.dumps({'stage':'preflight_passed', 'version':expected, 'memory_peak_percent':peak}))
        return
    if sys.argv[1:] not in (['submit'], ['resolve-preflight']):
        raise RuntimeError('Unknown operation')
    fingerprint = Path(os.environ['RUNNER_TEMP'], 'searxng-baseline.sha256').read_text()
    if baseline_fingerprint(current) != fingerprint:
        raise RuntimeError('Baseline changed while building images')
    if sys.argv[1:] == ['resolve-preflight']:
        return
    desired = plan(baseline, os.environ['SEARXNG_IMAGE'], os.environ['VALKEY_IMAGE'],
                   os.environ['SECRET'], os.environ['TUNNEL_TOKEN'])
    fresh = service_now()
    if validate_service(fresh, expected) != baseline or baseline_fingerprint(fresh) != fingerprint:
        raise RuntimeError('Baseline changed immediately before submission')
    validate_evidence(evidence, expected)
    # One submission, never a retry. Even on timeout, discover state instead.
    version = None
    try:
        response = aws('lightsail', 'create-container-service-deployment', {'serviceName':SERVICE, 'containers':desired})
        version = ((response.get('containerService') or {}).get('nextDeployment') or {}).get('version')
        if type(version) is not int or version <= expected:
            version = None
    except Exception:
        print(json.dumps({'stage':'reconciling_uncertain_submission'}))
    deadline = time.monotonic() + 900
    while time.monotonic() < deadline:
        try:
            live = service_now()
        except Exception:
            time.sleep(15)
            continue
        if live.get('power') != 'nano' or live.get('scale') != 1 or validated_domains(live) != validated_domains(current):
            raise RuntimeError('Service topology or domains changed during rollout')
        for key in ('currentDeployment', 'nextDeployment'):
            dep = live.get(key) or {}
            if dep.get('publicEndpoint') is not None:
                raise RuntimeError('Public origin detected during rollout')
            if canonical_containers(dep.get('containers') or {}) == canonical_containers(desired) and type(dep.get('version')) is int and dep['version'] > expected:
                if version is not None and version != dep['version']:
                    raise RuntimeError('Multiple matching deployments require review')
                version = dep['version']
                if dep.get('state') == 'FAILED':
                    raise RuntimeError('Deployment failed; preserve rotated credentials for recovery')
                if key == 'currentDeployment' and dep.get('state') == 'ACTIVE' and live.get('state') == 'RUNNING':
                    print(json.dumps({'stage':'deployment_active', 'version':version, 'prior_version':expected,
                        'searxng_image':os.environ['SEARXNG_IMAGE'], 'valkey_image':os.environ['VALKEY_IMAGE'],
                        'verification':'Application, Access and runtime metrics checks remain required'}))
                    return
        time.sleep(15)
    raise RuntimeError('Submission outcome remains unresolved; inspect metadata before any retry')


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # Includes SDK/CLI/JSON/timeouts: never print traceback or payload.
        print('Scoped SearXNG rollout stopped; inspect safe metadata before retry.', file=sys.stderr)
        sys.exit(1)
