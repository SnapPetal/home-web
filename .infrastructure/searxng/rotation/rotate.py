#!/usr/bin/env python3
"""One approved rotation, secrets confined to this runner process.

No GetSecretValue, secret-bearing stdout, shell tracing, uploads or new IAM.
The old image/config baseline is retained; exposed credentials are never rollback targets.
"""
import base64
import copy
import fcntl
import datetime
import json
import os
import secrets
import subprocess
import sys
import time
import urllib.request
import uuid

ACCOUNT = '664759038511'
REGION = 'us-east-1'
SERVICE = 'searxng'
CF_ACCOUNT = '44b827831d68eb00760766508412b4c9'
TUNNEL = '7e2b46cc-cc1e-4c3e-b909-7d8e85647bda'
SECRET = 'arn:aws:secretsmanager:us-east-1:664759038511:secret:searxng/secret-nNV0jz'
TUNNEL_SECRET = 'arn:aws:secretsmanager:us-east-1:664759038511:secret:searxng/cloudflare-tunnel-Xc1rZb'
STAGE = 'initialization'


def receipt(stage, **fields):
    global STAGE
    STAGE = stage
    # Callers pass only fixed labels, integers and non-secret version IDs.
    print(json.dumps({'stage': stage, **fields}), flush=True)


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
             '--cli-input-json', f'file:///proc/self/fd/{fd}', '--output', 'json'],
            pass_fds=(fd,), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, check=False, timeout=120,
            env={**os.environ, 'AWS_MAX_ATTEMPTS': '1', 'AWS_PAGER': ''})
    finally:
        os.close(fd)
    if p.returncode:
        raise RuntimeError('AWS operation failed; inspect non-secret metadata before retry')
    return json.loads(p.stdout)


def cf(method, suffix='', body=None):
    request = urllib.request.Request(
        f'https://api.cloudflare.com/client/v4/accounts/{CF_ACCOUNT}/cfd_tunnel/{TUNNEL}{suffix}',
        data=None if body is None else json.dumps(body).encode(), method=method,
        headers={'Authorization':'Bearer '+os.environ['CLOUDFLARE_API_TOKEN'],
                 'Content-Type':'application/json'})
    with urllib.request.urlopen(request, timeout=45) as response:
        payload = json.load(response)
    if not payload.get('success'):
        raise RuntimeError('Cloudflare operation failed')
    return payload.get('result')


def current_service():
    services = aws('lightsail', 'get-container-services', {'serviceName': SERVICE})['containerServices']
    if len(services) != 1 or services[0].get('containerServiceName') != SERVICE:
        raise RuntimeError('Unexpected service identity')
    return services[0]


def validate_origin(service, expected_domains=None):
    # Custom domain mappings are dormant without a deployment public endpoint.
    # AWS ContainerService docs: the default URL returns 404 in that state.
    for key in ('currentDeployment', 'nextDeployment'):
        deployment = service.get(key)
        if deployment is None:
            continue
        if not isinstance(deployment, dict):
            raise RuntimeError('Malformed deployment metadata')
        if deployment.get('publicEndpoint') is not None:
            raise RuntimeError('Origin is not tunnel-only')
    domains = service.get('publicDomainNames')
    if domains is None:
        domains = {}
    if not isinstance(domains, dict) or len(domains) > 1:
        raise RuntimeError('Unexpected public domain mapping')
    for names in domains.values():
        if not isinstance(names, list) or names != ['search.thonbecker.biz']:
            raise RuntimeError('Unexpected public domain mapping')
    if expected_domains is not None and domains != expected_domains:
        raise RuntimeError('Public domain mapping changed')
    return copy.deepcopy(domains)


def validate_service(service, expected_version, expected_domains=None):
    dep = service.get('currentDeployment') or {}
    if service.get('state') != 'RUNNING' or dep.get('state') != 'ACTIVE':
        raise RuntimeError('Service must already be healthy')
    if service.get('power') != 'nano' or service.get('scale') != 1:
        raise RuntimeError('Unexpected service topology')
    if dep.get('version') != expected_version or service.get('nextDeployment'):
        raise RuntimeError('Deployment changed or another deployment is pending')
    validate_origin(service, expected_domains)
    containers = dep.get('containers') or {}
    if set(containers) != {'searxng', 'cloudflared'}:
        raise RuntimeError('Unexpected current containers')
    for name in containers:
        if not containers[name].get('image'):
            raise RuntimeError('Missing image reference')
    if not containers['searxng'].get('environment', {}).get('SEARXNG_SECRET'):
        raise RuntimeError('Current SearXNG secret injection missing')
    if not containers['cloudflared'].get('environment', {}).get('TUNNEL_TOKEN'):
        raise RuntimeError('Current tunnel token injection missing')
    return copy.deepcopy(containers)


def connection_ids(records):
    return {r.get('client_id') or r.get('id') for r in (records or []) if r.get('client_id') or r.get('id')}


