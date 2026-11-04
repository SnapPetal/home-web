import copy
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import recover as r
import launch


def containers(app='old-app', token='old-token'):
    return {'searxng':{'image':'app:unchanged','environment':{'SEARXNG_SECRET':app,'OTHER':'same'},'ports':{'8080':'HTTP'}},
            'cloudflared':{'image':'connector:unchanged','environment':{'TUNNEL_TOKEN':token}}}


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.base = containers()
        self.new = containers('replacement-app', 'replacement-token')
        self.service = {'containerServiceName':'searxng','state':'RUNNING','power':'nano','scale':1,
                        'publicDomainNames':{'certificate':['search.thonbecker.biz']},
                        'currentDeployment':{'version':72,'state':'ACTIVE','containers':self.base}}
        self.failed = {'version':73,'state':'FAILED','containers':self.new}

    def test_only_credentials_change(self):
        self.assertEqual(r.stripped(self.base), r.stripped(self.new))
        self.assertEqual(r.desired(self.base, self.new, 'replacement-app','replacement-token'), self.new)
        self.assertEqual(self.base, containers())

    def test_history_never_sources_injection(self):
        for app, token in [('wrong','replacement-token'),('replacement-app','wrong'),('', 'replacement-token'),('{{resolve:x}}','replacement-token')]:
            with self.assertRaises(ValueError):r.desired(self.base,self.new,app,token)

    def test_repair_changes_only_connector_uri_and_credentials(self):
        image=r.ECR+'@sha256:'+'a'*64
        wanted=r.desired(self.base,self.new,'replacement-app','replacement-token',image)
        expected=copy.deepcopy(self.new);expected['cloudflared']['image']=image
        self.assertEqual(wanted,expected)
        self.assertEqual(wanted['searxng']['image'],self.base['searxng']['image'])
        for invalid in ('other/repo@sha256:'+'a'*64,r.ECR+':mutable',r.ECR+'@sha256:no'):
            with self.assertRaises(ValueError):r.desired(self.base,self.new,'replacement-app','replacement-token',invalid)

    def test_noncredential_drift_rejected(self):
        for key, value in [('image','changed'),('ports',{}),('command',['new'])]:
            changed=copy.deepcopy(self.new);changed['searxng'][key]=value
            with self.assertRaises(ValueError):r.desired(self.base,changed,'replacement-app','replacement-token')

    def test_connector_ids_require_uuid_client_id(self):
        valid='11111111-1111-4111-8111-111111111111'
        self.assertEqual(r.connection_ids([{'id':valid}]),{valid})
        for rec in ({'client_id':valid},{'id':'not-uuid'},{'id':None}):
            with self.assertRaises((ValueError, TypeError)):r.connection_ids([rec])

    def test_exact_current_versions(self):
        def fake(_,__,params):
            arn=params['SecretId'];return {'ARN':arn,'VersionIdsToStages':{r.VERSIONS[arn]:['AWSCURRENT']}}
        with patch.object(r.t,'aws',side_effect=fake):r.metadata()
        for stages in ({'other':['AWSCURRENT']},{}, {r.VERSIONS[r.t.TUNNEL_SECRET]:['AWSPREVIOUS']}):
            with patch.object(r.t,'aws',return_value={'ARN':r.t.TUNNEL_SECRET,'VersionIdsToStages':stages}):
                with self.assertRaises(ValueError):r.metadata()

    def preflight(self, failed=None, service=None, extras=None):
        def aws(service,operation,params):
            self.assertIn(operation,{'get-caller-identity','get-container-service-deployments'})
            if operation=='get-caller-identity':return {'Account':r.t.ACCOUNT,'Arn':'arn:aws:sts::'+r.t.ACCOUNT+':assumed-role/GitHubActionsHomeWebProdDeploy/test'}
            return {'deployments':[failed or self.failed]+(extras or [])}
        def cf(method,suffix=''):
            self.assertEqual(method,'GET')
            if suffix=='/configurations':return {'config':{'ingress':[{'hostname':'search.thonbecker.biz','service':'http://localhost:8080'}]}}
            if suffix=='/connections':return []
            return {'id':r.t.TUNNEL,'name':'searxng'}
        with patch.object(r,'metadata'),patch.object(r.t,'aws',side_effect=aws),patch.object(r.t,'cf',side_effect=cf),patch.object(r.t,'current_service',return_value=service or self.service):
            return r.preflight()

    def test_preflight_only_reads(self):
        self.assertEqual(self.preflight()[0],self.base)

    def test_preflight_rejects_newer(self):
        with self.assertRaises(ValueError):self.preflight(extras=[{'version':74}])

    def test_preflight_rejects_wrong_failed_state(self):
        for state in ('ACTIVE','ACTIVATING'):
            fail=copy.deepcopy(self.failed);fail['state']=state
            with self.assertRaises(ValueError):self.preflight(failed=fail)

    def test_preflight_rejects_public_or_capacity_drift(self):
        for key,value in [('power','micro'),('scale',2),('nextDeployment',{'version':74})]:
            service=copy.deepcopy(self.service);service[key]=value
            with self.assertRaises(RuntimeError):self.preflight(service=service)
        service=copy.deepcopy(self.service);service['currentDeployment']['publicEndpoint']={'containerName':'searxng'}
        with self.assertRaises(RuntimeError):self.preflight(service=service)

    def test_preflight_rejects_failed_config_drift(self):
        fail=copy.deepcopy(self.failed);fail['containers']['searxng']['image']='changed'
        with self.assertRaises(ValueError):self.preflight(failed=fail)

    def test_read_only_launch_does_not_resolve(self):
        with patch.object(r,'main'),patch.object(launch.sys,'argv',['launch.py']),patch.object(launch.subprocess,'run') as run:
            launch.main();run.assert_not_called()

    def test_execute_requires_evidence_before_resolver(self):
        with patch.object(r,'main'),patch.object(launch.sys,'argv',['launch.py','--execute']),patch.object(r,'evidence',side_effect=ValueError),patch.dict(os.environ,{'CAUSE_RESOLUTION_EVIDENCE':'x','REVIEWED_EVIDENCE_SHA256':'y'}),patch.object(launch.subprocess,'run') as run:
            with self.assertRaises(ValueError):launch.main()
            run.assert_not_called()

    def test_evidence_requires_reviewed_resolved_fresh(self):
        evidence={'service':'searxng','failed_deployment':73,'current_deployment':72,'resolved':True,
                  'cause':'missing exact image','resolution':'verified restoration','verification_source':'reviewed receipt',
                  'reviewer':'owner','verified_at':dt.datetime.now(dt.timezone.utc).isoformat()}
        with tempfile.TemporaryDirectory() as tmp:
            path=Path(tmp)/'evidence.json'
            def check(e):
                raw=json.dumps(e).encode();path.write_bytes(raw);r.evidence(path,hashlib.sha256(raw).hexdigest())
            check(evidence)
            for key,value in [('resolved',False),('cause',''),('failed_deployment',74),('verified_at','2020-01-01T00:00:00Z')]:
                bad={**evidence,key:value}
                with self.assertRaises(ValueError):check(bad)
            with self.assertRaises(ValueError):r.evidence(path,'0'*64)

    def test_failed_recovery_detected_from_history(self):
        deps=[{'version':74,'state':'FAILED','containers':self.new}]
        with patch.object(r.t,'current_service',return_value=self.service),patch.object(r,'history',return_value=deps):
            with self.assertRaises(ValueError):r.wait_active(self.new,self.service['publicDomainNames'])

    def test_duplicate_or_mismatched_deployment_blocks(self):
        for deps in ([{'version':74,'containers':self.base}],
                     [{'version':74,'containers':self.new},{'version':75,'containers':self.new}],
                     [{'version':74,'containers':self.new,'publicEndpoint':{'containerName':'searxng'}}]):
            with patch.object(r.t,'current_service',return_value=self.service),patch.object(r,'history',return_value=deps):
                with self.assertRaises(ValueError):r.wait_active(self.new,self.service['publicDomainNames'])

    def test_no_disconnect_until_new_healthy(self):
        calls=[]
        def cf(method,suffix=''):
            calls.append(method)
            return [] if suffix=='/connections' else {'status':'down'}
        with patch.object(r.t,'cf',side_effect=cf),patch.object(r.time,'sleep'),patch.object(r.time,'monotonic',side_effect=[0,0,2]):
            with self.assertRaises(ValueError):r.finish_connections(self.new,74,{},set(),{},timeout=1)
        self.assertNotIn('DELETE',calls)

    def test_targeted_disconnect_once_then_reconcile(self):
        old='11111111-1111-4111-8111-111111111111';new='22222222-2222-4222-8222-222222222222'
        calls=[];reads=0
        def cf(method,suffix=''):
            nonlocal reads
            calls.append((method,suffix))
            if method=='DELETE':raise TimeoutError()
            if suffix=='/connections':
                reads+=1;return [{'id':x,'conns':[{'id':'33333333-3333-4333-8333-333333333333','client_id':x}]} for x in ([old,new] if reads==1 else [new])]
            if suffix=='/configurations':return {}
            return {'status':'healthy'}
        with patch.object(r.t,'cf',side_effect=cf),patch.object(r.t,'current_service'),patch.object(r.t,'validate_service',return_value=self.new),patch.object(r,'metadata'):
            r.finish_connections(self.new,74,{}, {old},{})
        self.assertEqual([c for c in calls if c[0]=='DELETE'],[('DELETE','/connections?client_id='+old)])

    def test_new_id_without_active_connection_is_not_healthy(self):
        uid='22222222-2222-4222-8222-222222222222'
        self.assertEqual(r.healthy_new_clients([{'id':uid,'conns':[]}],set()),set())
        connection='33333333-3333-4333-8333-333333333333'
        for conns in (None,False,'',[{}],[{'is_pending_reconnect':False}],[{'id':'connection'}],[{'id':connection,'client_id':'wrong'}]):
            with self.assertRaises(ValueError):r.healthy_new_clients([{'id':uid,'conns':conns}],set())
        self.assertEqual(r.healthy_new_clients([{'id':uid,'conns':[{'id':connection,'client_id':uid}]}],set()),{uid})
        self.assertEqual(r.healthy_new_clients([{'id':uid,'conns':[{'id':connection,'client_id':uid,'is_pending_reconnect':True}]}],set()),set())

    def test_transient_read_retries_but_validation_is_outside(self):
        with patch.object(r.time,'sleep'):
            operation=unittest.mock.Mock(side_effect=[TimeoutError(),{'ok':True}])
            self.assertEqual(r.read_retry(operation),{'ok':True})
            self.assertEqual(operation.call_count,2)

    def test_wait_active_survives_transient_read_without_resubmit(self):
        active=copy.deepcopy(self.service);active['currentDeployment']={'version':74,'state':'ACTIVE','containers':self.new}
        with patch.object(r.t,'current_service',side_effect=[TimeoutError(),active]),patch.object(r,'history',return_value=[active['currentDeployment']]),patch.object(r.time,'sleep'):
            self.assertEqual(r.wait_active(self.new,self.service['publicDomainNames']),74)

    def test_workflow_protocol_is_before_image_push_and_resolution(self):
        local=Path(__file__).with_name('searxng-rotation-recovery.yml')
        workflow=local if local.exists() else Path(__file__).resolve().parents[3]/'.github/workflows/searxng-rotation-recovery.yml'
        text=workflow.read_text()
        self.assertLess(text.index('recovery/launch.py\n'),text.index('recovery/resolver_preflight.py'))
        self.assertLess(text.index('recovery/resolver_preflight.py'),text.index('recovery/restore_image.sh'))
        self.assertLess(text.index('recovery/restore_image.sh'),text.index('recovery/launch.py --execute'))
        self.assertNotIn('continue-on-error',text)
        self.assertIn('group: homeweb-production-deploy',text)
        self.assertIn('environment: production',text)
        self.assertIn("github.ref == 'refs/heads/main'",text)

    def test_workflow_pr_ci_has_no_cloud_credentials(self):
        local=Path(__file__).with_name('searxng-recovery-ci.yml')
        workflow=local if local.exists() else Path(__file__).resolve().parents[3]/'.github/workflows/searxng-recovery-ci.yml'
        text=workflow.read_text()
        self.assertNotIn('configure-aws-credentials',text)
        self.assertNotIn('secrets.',text)
        self.assertIn('docker build --platform linux/amd64',text)
        self.assertIn('image_contract.py',text)


if __name__=='__main__':unittest.main()
