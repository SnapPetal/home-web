"""Recover only the already-stored November 3 rotation. Default: read-only.

No rotation, secret writes, app-image, IAM, Access, DNS or capacity changes.
Only an explicitly verified same-source connector image repair is permitted.
Secret-bearing responses remain in memory. Never print exceptions or responses.
"""
import copy
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
import uuid
from urllib.parse import urlencode
import transport as t

CURRENT = 72
FAILED = 73
VERSIONS = {t.TUNNEL_SECRET: '2a6b92e7-116e-48ca-be7d-412da77c7129',
            t.SECRET: '5acefe8f-b80f-4afb-ae5d-f818d3b5fa44'}
KEYS = {'searxng': 'SEARXNG_SECRET', 'cloudflared': 'TUNNEL_TOKEN'}
STAGE = 'initializing'
ECR = t.ACCOUNT + '.dkr.ecr.' + t.REGION + '.amazonaws.com/searxng'


def receipt(stage):
    global STAGE
    STAGE = stage
    print(json.dumps({'stage': stage}), flush=True)


def metadata():
    for arn, version in VERSIONS.items():
        meta = t.aws('secretsmanager', 'describe-secret', {'SecretId': arn})
        current = [v for v, stages in (meta.get('VersionIdsToStages') or {}).items()
                   if 'AWSCURRENT' in stages]
        if meta.get('ARN') != arn or meta.get('DeletedDate') or current != [version]:
            raise ValueError('Expected replacement is no longer current')


def stripped(containers):
    result = copy.deepcopy(containers)
    if set(result) != set(KEYS):
        raise ValueError('Unexpected containers')
    for name, key in KEYS.items():
        env = result[name].get('environment') or {}
        if not isinstance(env.get(key), str) or not env[key]:
            raise ValueError('Missing injection')
        del env[key]
    return result


def history():
    return t.aws('lightsail', 'get-container-service-deployments',
                 {'serviceName': t.SERVICE})['deployments']


def connection_ids(records):
    ids = set()
    for record in records or []:
        value = record.get('id')
        if not isinstance(value, str) or str(uuid.UUID(value)) != value:
            raise ValueError('Missing or malformed connector UUID')
        ids.add(value)
    return ids


def healthy_new_clients(records, old):
    active = set()
    for record in records or []:
        ids = connection_ids([record])
        if ids & old:
            continue
        conns = record.get('conns', [])
        if not isinstance(conns,list):
            raise ValueError('Malformed connector connection records')
        live = False
        for connection in conns:
            # Cloudflare Client.id identifies the connector; Connection.id
            # identifies a connection. The pending flag is deprecated and not
            # sufficient evidence that a connector has established connections.
            cid = connection.get('id')
            if not isinstance(cid,str) or str(uuid.UUID(cid)) != cid:
                raise ValueError('Malformed active connection')
            if connection.get('client_id') is not None and connection['client_id'] not in ids:
                raise ValueError('Connection belongs to a different connector')
            if connection.get('is_pending_reconnect') is not True:
                live = True
        if live:
            active.update(ids)
    return active


def read_retry(operation, timeout=90):
    """Only pass read operations, never mutations. Bound retries by a deadline."""
    deadline = time.monotonic() + timeout
    while True:
        try:
            return operation()
        except Exception:
            if time.monotonic() >= deadline:
                raise RuntimeError('Read-only reconciliation unavailable') from None
            time.sleep(10)