def validate_token(token, expected_secret, previous_token):
    if not isinstance(token, str) or token == previous_token:
        raise RuntimeError('Replacement token is absent or unchanged')
    try:
        decoded = json.loads(base64.b64decode(token + '=' * (-len(token) % 4)))
    except Exception:
        raise RuntimeError('Replacement token format cannot be verified') from None
    if decoded.get('a') != CF_ACCOUNT or decoded.get('t') != TUNNEL or decoded.get('s') != expected_secret:
        raise RuntimeError('Replacement token identity cannot be verified')


def store_replacement(arn, value, label):
    request_id = str(uuid.uuid4())
    receipt('storing_' + label, request_id=request_id)
    try:
        result = aws('secretsmanager', 'put-secret-value', {
            'SecretId':arn, 'ClientRequestToken':request_id, 'SecretString':value})
        if result.get('VersionId') != request_id:
            raise RuntimeError('Secret version does not match submission')
    except Exception:
        # The request ID is idempotent, but do not blindly repeat an unknown write.
        # DescribeSecret can establish whether this exact version became current.
        for _ in range(6):
            try:
                meta = aws('secretsmanager', 'describe-secret', {'SecretId':arn})
            except Exception:
                time.sleep(5)
                continue
            if 'AWSCURRENT' in (meta.get('VersionIdsToStages') or {}).get(request_id, []):
                return request_id
            time.sleep(5)
        raise RuntimeError('Secret write outcome unconfirmed; existing connections retained') from None
    return request_id


def submit_and_wait(containers, baseline, expected, baseline_domains):
    # Refuse to overwrite a concurrent change. Production deployment concurrency
    # is also shared by the workflow, but this check defends external deployers.
    fresh = validate_service(current_service(), expected, baseline_domains)
    if fresh != baseline:
        raise RuntimeError('Baseline changed during rotation; existing connections retained')
    receipt('submitting_credential_only_deployment')
    version = None
    try:
        response = aws('lightsail', 'create-container-service-deployment', {
            'serviceName':SERVICE, 'containers':containers})
        candidate = (response.get('containerService') or {}).get('nextDeployment') or {}
        if candidate.get('containers') not in (None, containers):
            raise RuntimeError('Submission response differs from requested config')
        version = candidate.get('version')
    except Exception:
        # Retain replacements in process while discovering whether submit executed.
        # Never issue another create on an uncertain outcome.
        receipt('reconciling_deployment_submission')
    if isinstance(version, int) and version > expected:
        receipt('deployment_submitted', deployment_version=version)
    else:
        version = None
    deadline = time.monotonic() + 900
    while time.monotonic() < deadline:
        try:
            state = current_service()
        except Exception:
            time.sleep(15)
            continue
        validate_origin(state, baseline_domains)
        candidates = [state.get('currentDeployment') or {}, state.get('nextDeployment') or {}]
        for dep in candidates:
            if dep.get('containers') == containers and isinstance(dep.get('version'), int) and dep['version'] > expected:
                if version is not None and version != dep['version']:
                    raise RuntimeError('Unexpected duplicate deployment; inspect before continuing')
                version = dep['version']
                if dep.get('state') == 'FAILED':
                    raise RuntimeError('Replacement deployment failed; old established connections were not disconnected')
                if dep is candidates[0] and dep.get('state') == 'ACTIVE' and state.get('state') == 'RUNNING':
                    validate_origin(state, baseline_domains)
                    return version
        time.sleep(15)
    raise RuntimeError('Deployment outcome unresolved; old connections were not explicitly disconnected')


