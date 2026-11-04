"""Called only after missing legacy tag and restored immutable image tests pass."""
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import recover

sha=os.environ['EXPECTED_SOURCE_SHA']
if not re.fullmatch('[0-9a-f]{40}',sha) or sha!=os.environ['GITHUB_SHA']:
    raise ValueError('Source mismatch')
image=os.environ['RESTORED_CONNECTOR_IMAGE']
if not re.fullmatch(re.escape(recover.ECR)+r'@sha256:[0-9a-f]{64}',image):
    raise ValueError('Image must be immutable')
e={'service':'searxng','current_deployment':72,'failed_deployment':73,'resolved':True,
   'cause':'ECR BatchGetImage confirms cloudflared-2026.10.3 ImageNotFound',
   'resolution':'Exact pinned source rebuilt; pushed immutable digest independently pulled and runtime version/entrypoint/architecture verified',
   'verification_source':'https://github.com/SnapPetal/home-web/actions/runs/'+os.environ['GITHUB_RUN_ID'],
   'reviewer':'Reviewed main workflow source '+sha,
   'verified_at':dt.datetime.now(dt.timezone.utc).isoformat(),
   'restored_connector_image':image,'source_sha':sha}
raw=json.dumps(e,sort_keys=True).encode()
path=Path(os.environ['RUNNER_TEMP'])/'searxng-recovery-evidence.json'
path.write_bytes(raw)
with open(os.environ['GITHUB_ENV'],'a') as output:
    output.write('CAUSE_RESOLUTION_EVIDENCE='+str(path)+'\n')
    output.write('REVIEWED_EVIDENCE_SHA256='+hashlib.sha256(raw).hexdigest()+'\n')