def preflight():
    identity = t.aws('sts', 'get-caller-identity', {})
    if identity.get('Account') != t.ACCOUNT or ':assumed-role/GitHubActionsHomeWebProdDeploy/' not in identity.get('Arn', ''):
        raise ValueError('Unexpected principal')
    metadata()
    service = t.current_service()
    baseline = t.validate_service(service, CURRENT)
    domains = t.validate_origin(service)
    deps = history()
    candidates = [d for d in deps if d.get('version') == FAILED]
    if any(type(d.get('version')) is not int or d['version'] > FAILED for d in deps):
        raise ValueError('Newer deployment requires review')
    if len(candidates) != 1 or candidates[0].get('state') != 'FAILED' or candidates[0].get('publicEndpoint') is not None:
        raise ValueError('Expected failed private deployment absent')
    failed = candidates[0]['containers']
    if stripped(baseline) != stripped(failed):
        raise ValueError('Failed deployment includes non-credential changes')
    if any(baseline[n]['environment'][k] == failed[n]['environment'][k] for n,k in KEYS.items()):
        raise ValueError('Both intended replacements must differ')
    tunnel = t.cf('GET')
    if tunnel.get('id') != t.TUNNEL or tunnel.get('name') != t.SERVICE or tunnel.get('deleted_at'):
        raise ValueError('Wrong tunnel')
    config = t.cf('GET', '/configurations')
    ingress = (config.get('config') or {}).get('ingress') or []
    if not any(r.get('hostname') == 'search.thonbecker.biz' and r.get('service') == 'http://localhost:8080' for r in ingress):
        raise ValueError('Wrong tunnel origin')
    old = connection_ids(t.cf('GET', '/connections'))
    return baseline, failed, domains, old, config


def evidence(path, approved_digest):
    raw = Path(path).read_bytes()
    if not re.fullmatch('[0-9a-f]{64}', approved_digest or '') or hashlib.sha256(raw).hexdigest() != approved_digest:
        raise ValueError('Unreviewed cause-resolution evidence')
    e = json.loads(raw)
    if e.get('service') != t.SERVICE or e.get('failed_deployment') != FAILED or e.get('current_deployment') != CURRENT:
        raise ValueError('Evidence targets another deployment')
    if e.get('resolved') is not True or not all(isinstance(e.get(k), str) and e[k].strip() for k in ('cause', 'resolution', 'verification_source', 'reviewer')):
        raise ValueError('Cause and verified resolution required; no blind retry')
    verified = dt.datetime.fromisoformat(e['verified_at'].replace('Z', '+00:00'))
    age = dt.datetime.now(dt.timezone.utc) - verified
    if not dt.timedelta(0) <= age <= dt.timedelta(minutes=30):
        raise ValueError('Resolution evidence is stale')
    image = e.get('restored_connector_image')
    if image is not None and re.fullmatch(re.escape(ECR) + r'@sha256:[0-9a-f]{64}', image) is None:
        raise ValueError('Restored image must be an immutable existing-repository digest')
    return e


def desired(baseline, failed, app, token, restored_image=None):
    if any(not v or '{{resolve:' in v for v in (app, token)):
        raise ValueError('Unresolved replacement')
    result = copy.deepcopy(baseline)
    # Injection comes solely from asm-exec, never from deployment history.
    result['searxng']['environment']['SEARXNG_SECRET'] = app
    result['cloudflared']['environment']['TUNNEL_TOKEN'] = token
    if result != failed:
        raise ValueError('Resolved replacement differs from intended deployment')
    # Optional repair must be explicitly included in reviewed evidence. It is
    # the same reviewed source/version, not proof of byte-identical lost image.
    if restored_image is not None:
        if re.fullmatch(re.escape(ECR) + r'@sha256:[0-9a-f]{64}', restored_image) is None:
            raise ValueError('Invalid immutable restored image')
        result['cloudflared']['image'] = restored_image
    return result


def guard(baseline, domains, config):
    metadata()
    if t.validate_service(t.current_service(), CURRENT, domains) != baseline:
        raise ValueError('Baseline drift')
    if t.cf('GET', '/configurations') != config:
        raise ValueError('Tunnel configuration drift')
    if any(d.get('version', 0) > FAILED for d in history()):
        raise ValueError('Another recovery has already been attempted')


def wait_active(wanted, domains, timeout=900):
    deadline = time.monotonic() + timeout
    found = None
    while time.monotonic() < deadline:
        try:
            state = t.current_service()
            deps = history()
        except Exception:
            time.sleep(15)
            continue
        t.validate_origin(state, domains)
        if state.get('power') != 'nano' or state.get('scale') != 1:
            raise ValueError('Capacity drift')
        newer = [d for d in deps if d.get('version', 0) > FAILED]
        if len(newer) > 1 or any(d.get('containers') != wanted or d.get('publicEndpoint') is not None for d in newer):
            raise ValueError('Concurrent or mismatched deployment')
        if newer:
            found = newer[0]['version']
            if newer[0].get('state') == 'FAILED':
                raise ValueError('Recovery failed; do not repeat')
            if (state.get('currentDeployment') or {}).get('version') == found and state.get('state') == 'RUNNING':
                if t.validate_service(state, found, domains) == wanted:
                    return found
        time.sleep(15)
    raise ValueError('Submission outcome unresolved; never resubmit automatically')