def main():
    receipt('checking_workflow_context')
    expected = int(os.environ['EXPECTED_DEPLOYMENT_VERSION'])
    if os.environ.get('GITHUB_REPOSITORY') != 'SnapPetal/home-web':
        raise RuntimeError('Unexpected repository')
    if os.environ.get('GITHUB_EVENT_NAME') != 'workflow_dispatch' or os.environ.get('GITHUB_REF') != 'refs/heads/main':
        raise RuntimeError('Only the reviewed manual main workflow is allowed')
    if not os.environ.get('CLOUDFLARE_API_TOKEN'):
        raise RuntimeError('Production Cloudflare credential is unavailable')
    receipt('reading_aws_identity')
    identity = aws('sts', 'get-caller-identity', {})
    receipt('checking_aws_identity')
    if identity.get('Account') != ACCOUNT or ':assumed-role/GitHubActionsHomeWebProdDeploy/' not in identity.get('Arn', ''):
        raise RuntimeError('Unexpected deployment principal')
    for label, arn in (('searxng', SECRET), ('tunnel', TUNNEL_SECRET)):
        receipt('reading_' + label + '_secret_metadata')
        meta = aws('secretsmanager', 'describe-secret', {'SecretId':arn})
        receipt('checking_' + label + '_secret_metadata')
        if meta.get('ARN') != arn or meta.get('DeletedDate'):
            raise RuntimeError('Unexpected secret metadata')
    receipt('reading_service_baseline')
    service = current_service()
    receipt('checking_service_baseline')
    baseline = validate_service(service, expected)
    baseline_domains = validate_origin(service)
    receipt('reading_tunnel_metadata')
    tunnel = cf('GET')
    receipt('checking_tunnel_metadata')
    if tunnel.get('id') != TUNNEL or tunnel.get('name') != SERVICE or tunnel.get('deleted_at'):
        raise RuntimeError('Unexpected Cloudflare tunnel')
    receipt('reading_tunnel_configuration')
    config = cf('GET', '/configurations')
    receipt('checking_tunnel_configuration')
    ingress = (config.get('config') or {}).get('ingress') or []
    if not any(r.get('hostname') == 'search.thonbecker.biz' and r.get('service') == 'http://localhost:8080' for r in ingress):
        raise RuntimeError('Unexpected tunnel origin')
    receipt('reading_existing_connections')
    old_connections = connection_ids(cf('GET', '/connections'))
    receipt('preflight_verified', previous_deployment_version=expected,
            old_connector_count=len(old_connections))
    if os.environ.get('ROTATION_APPROVED') != '2026-11-03-searxng-two-credentials':
        receipt('dry_run_only')
        return

    # Generate both replacements only after every non-mutating preflight passes.
    new_secret = secrets.token_hex(32)
    new_tunnel_secret = base64.b64encode(secrets.token_bytes(32)).decode()
    if validate_service(current_service(), expected, baseline_domains) != baseline:
        raise RuntimeError('Baseline changed before rotation')
    receipt('rotating_tunnel_token')
    try:
        rotated = cf('PATCH', body={'tunnel_secret':new_tunnel_secret})
        token = (rotated or {}).get('token')
    except Exception:
        token = None
    if not token:
        # Read token only within the runner; verify this particular rotation.
        token = cf('GET', '/token')
    validate_token(token, new_tunnel_secret, baseline['cloudflared']['environment']['TUNNEL_TOKEN'])
    # Capture every pre-replacement connector after old-token admission closes.
    old_connections.update(connection_ids(cf('GET', '/connections')))
    tunnel_version = store_replacement(TUNNEL_SECRET, json.dumps({'tunnelId':TUNNEL,'token':token}), 'tunnel_replacement')
    secret_version = store_replacement(SECRET, new_secret, 'searxng_replacement')
    containers = copy.deepcopy(baseline)
    containers['searxng']['environment']['SEARXNG_SECRET'] = new_secret
    containers['cloudflared']['environment']['TUNNEL_TOKEN'] = token
    # Existing images, ports, command and other environment values are unchanged.
    version = submit_and_wait(containers, baseline, expected, baseline_domains)
    receipt('replacement_deployment_active', deployment_version=version,
            tunnel_secret_version=tunnel_version, searxng_secret_version=secret_version)
    # ACTIVE alone does not prove cloudflared connected to its origin. Confirm
    # a new connector and healthy tunnel before tearing down established paths.
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        try:
            tunnel = cf('GET')
            connected = connection_ids(cf('GET', '/connections'))
        except Exception:
            time.sleep(10)
            continue
        if tunnel.get('status') == 'healthy' and connected.difference(old_connections):
            break
        time.sleep(10)
    else:
        raise RuntimeError('Replacement connector not healthy; existing connections retained')
    if validate_service(current_service(), version, baseline_domains) != containers:
        raise RuntimeError('Replacement changed before connector disconnect')
    receipt('disconnecting_old_connectors')
    try:
        cf('DELETE', '/connections')
    except Exception:
        # Do not repeat an uncertain destructive API call. Establish the outcome
        # by checking that all pre-rotation connectors are gone and new is live.
        receipt('reconciling_connector_disconnect')
    deadline = time.monotonic() + 180
    while time.monotonic() < deadline:
        try:
            tunnel = cf('GET')
            connected = connection_ids(cf('GET', '/connections'))
        except Exception:
            time.sleep(10)
            continue
        if tunnel.get('status') == 'healthy' and connected and not old_connections.intersection(connected):
            if validate_service(current_service(), version, baseline_domains) != containers:
                raise RuntimeError('Replacement changed before final verification')
            receipt('rotation_verified', deployment_version=version,
                    new_connector_count=len(connected), old_connectors_remaining=0)
            return
        time.sleep(10)
    raise RuntimeError('New tunnel connections not verified; investigate without exposing origin')


if __name__ == '__main__':
    try:
        main()
    except BaseException as error:
        # Deliberately no traceback, exception message, response or locals.
        print(json.dumps({'stage':STAGE,'outcome':'blocked_or_uncertain',
                          'error_type':type(error).__name__}), flush=True)
        sys.exit(1)
