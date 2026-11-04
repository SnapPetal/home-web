"""Read-only automatic capacity evidence, bound to a once-captured baseline."""
import datetime as dt
import json
import os

STAGE = "capacity_baseline"
from pathlib import Path
import scoped_rollout as r


def path():
    return Path(os.environ['RUNNER_TEMP'],'searxng-baseline.json')


def capture(current):
    version=(current.get('currentDeployment') or {}).get('version')
    if type(version) is not int or version < 1: raise ValueError('Invalid ACTIVE version')
    r.validate_service(current,version)
    snapshot={'version':version,'fingerprint':r.baseline_fingerprint(current),
              'created_at':current['currentDeployment']['createdAt'],
              'source_sha':os.environ['GITHUB_SHA'],'run_id':os.environ['GITHUB_RUN_ID'],
              'run_attempt':os.environ['GITHUB_RUN_ATTEMPT']}
    # Exclusive creation: a later phase cannot silently rebase the approved run.
    with path().open('x') as out:json.dump(snapshot,out)
    return snapshot


def load():
    snapshot=json.loads(path().read_text())
    if snapshot.get('source_sha')!=os.environ['GITHUB_SHA'] or snapshot.get('run_id')!=os.environ['GITHUB_RUN_ID'] or snapshot.get('run_attempt')!=os.environ['GITHUB_RUN_ATTEMPT']:
        raise ValueError('Baseline belongs to another run')
    if type(snapshot.get('version')) is not int or snapshot['version']<1:raise ValueError('Invalid baseline')
    return snapshot


def same(current,snapshot):
    baseline=r.validate_service(current,snapshot['version'])
    if r.baseline_fingerprint(current)!=snapshot['fingerprint'] or current['currentDeployment']['createdAt']!=snapshot['created_at']:
        raise ValueError('Original deployment baseline changed')
    return baseline


def collect(current,snapshot,identity,now=None):
    now=now or dt.datetime.now(dt.timezone.utc)
    end=dt.datetime.fromtimestamp(int(now.timestamp())//300*300,dt.timezone.utc)
    start=end-dt.timedelta(minutes=30)
    if start<r.utc(snapshot['created_at']):raise ValueError('Complete post-deployment memory window not yet available')
    response=r.aws('lightsail','get-container-service-metric-data',{
        'serviceName':r.SERVICE,'metricName':'MemoryUtilization','period':300,
        'statistics':['Maximum'],'startTime':start.isoformat(),'endTime':end.isoformat()})
    if response.get('metricName')!='MemoryUtilization' or not isinstance(response.get('metricData'),list):raise ValueError('Wrong metric response')
    points=[];seen=set()
    for point in response['metricData']:
        timestamp=r.utc(point['timestamp'])
        # The API may return the boundary bucket. Never use the incomplete one.
        if not start<=timestamp<end:continue
        if timestamp.timestamp()%300 or timestamp in seen or point.get('unit')!='Percent':raise ValueError('Malformed metric bucket')
        seen.add(timestamp);points.append({'timestamp':timestamp.isoformat(),'maximum':point.get('maximum')})
    if seen!={start+dt.timedelta(seconds=300*i) for i in range(6)}:raise ValueError('Incomplete memory window')
    evidence={'account':r.ACCOUNT,'region':r.REGION,'service':r.SERVICE,
        'deployment_version':snapshot['version'],'source_principal':identity['Arn'],
        'metric':'MemoryUtilization','statistic':'Maximum','period':300,
        'window_start':start.isoformat(),'window_end':end.isoformat(),
        'collected_at':now.isoformat(),'points':points,
        'peak_percent':max(p['maximum'] for p in points)}
    peak=r.validate_evidence(evidence,snapshot['version'],now)
    r.bind_evidence(evidence,current)
    return evidence,peak


def _check(snapshot=None):
    global STAGE
    STAGE="capacity_baseline"
    snapshot=snapshot or load()
    STAGE="capacity_identity"
    identity=r.aws('sts','get-caller-identity',{})
    if identity.get('Account')!=r.ACCOUNT or ':assumed-role/GitHubActionsHomeWebProdDeploy/' not in identity.get('Arn',''):raise ValueError('Unexpected metric reader')
    STAGE="capacity_baseline"
    current=r.service_now();baseline=same(current,snapshot)
    STAGE="capacity_metric_read_or_validation"
    evidence,peak=collect(current,snapshot,identity)
    STAGE="capacity_postread_revalidation"
    fresh=r.service_now()
    if same(fresh,snapshot)!=baseline:raise ValueError('Baseline changed during metric collection')
    # A slow response must not make an otherwise valid window stale.
    r.validate_evidence(evidence,snapshot['version'])
    return current,baseline,evidence,peak


def check(snapshot=None):
    try:
        return _check(snapshot)
    except Exception:
        # Fixed labels only; no exception text, SDK response or service payload.
        print(json.dumps({'stage':STAGE,'outcome':'blocked'}),flush=True)
        raise RuntimeError('Automatic capacity check blocked') from None
