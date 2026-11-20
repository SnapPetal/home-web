import copy
import contextlib
import io
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import scoped_rollout as r

class RolloutTest(unittest.TestCase):
    def setUp(self):
        self.now = dt.datetime(2026,11,4,2,tzinfo=dt.timezone.utc)
        self.end = self.now-dt.timedelta(minutes=1)
        self.e = {'account':r.ACCOUNT,'region':r.REGION,'service':r.SERVICE,'deployment_version':73,
            'source_principal':'arn:aws:iam::'+r.ACCOUNT+':user/authorized-reader',
            'metric':'MemoryUtilization','statistic':'Maximum','period':300,
            'window_start':(self.end-dt.timedelta(minutes=60)).isoformat(),
            'window_end':self.end.isoformat(),'collected_at':self.now.isoformat(),'peak_percent':40,
            'points':[{'timestamp':(self.end-dt.timedelta(minutes=5*i)).isoformat(),'maximum':40} for i in range(12)]}
        self.containers={'searxng':{'image':r.REPOSITORY+':old','environment':{
            'SEARXNG_SECRET':'test-only-secret', 'SEARXNG_SETTINGS_PATH':'/opt/searxng/settings.yml',
            'SEARXNG_BASE_URL':'https://search.thonbecker.biz/','SEARXNG_LIMITER':'false','SEARXNG_IMAGE_PROXY':'true'}},
            'cloudflared':{'image':r.REPOSITORY+':cloudflared-2026.10.3','environment':{'TUNNEL_TOKEN':'test-only-token'}}}
        self.service={'containerServiceName':'searxng','power':'nano','scale':1,'state':'RUNNING',
            'publicDomainNames':{'cert':['search.thonbecker.biz']},'currentDeployment':{'state':'ACTIVE','version':73,
                'createdAt':(self.now-dt.timedelta(hours=2)).isoformat(),'containers':self.containers}}
        self.image=r.REPOSITORY+'@sha256:'+'a'*64
        self.valkey=r.REPOSITORY+'@sha256:'+'b'*64

    def test_valid_evidence(self):
        self.assertEqual(r.validate_evidence(self.e,73,self.now),40)
        r.bind_evidence(self.e,self.service)

    def test_evidence_identity(self):
        for key,value in [('account','other'),('region','eu-west-1'),('service','other'),('deployment_version',72),
                          ('metric','CPUUtilization'),('statistic','Average'),('period',60),('source_principal','arn:aws:anything'),
                          ('source_principal','arn:aws:iam::000000000000:user/x')]:
            e=copy.deepcopy(self.e);e[key]=value
            with self.subTest(key=key,value=value),self.assertRaises(ValueError):r.validate_evidence(e,73,self.now)

    def test_evidence_times(self):
        for key,value in [('window_end',(self.now-dt.timedelta(minutes=16)).isoformat()),
                          ('collected_at',(self.now+dt.timedelta(minutes=1)).isoformat()),
                          ('window_start',self.end.isoformat()),('window_start','2026-11-04T01:00:00')]:
            e=copy.deepcopy(self.e);e[key]=value
            with self.subTest(key=key),self.assertRaises(ValueError):r.validate_evidence(e,73,self.now)

    def test_numeric_evidence(self):
        for value in [float('nan'),float('inf'),-1,70,100,True,'40']:
            e=copy.deepcopy(self.e);e['points'][0]['maximum']=value
            with self.subTest(value=value),self.assertRaises(ValueError):r.validate_evidence(e,73,self.now)
        e=copy.deepcopy(self.e);e['peak_percent']=41
        with self.assertRaises(ValueError):r.validate_evidence(e,73,self.now)

    def test_sample_shape(self):
        for points in [self.e['points'][:5],self.e['points'][:1]*6,
                       self.e['points'][:5]+[self.e['points'][-1]],[]]:
            e=copy.deepcopy(self.e);e['points']=points
            with self.assertRaises(ValueError):r.validate_evidence(e,73,self.now)

    def test_evidence_after_deployment(self):
        self.service['currentDeployment']['createdAt']=self.now.isoformat()
        with self.assertRaises(ValueError):r.bind_evidence(self.e,self.service)

    def test_baseline(self):
        self.assertEqual(r.validate_service(self.service,73),self.containers)
        self.containers['searxng']['ports']={'8080':'HTTP'}
        self.assertEqual(r.validate_service(self.service,73),self.containers)

    def test_bad_baseline(self):
        for key,value in [('power','micro'),('scale',2),('state','DEPLOYING'),('nextDeployment',{}),
                          ('containerServiceName','other'),('publicDomainNames',{'x':['other.biz']})]:
            s=copy.deepcopy(self.service);s[key]=value
            with self.subTest(key=key),self.assertRaises(ValueError):r.validate_service(s,73)
        for key,value in [('version',72),('state','FAILED'),('publicEndpoint',{})]:
            s=copy.deepcopy(self.service);s['currentDeployment'][key]=value
            with self.subTest(key=key),self.assertRaises(ValueError):r.validate_service(s,73)

    def test_falsey_and_malformed_domains_rejected(self):
        for domains in ([], False, '', 0, {'':['search.thonbecker.biz']}, {'  ':['search.thonbecker.biz']},
                        {0:['search.thonbecker.biz']}, {'cert':[]}, {'cert':'search.thonbecker.biz'}):
            service=copy.deepcopy(self.service);service['publicDomainNames']=domains
            with self.subTest(domains=domains),self.assertRaises(ValueError):r.validate_service(service,73)
        for domains in (None, {}):
            service=copy.deepcopy(self.service);service['publicDomainNames']=domains
            self.assertEqual(r.validate_service(service,73),self.containers)

    def test_runtime_overrides_blocked(self):
        for key,value in [('SEARXNG_SETTINGS_PATH','/other'),('SEARXNG_VALKEY_URL','valkey://other'),('GRANIAN_HOST','0.0.0.0')]:
            s=copy.deepcopy(self.service);s['currentDeployment']['containers']['searxng']['environment'][key]=value
            with self.assertRaises(ValueError):r.validate_service(s,73)
        s=copy.deepcopy(self.service);s['currentDeployment']['containers']['searxng']['command']=['unsafe']
        with self.assertRaises(ValueError):r.validate_service(s,73)

    def test_exact_plan(self):
        original=copy.deepcopy(self.containers)
        desired=r.plan(self.containers,self.image,self.valkey,'test-only-secret','test-only-token')
        expected=copy.deepcopy(original)
        expected['searxng']['image']=self.image
        expected['searxng']['environment']['SEARXNG_LIMITER']='true'
        expected['valkey']={'image':self.valkey}
        self.assertEqual(desired,expected)
        self.assertEqual(self.containers,original)
        self.assertEqual(desired['cloudflared'],original['cloudflared'])

    def test_image_and_secret_rejection(self):
        for image in [r.REPOSITORY+':tag','other@sha256:'+'a'*64,r.REPOSITORY+'@sha256:no']:
            with self.assertRaises(ValueError):r.validate_image(image)
        for secret,token in [('changed','test-only-token'),('test-only-secret','changed'),('{{resolve:x}}','test-only-token'),('','')]:
            with self.assertRaises(ValueError):r.plan(self.containers,self.image,self.valkey,secret,token)

    def test_fingerprint_no_secret_dependency(self):
        digest=r.baseline_fingerprint(self.service)
        self.containers['searxng']['environment']['SEARXNG_SECRET']='another-test-value'
        self.assertEqual(r.baseline_fingerprint(self.service),digest)
        self.containers['searxng']['image']=self.image
        self.assertNotEqual(r.baseline_fingerprint(self.service),digest)

    def test_aws_memfd_reopen_and_seal(self):
        import fcntl
        def fake_run(argv,**kwargs):
            fd=kwargs['pass_fds'][0]
            path=f'/proc/self/fd/{fd}'
            self.assertIn('file://'+path,argv)
            self.assertEqual(kwargs['stdin'],subprocess.DEVNULL)
            self.assertNotIn('test-payload',str(argv))
            self.assertEqual(json.loads(Path(path).read_text()),{'value':'test-payload'})
            self.assertEqual(json.loads(Path(path).read_text()),{'value':'test-payload'})
            with self.assertRaises(OSError):os.write(fd,b'x')
            self.assertTrue(fcntl.fcntl(fd,getattr(fcntl,'F_GET_SEALS',1034)))
            return subprocess.CompletedProcess(argv,0,b'{"ok":true}',b'')
        with patch.object(r.subprocess,'run',side_effect=fake_run):
            self.assertEqual(r.aws('lightsail','dummy',{'value':'test-payload'}),{'ok':True})

    def test_aws_error_sanitized(self):
        with patch.object(r.subprocess,'run',return_value=subprocess.CompletedProcess([],1,b'',b'test-sensitive-error')):
            with self.assertRaises(RuntimeError) as err:r.aws('lightsail','dummy',{})
        self.assertNotIn('test-sensitive',str(err.exception))

    def run_submission(self, outcome='success'):
        desired=r.plan(self.containers,self.image,self.valkey,'test-only-secret','test-only-token')
        active=copy.deepcopy(self.service)
        active['currentDeployment'].update(version=74,containers=copy.deepcopy(desired))
        if outcome=='normalized':active['currentDeployment']['containers']['valkey'].update(command=[],ports={},environment={})
        if outcome=='failed':active['currentDeployment']['state']='FAILED'
        with tempfile.TemporaryDirectory() as tmp:
            Path(tmp,'searxng-baseline.json').write_text(json.dumps({'version':73,'fingerprint':r.baseline_fingerprint(self.service),'source_sha':'a'*40,'run_id':'1','run_attempt':'1','created_at':self.service['currentDeployment']['createdAt']}))
            env={'GITHUB_REPOSITORY':'SnapPetal/home-web','GITHUB_EVENT_NAME':'workflow_dispatch',
                'GITHUB_REF':'refs/heads/main','GITHUB_SHA':'a'*40,'EXPECTED_SOURCE_SHA':'a'*40,
                'ROLLOUT_CONFIRMATION':r.CONFIRM,'EXPECTED_DEPLOYMENT_VERSION':'73',
                'GITHUB_RUN_ID':'1','GITHUB_RUN_ATTEMPT':'1','RUNNER_TEMP':tmp,
                'SEARXNG_IMAGE':self.image,'VALKEY_IMAGE':self.valkey,
                'SECRET':'test-only-secret','TUNNEL_TOKEN':'test-only-token'}
            calls=[]
            def fake_aws(service,operation,params):
                calls.append((service,operation,params))
                if service=='sts':return {'Account':r.ACCOUNT,'Arn':'arn:aws:sts::'+r.ACCOUNT+':assumed-role/GitHubActionsHomeWebProdDeploy/test'}
                self.assertEqual(operation,'create-container-service-deployment')
                self.assertEqual(params,{'serviceName':'searxng','containers':desired})
                if outcome in ('uncertain','timeout'):raise TimeoutError('test-sensitive-payload')
                return {'containerService':{'nextDeployment':{'version':74}}}
            output=io.StringIO()
            with patch.dict(os.environ,env,clear=True), patch.object(r.sys,'argv',['script','submit']), \
                 patch.object(r,'validate_evidence',return_value=40), patch('capacity.check',return_value=(self.service,self.containers,self.e,40)), patch.object(r,'aws',side_effect=fake_aws), \
                 patch.object(r,'service_now',side_effect=[self.service,active]), \
                 patch.object(r.time,'monotonic',side_effect=[0,1000] if outcome=='timeout' else [0,1]), \
                 contextlib.redirect_stdout(output):
                if outcome in ('failed','timeout'):
                    with self.assertRaises(RuntimeError):r.main()
                else:r.main()
            self.assertEqual(len([c for c in calls if c[1]=='create-container-service-deployment']),1)
            self.assertNotIn('test-only-secret',output.getvalue())
            self.assertNotIn('test-only-token',output.getvalue())
            self.assertNotIn('test-sensitive',output.getvalue())
            if outcome not in ('failed','timeout'):self.assertIn('deployment_active',output.getvalue())

    def test_submission_success(self):self.run_submission()
    def test_normalized_api_response(self):self.run_submission('normalized')
    def test_normalizer_preserves_nonempty_fields(self):
        self.assertNotEqual(r.canonical_containers({'valkey':{'image':self.valkey,'ports':{'6379':'TCP'}}}),r.canonical_containers({'valkey':{'image':self.valkey}}))
    def test_uncertain_submission_reconciled_without_retry(self):self.run_submission('uncertain')
    def test_submission_timeout_never_retried(self):self.run_submission('timeout')
    def test_failed_deployment_stops(self):self.run_submission('failed')

    def test_broad_routing_is_only_targeted_change(self):
        root=Path(__file__).resolve().parents[3]
        source=(root/'.github/workflows/deploy.yml').read_text()
        start=source.index('      # SearXNG image/runtime rollout')
        end=source.index('      # Museum image',start)
        block=source[start:end]
        untouched=source[:start]+source[end:]
        # Approved deployment isolation replaces the broad/admin deployment with
        # the validated routine allowlist and removes routine retirement cleanup.
        # Pin the exact reviewed non-SearXNG bytes; SearXNG routing is unchanged.
        # The pinned prefix now synthesizes the GitHub deploy-access app first.
        self.assertEqual(hashlib.sha256(untouched.encode()).hexdigest(),
                         '10a357cf4ef0623df1f83ce304b356d284dc883e7a6f45f740fbc355f3c6bbe8')
        self.assertIn('SearXNG was NOT deployed by this run',block)
        self.assertIn('SearXNG: not deployed by this run',block)
        self.assertNotIn('run: .infrastructure/searxng/deploy.sh',source)
        for command in ('aws ', 'docker ', 'asm-exec', 'get-secret-value', 'secrets.'):
            self.assertNotIn(command,block)

    def test_integration_checks_use_candidate_checkout(self):
        root=Path(__file__).resolve().parents[3]
        pr=(root/'.github/workflows/pr.yml').read_text().split('  searxng-private-limiter:',1)[1]
        self.assertIn('actions/checkout@v7',pr)
        self.assertNotIn('ref:',pr)
        self.assertIn('bash .infrastructure/searxng/container_test.sh',pr)
        integration=(root/'.infrastructure/searxng/container_test.sh').read_text()
        self.assertIn('docker build --platform linux/amd64 -t "${prefix}:app" .',integration)
        self.assertIn('docker build --platform linux/amd64 -t "${prefix}:valkey" valkey',integration)
        workflow=(root/'.github/workflows/deploy.yml').read_text().split('  searxng-rollout:',1)[1].split('\n  searxng-rotate:',1)[0]
        self.assertLess(workflow.index('container_test.sh'),workflow.index('aws-actions/configure-aws-credentials'))
        self.assertIn('test "$GITHUB_SHA" = "$EXPECTED_SOURCE_SHA"',workflow)

    def test_stack_resource_source_unchanged(self):
        root=Path(__file__).resolve().parents[3]
        source=(root/'.infrastructure/lib/searxng-stack.ts').read_text()
        a=source.index('    // Runtime rollout is separate from resource management.')
        b=source.index('    new CfnOutput(this, "ImagePullerRoleArn"',a)
        self.assertEqual(hashlib.sha256((source[:a]+source[b:]).encode()).hexdigest(),
                         'c6aee151fc97ac1b5eee70d56bc214aeee432eb989e84d384fb607470cdb65ad')

    def test_source_scope(self):
        root=Path(__file__).resolve().parents[3]
        workflow=(root/'.github/workflows/deploy.yml').read_text()
        self.assertIn('group: homeweb-production-deploy',workflow)
        rollout=workflow.split('  searxng-rollout:',1)[1].split('\n  searxng-rotate:',1)[0]
        self.assertNotIn('cdk ',rollout)
        self.assertNotIn('get-secret-value',Path(r.__file__).read_text())
        self.assertNotIn('update-container-service',Path(r.__file__).read_text())
        self.assertEqual(hashlib.sha256(Path(__file__).with_name('asm-exec').read_bytes()).hexdigest(),
                         '05a9f8164b63b286bcf88bf4223c95b799e0ecaada45ddcd805567f57b20299f')

class UniqueImageTagTest(unittest.TestCase):
    def test_tags_bind_source_run_and_attempt(self):
        source=Path(__file__).with_name('build_images.sh').read_text()
        self.assertIn('limiter-${kind}-${GITHUB_SHA}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}',source)
        self.assertIn('[[ "${GITHUB_RUN_ID:-}" =~ ^[0-9]+$ ]]',source)
        self.assertIn('[[ "${GITHUB_RUN_ATTEMPT:-}" =~ ^[0-9]+$ ]]',source)

if __name__=='__main__':unittest.main()
