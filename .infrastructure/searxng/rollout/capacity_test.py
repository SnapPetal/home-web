import contextlib
import copy
import datetime as dt
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch,Mock
import capacity as c
import scoped_rollout_test as fixtures

class CapacityTests(unittest.TestCase):
    def setUp(self):
        f=fixtures.RolloutTest();f.setUp();self.service=f.service
        self.now=f.now;self.end=self.now;self.start=self.end-dt.timedelta(minutes=30)
        self.identity={'Account':c.r.ACCOUNT,'Arn':'arn:aws:sts::'+c.r.ACCOUNT+':assumed-role/GitHubActionsHomeWebProdDeploy/test'}
        self.snapshot={'version':73,'fingerprint':c.r.baseline_fingerprint(self.service),'created_at':self.service['currentDeployment']['createdAt']}
        self.response={'metricName':'MemoryUtilization','metricData':[{'timestamp':(self.start+dt.timedelta(minutes=5*i)).isoformat(),'unit':'Percent','maximum':40} for i in range(6)]}
    def collect(self,response=None):
        with patch.object(c.r,'aws',return_value=response or self.response) as call:
            result=c.collect(self.service,self.snapshot,self.identity,self.now)
            self.assertEqual(call.call_args.args[:2],('lightsail','get-container-service-metric-data'))
            params=call.call_args.args[2];self.assertEqual(params['statistics'],['Maximum']);self.assertEqual(params['period'],300);self.assertEqual(params['serviceName'],'searxng')
            return result
    def test_valid_actual_window(self):
        evidence,peak=self.collect();self.assertEqual(peak,40);self.assertEqual(len(evidence['points']),6)
    def test_excludes_boundary_and_previous_buckets(self):
        self.response['metricData'] += [{'timestamp':self.end.isoformat(),'unit':'Percent','maximum':99},{'timestamp':(self.start-dt.timedelta(minutes=5)).isoformat(),'unit':'Percent','maximum':99}]
        self.assertEqual(self.collect()[1],40)
    def test_wrong_metric_unit(self):
        for change in ['metric','unit']:
            response=copy.deepcopy(self.response)
            if change=='metric':response['metricName']='CPUUtilization'
            else:response['metricData'][0]['unit']='Bytes'
            with self.assertRaises(ValueError):self.collect(response)
    def test_missing_duplicate_unaligned_stale(self):
        responses=[]
        r=copy.deepcopy(self.response);r['metricData'].pop();responses.append(r)
        r=copy.deepcopy(self.response);r['metricData'].append(r['metricData'][0]);responses.append(r)
        r=copy.deepcopy(self.response);r['metricData'][0]['timestamp']=(self.start+dt.timedelta(seconds=1)).isoformat();responses.append(r)
        r=copy.deepcopy(self.response)
        for p in r['metricData']:p['timestamp']=(c.r.utc(p['timestamp'])-dt.timedelta(hours=1)).isoformat()
        responses.append(r)
        for r in responses:
            with self.assertRaises(ValueError):self.collect(r)
    def test_invalid_maximum(self):
        for value in [float('nan'),float('inf'),-1,70,True,None,'40']:
            r=copy.deepcopy(self.response);r['metricData'][0]['maximum']=value
            with self.assertRaises((ValueError,TypeError)):self.collect(r)
    def test_window_after_creation(self):
        self.snapshot['created_at']=(self.start+dt.timedelta(seconds=1)).isoformat()
        with patch.object(c.r,'aws') as aws:
            with self.assertRaises(ValueError):c.collect(self.service,self.snapshot,self.identity,self.now)
            aws.assert_not_called()
    def test_capture_once_and_run_binding(self):
        with tempfile.TemporaryDirectory() as tmp,patch.dict(os.environ,{'RUNNER_TEMP':tmp,'GITHUB_SHA':'a'*40,'GITHUB_RUN_ID':'1','GITHUB_RUN_ATTEMPT':'1'}):
            c.capture(self.service);saved=c.path().read_bytes()
            with self.assertRaises(FileExistsError):c.capture(self.service)
            self.assertEqual(c.path().read_bytes(),saved);self.assertEqual(c.load()['version'],73)
            self.assertNotIn('test-only',saved.decode())
            with patch.dict(os.environ,{'GITHUB_RUN_ATTEMPT':'2'}):
                with self.assertRaises(ValueError):c.load()
    def test_wrong_collector_blocks_metrics(self):
        with patch.object(c.r,'aws',return_value={'Account':'other','Arn':'bad'}) as aws,patch.object(c.r,'service_now') as service:
            with self.assertRaises(RuntimeError):c.check(self.snapshot)
            self.assertEqual(aws.call_count,1);service.assert_not_called()
    def test_drift_during_collection(self):
        changed=copy.deepcopy(self.service);changed['currentDeployment']['version']=74
        with patch.object(c.r,'aws',return_value=self.identity),patch.object(c.r,'service_now',side_effect=[self.service,changed]),patch.object(c,'collect',return_value=({},40)):
            with self.assertRaises(RuntimeError):c.check(self.snapshot)
    def test_original_baseline_drift_blocks_metric_request(self):
        changed=copy.deepcopy(self.service);changed['publicDomainNames']={}
        with patch.object(c.r,'aws',return_value=self.identity),patch.object(c.r,'service_now',return_value=changed),patch.object(c,'collect') as collect:
            with self.assertRaises(RuntimeError):c.check(self.snapshot)
            collect.assert_not_called()
    def test_metric_denial_not_retried_and_no_writes(self):
        def api(service,operation,params):
            if service=='sts':return self.identity
            self.assertEqual(operation,'get-container-service-metric-data');raise RuntimeError('SYNTHETIC PRIVATE')
        with patch.object(c.r,'aws',side_effect=api) as aws,patch.object(c.r,'service_now',return_value=self.service):
            with contextlib.redirect_stdout(io.StringIO()) as output:
                with self.assertRaises(RuntimeError) as error:c.check(self.snapshot)
            self.assertNotIn('SYNTHETIC',output.getvalue()+str(error.exception))
            self.assertIn('capacity_metric_read_or_validation',output.getvalue())
            self.assertEqual(aws.call_count,2)
    def test_failed_capacity_prevents_submission(self):
        env={'GITHUB_REPOSITORY':'SnapPetal/home-web','GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_REF':'refs/heads/main','GITHUB_SHA':'a'*40,'EXPECTED_SOURCE_SHA':'a'*40,'ROLLOUT_CONFIRMATION':c.r.CONFIRM}
        with patch.dict(os.environ,env,clear=True),patch.object(c.r.sys,'argv',['script','submit']),patch.object(c,'load',return_value=self.snapshot),patch.object(c,'check',side_effect=RuntimeError('blocked')),patch.object(c.r,'aws') as aws:
            with self.assertRaises(RuntimeError):c.r.main()
            aws.assert_not_called()
    def test_slow_response_revalidates_freshness(self):
        with patch.object(c.r,'aws',return_value=self.identity),patch.object(c.r,'service_now',return_value=self.service),patch.object(c,'collect',return_value=({},40)),patch.object(c.r,'validate_evidence',side_effect=ValueError('expired')):
            with self.assertRaises(RuntimeError):c.check(self.snapshot)
    def test_inputs_are_only_sha_and_confirmation(self):
        source=Path(__file__).resolve().parents[3]/'.github/workflows/deploy.yml'
        text=source.read_text();self.assertIn('expected_source_sha:',text);self.assertIn('confirmation:',text)
        rollout=text.split('  searxng-rollout:',1)[1].split('\n  searxng-rotate:',1)[0]
        self.assertNotIn('capacity_evidence:',rollout);self.assertNotIn('expected_deployment_version:',rollout)
        self.assertIn('timeout-minutes: 40',rollout)
if __name__=='__main__':unittest.main()