def finish_connections(wanted, version, domains, old, config, timeout=180):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            records = t.cf('GET', '/connections')
            tunnel = t.cf('GET')
        except Exception:
            time.sleep(10)
            continue
        connected = connection_ids(records)
        if tunnel.get('status') == 'healthy' and healthy_new_clients(records, old):
            break
        time.sleep(10)
    else:
        raise ValueError('New connector not healthy; old connections retained')
    if t.validate_service(read_retry(t.current_service), version, domains) != wanted or read_retry(lambda:t.cf('GET', '/configurations')) != config:
        raise ValueError('Post-deployment drift')
    read_retry(metadata)
    # Each old connector is targeted once. Never tunnel-wide disconnect.
    for client in sorted(old & connected):
        try:
            t.cf('DELETE', '/connections?' + urlencode({'client_id': client}))
        except Exception:
            # Ambiguous deletion: stop issuing mutations and reconcile below.
            break
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            records = t.cf('GET', '/connections')
            tunnel = t.cf('GET')
        except Exception:
            time.sleep(10)
            continue
        connected = connection_ids(records)
        if tunnel.get('status') == 'healthy' and healthy_new_clients(records, old) and not connected & old:
            if t.validate_service(read_retry(t.current_service), version, domains) != wanted or read_retry(lambda:t.cf('GET', '/configurations')) != config:
                raise ValueError('Final drift')
            read_retry(metadata)
            return
        time.sleep(10)
    raise ValueError('Old connector retirement unresolved; do not repeat DELETE')


def main():
    if os.environ.get('GITHUB_REPOSITORY') != 'SnapPetal/home-web' or os.environ.get('GITHUB_REF') != 'refs/heads/main' or os.environ.get('GITHUB_EVENT_NAME') != 'workflow_dispatch':
        raise ValueError('Reviewed manual main workflow required')
    receipt('metadata_preflight')
    baseline, failed, domains, old, config = preflight()
    if '--execute-resolved' not in sys.argv:
        # This mode never invokes asm-exec or requests secret values.
        receipt('read_only_preflight_passed_secret_access_not_tested')
        return
    reviewed = evidence(os.environ['CAUSE_RESOLUTION_EVIDENCE'], os.environ['REVIEWED_EVIDENCE_SHA256'])
    if os.environ.get('RECOVERY_APPROVED') != 'resume-existing-searxng-rotation-73':
        raise ValueError('Explicit recovery approval missing')
    restored = reviewed.get('restored_connector_image')
    if restored:
        details = t.aws('ecr','describe-images',{'repositoryName':'searxng','imageIds':[{'imageDigest':restored.split('@')[1]}]})['imageDetails']
        if len(details) != 1 or details[0].get('imageDigest') != restored.split('@')[1]:
            raise ValueError('Reviewed restored image is absent')
    wanted = desired(baseline, failed, os.environ.pop('RECOVERY_APP_SECRET', ''), os.environ.pop('RECOVERY_TUNNEL_TOKEN', ''), restored)
    guard(baseline, domains, config)
    # Include every still-established pre-recovery connector immediately before
    # submission, including transient connections from failed deployment 73.
    old.update(connection_ids(t.cf('GET', '/connections')))
    receipt('submitting_single_verified_rotation_recovery')
    try:
        t.aws('lightsail', 'create-container-service-deployment', {'serviceName':t.SERVICE, 'containers':wanted})
    except Exception:
        receipt('reconciling_uncertain_submission_no_retry')
    version = wait_active(wanted, domains)
    receipt('recovery_active_checking_new_connector')
    finish_connections(wanted, version, domains, old, config)
    receipt('recovery_verified_no_old_connections')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        print(json.dumps({'stage':STAGE, 'outcome':'blocked_or_uncertain'}), flush=True)
        sys.exit(1)
