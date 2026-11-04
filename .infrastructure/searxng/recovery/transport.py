import copy, fcntl, json, os, subprocess, urllib.request

ACCOUNT = '664759038511'

REGION = 'us-east-1'

SERVICE = 'searxng'

CF_ACCOUNT = '44b827831d68eb00760766508412b4c9'

TUNNEL = '7e2b46cc-cc1e-4c3e-b909-7d8e85647bda'

SECRET = 'arn:aws:secretsmanager:us-east-1:664759038511:secret:searxng/secret-nNV0jz'

TUNNEL_SECRET = 'arn:aws:secretsmanager:us-east-1:664759038511:secret:searxng/cloudflare-tunnel-Xc1rZb'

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
