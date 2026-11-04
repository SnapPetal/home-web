"""No-delete workflow admission: at most twenty published image digests.

This is not an AWS quota or cleanup executor. Uncontrolled writers can race it.
No image is removed, so existing rollback images are retained unchanged.
"""
import json
import os
from pathlib import Path
import re
import sys
import scoped_rollout as rollout

CAP = 20
DIGEST = re.compile(r'sha256:[0-9a-f]{64}')


def inventory(call):
    images = {}; seen_tokens = set(); token = None
    for _ in range(100):
        params = {'repositoryName':'searxng','maxResults':100,'filter':{'imageStatus':'ANY'}}
        if token: params['nextToken'] = token
        response = call('ecr','describe-images',params)
        rows = response.get('imageDetails')
        if not isinstance(rows,list): raise ValueError('Incomplete registry inventory')
        for row in rows:
            if row.get('imageStatus') != 'ACTIVE':
                raise ValueError('Archived, activating or unknown image status needs review')
            digest = row.get('imageDigest')
            if not isinstance(digest,str) or not DIGEST.fullmatch(digest): raise ValueError('Malformed image digest')
            tags = row.get('imageTags',[])
            if not isinstance(tags,list) or any(not isinstance(t,str) or not t for t in tags): raise ValueError('Malformed tags')
            if digest in images and images[digest] != set(tags): raise ValueError('Inventory changed across pages')
            images[digest] = set(tags)
        token = response.get('nextToken')
        if token is None or token == "" and isinstance(token,str): return images
        if not isinstance(token,str) or token in seen_tokens: raise ValueError('Invalid inventory pagination')
        seen_tokens.add(token)
    raise ValueError('Inventory exceeds bounded pagination')


def admit(images, reserve, baseline, tags):
    if type(reserve) is not int or not 0 <= reserve <= 2: raise ValueError('Invalid reservation')
    if len(images)+reserve > CAP: raise ValueError('Registry capacity unavailable; no deletion authorized')
    # Verify all current runtime images still exist, including restored connector.
    for container in baseline.values():
        image = container['image']
        if image.startswith(rollout.REPOSITORY+'@'):
            matches = [image.split('@',1)[1]] if image.split('@',1)[1] in images else []
        elif image.startswith(rollout.REPOSITORY+':'):
            tag = image[len(rollout.REPOSITORY)+1:]
            matches = [d for d, ts in images.items() if tag in ts]
        else: raise ValueError('Unrecognized runtime image')
        if len(matches)!=1 or not images[matches[0]]: raise ValueError('Current runtime image missing or untagged')
    for tag in tags:
        if any(tag in ts for ts in images.values()): raise ValueError('Build tag already exists; do not repush')


def main():
    if os.environ.get('GITHUB_REF')!='refs/heads/main' or os.environ.get('GITHUB_EVENT_NAME')!='workflow_dispatch' or os.environ.get('GITHUB_REPOSITORY')!='SnapPetal/home-web' or os.environ.get('GITHUB_SHA')!=os.environ.get('EXPECTED_SOURCE_SHA') or os.environ.get('ROLLOUT_CONFIRMATION')!=rollout.CONFIRM:
        raise ValueError('Reviewed main workflow required')
    expected = int(os.environ['EXPECTED_DEPLOYMENT_VERSION'])
    current = rollout.service_now()
    baseline = rollout.validate_service(current,expected)
    if rollout.baseline_fingerprint(current) != Path(os.environ['RUNNER_TEMP'],'searxng-baseline.sha256').read_text():
        raise ValueError('Baseline changed before registry write')
    evidence = json.loads(os.environ['CAPACITY_EVIDENCE'])
    rollout.validate_evidence(evidence,expected)
    rollout.bind_evidence(evidence,current)
    images = inventory(rollout.aws)
    reserve = int(sys.argv[1])
    admit(images,reserve,baseline,sys.argv[2:])
    print(json.dumps({'stage':'registry_admission','digest_count':len(images),'reserved_max_new':reserve,'cap':CAP,'deletions':0}))


if __name__=='__main__':
    try: main()
    except BaseException:
        print(json.dumps({'stage':'registry_admission','outcome':'blocked'}));sys.exit(1)
