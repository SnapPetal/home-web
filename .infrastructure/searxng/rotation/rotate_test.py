import base64
import copy
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('rotate', pathlib.Path(__file__).with_name('rotate.py'))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)

class AwsInputTests(unittest.TestCase):
    def test_input_can_be_read_twice_and_is_sealed_and_closed(self):
        descriptor = []
        payload = {'SecretString': 'DUMMY-TEST-ONLY'}
        def invoke(argv, **kwargs):
            path = argv[argv.index('--cli-input-json') + 1].removeprefix('file://')
            fd = kwargs['pass_fds'][0]
            descriptor.append(fd)
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            self.assertNotIn('DUMMY-TEST-ONLY', repr(argv))
            for _ in range(2):
                with open(path, 'rb') as stream:
                    self.assertEqual(json.load(stream), payload)
            with self.assertRaises(PermissionError):
                os.write(fd, b'changed')
            return subprocess.CompletedProcess(argv, 0, b'{"ok":true}', b'')
        with patch.object(m.subprocess, 'run', side_effect=invoke):
            self.assertEqual(m.aws('secretsmanager', 'put-secret-value', payload), {'ok': True})
        with self.assertRaises(OSError):
            os.fstat(descriptor[0])

    def test_child_process_can_reopen_inherited_input(self):
        real_run = subprocess.run
        def invoke(argv, **kwargs):
            path = argv[argv.index('--cli-input-json') + 1].removeprefix('file://')
            code = "import json,sys; a=json.load(open(sys.argv[1])); b=json.load(open(sys.argv[1])); assert a==b; print(json.dumps({'ok':True}))"
            return real_run([sys.executable, '-c', code, path], **kwargs)
        with patch.object(m.subprocess, 'run', side_effect=invoke):
            self.assertEqual(m.aws('sts', 'get-caller-identity', {}), {'ok': True})

    def test_timeout_closes_descriptor(self):
        descriptors = []
        def invoke(argv, **kwargs):
            descriptors.extend(kwargs['pass_fds'])
            raise subprocess.TimeoutExpired(argv, 120)
        with patch.object(m.subprocess, 'run', side_effect=invoke):
            with self.assertRaises(subprocess.TimeoutExpired):
                m.aws('sts', 'get-caller-identity', {})
        with self.assertRaises(OSError):
            os.fstat(descriptors[0])

    def test_failure_closes_fd_and_never_exposes_stderr(self):
        descriptors = []
        def invoke(argv, **kwargs):
            descriptors.extend(kwargs['pass_fds'])
            return subprocess.CompletedProcess(argv, 255, b'', b'DUMMY-SECRET-ERROR')
        with patch.object(m.subprocess, 'run', side_effect=invoke):
            with self.assertRaisesRegex(RuntimeError, 'AWS operation failed') as result:
                m.aws('sts', 'get-caller-identity', {})
        self.assertNotIn('DUMMY-SECRET-ERROR', str(result.exception))
        with self.assertRaises(OSError):
            os.fstat(descriptors[0])

class RotationTests(unittest.TestCase):
    def setUp(self):
        self.base={'searxng':{'image':'existing:app','environment':{'SEARXNG_SECRET':'OLD-TEST-KEY','other':'keep'},'ports':{'8080':'HTTP'}},'cloudflared':{'image':'existing:tunnel','environment':{'TUNNEL_TOKEN':'OLD-TEST-TOKEN'}}}
        self.service={'containerServiceName':'searxng','state':'RUNNING','power':'nano','scale':1,'currentDeployment':{'version':72,'state':'ACTIVE','containers':copy.deepcopy(self.base)}}
        self.env={'GITHUB_REPOSITORY':'SnapPetal/home-web','GITHUB_EVENT_NAME':'workflow_dispatch','GITHUB_REF':'refs/heads/main','EXPECTED_DEPLOYMENT_VERSION':'72','CLOUDFLARE_API_TOKEN':'TEST-CF-API','ROTATION_APPROVED':'2026-11-03-searxng-two-credentials'}
        self.actions=[];self.stored={};self.new=None;self.connections=0
    def aws(self,service,operation,params):
        self.actions.append((service,operation))
        if operation=='get-caller-identity':return {'Account':m.ACCOUNT,'Arn':'arn:aws:sts::'+m.ACCOUNT+':assumed-role/GitHubActionsHomeWebProdDeploy/test'}
        if operation=='describe-secret':return {'ARN':params['SecretId']}
        if operation=='get-container-services':
            s=copy.deepcopy(self.service)
            if self.new:s['currentDeployment']={'version':73,'state':'ACTIVE','containers':self.new}
            return {'containerServices':[s]}
        if operation=='put-secret-value':self.stored[params['SecretId']]=params['SecretString'];return {'VersionId':params['ClientRequestToken']}
        if operation=='create-container-service-deployment':
            self.assertEqual(set(params),{'serviceName','containers'})
            self.new=params['containers'];return {'containerService':{'nextDeployment':{'version':73}}}
        raise AssertionError('Unexpected AWS operation')
    def cf(self,method,suffix='',body=None):
        self.actions.append(('cf',method+suffix))
        if method=='GET' and not suffix:return {'id':m.TUNNEL,'name':'searxng','status':'healthy'}
        if suffix=='/configurations':return {'config':{'ingress':[{'hostname':'search.thonbecker.biz','service':'http://localhost:8080'}]}}
        if suffix=='/connections':
            if method=='DELETE':return []
            return [{'client_id':'new' if self.new else 'old'}]
        if method=='PATCH':return {'token':base64.b64encode(json.dumps({'a':m.CF_ACCOUNT,'t':m.TUNNEL,'s':body['tunnel_secret']}).encode()).decode()}
        raise AssertionError('Unexpected CF operation')
    def invoke(self):
        output=io.StringIO()
        with patch.dict(os.environ,self.env,clear=True), patch.object(m,'aws',side_effect=self.aws), patch.object(m,'cf',side_effect=self.cf), patch('sys.stdout',output):m.main()
        return output.getvalue()

    def test_dormant_domain_mapping_preserved_during_rotation(self):
        self.service['publicDomainNames'] = {'existing-certificate': ['search.thonbecker.biz']}
        output = self.invoke()
        self.assertIn('rotation_verified', output)
        self.assertEqual(self.service['publicDomainNames'],
                         {'existing-certificate': ['search.thonbecker.biz']})
        self.assertNotIn(('lightsail', 'update-container-service'), self.actions)

    def test_origin_rejects_unknown_domain_or_shape(self):
        for domains in ([], False, '', {'cert': ['other.example']}, {'cert': []},
                        {'cert': 'search.thonbecker.biz'}, ['search.thonbecker.biz'],
                        {'one': ['search.thonbecker.biz'], 'two': ['search.thonbecker.biz']}):
            with self.subTest(domains=domains):
                service = copy.deepcopy(self.service)
                service['publicDomainNames'] = domains
                with self.assertRaises(RuntimeError):
                    m.validate_origin(service)

    def test_origin_rejects_mapping_change_and_pending_public_endpoint(self):
        service = copy.deepcopy(self.service)
        service['publicDomainNames'] = {'cert': ['search.thonbecker.biz']}
        baseline = m.validate_origin(service)
        service['publicDomainNames'] = {'different-cert': ['search.thonbecker.biz']}
        with self.assertRaises(RuntimeError):
            m.validate_origin(service, baseline)
        service['publicDomainNames'] = baseline
        service['nextDeployment'] = {'publicEndpoint': {'containerName': 'searxng', 'containerPort': 8080}}
        with self.assertRaises(RuntimeError):
            m.validate_origin(service, baseline)

    def test_post_submission_mapping_change_never_disconnects_old_tunnel(self):
        original = self.aws
        def changed_mapping(service, operation, params):
            result = original(service, operation, params)
            if operation == 'get-container-services' and self.new:
                result['containerServices'][0]['publicDomainNames'] = {'new-cert': ['search.thonbecker.biz']}
            return result
        with patch.object(self, 'aws', side_effect=changed_mapping):
            with self.assertRaises(RuntimeError):
                self.invoke()
        self.assertNotIn(('cf', 'DELETE/connections'), self.actions)

    def test_malformed_endpoint_and_deployment_are_rejected(self):
        for value in (False, [], '', 0):
            service = copy.deepcopy(self.service)
            service['nextDeployment'] = value
            with self.assertRaises(RuntimeError):
                m.validate_origin(service)
        for value in (False, {}, [], '', 0):
            service = copy.deepcopy(self.service)
            service['currentDeployment']['publicEndpoint'] = value
            with self.assertRaises(RuntimeError):
                m.validate_origin(service)

    def test_change_during_connector_wait_prevents_disconnect(self):
        original = self.cf
        def changed_service(method, suffix='', body=None):
            result = original(method, suffix, body)
            if self.new and method == 'GET' and suffix == '/connections':
                self.service['publicDomainNames'] = {'changed': ['search.thonbecker.biz']}
            return result
        with patch.object(self, 'cf', side_effect=changed_service):
            with self.assertRaises(RuntimeError):
                self.invoke()
        self.assertNotIn(('cf', 'DELETE/connections'), self.actions)

    def test_change_after_disconnect_prevents_success_claim(self):
        original = self.cf
        def changed_service(method, suffix='', body=None):
            result = original(method, suffix, body)
            if method == 'DELETE':
                self.service['publicDomainNames'] = {'changed': ['search.thonbecker.biz']}
            return result
        with patch.object(self, 'cf', side_effect=changed_service):
            with self.assertRaises(RuntimeError):
                self.invoke()
        self.assertEqual(self.actions.count(('cf', 'DELETE/connections')), 1)
        self.assertNotEqual(m.STAGE, 'rotation_verified')

    def test_diagnostic_labels_contain_no_payload_values(self):
        self.env.pop('ROTATION_APPROVED')
        output = self.invoke()
        labels = [json.loads(line)['stage'] for line in output.splitlines()]
        self.assertEqual(labels, [
            'checking_workflow_context', 'reading_aws_identity',
            'checking_aws_identity', 'reading_searxng_secret_metadata',
            'checking_searxng_secret_metadata', 'reading_tunnel_secret_metadata',
            'checking_tunnel_secret_metadata', 'reading_service_baseline',
            'checking_service_baseline', 'reading_tunnel_metadata',
            'checking_tunnel_metadata', 'reading_tunnel_configuration',
            'checking_tunnel_configuration', 'reading_existing_connections',
            'preflight_verified', 'dry_run_only'])
        for value in ('OLD-TEST-KEY', 'OLD-TEST-TOKEN', 'TEST-CF-API',
                      m.SECRET, m.TUNNEL_SECRET):
            self.assertNotIn(value, output)
        self.assertFalse(self.stored)
        self.assertIsNone(self.new)

    def test_diagnostic_service_guard_fails_before_cloudflare(self):
        self.service['nextDeployment'] = {'state': 'ACTIVATING'}
        with self.assertRaises(RuntimeError):
            self.invoke()
        self.assertEqual(m.STAGE, 'checking_service_baseline')
        self.assertFalse(any(service == 'cf' for service, _ in self.actions))
        self.assertFalse(self.stored)
        self.assertIsNone(self.new)

    def test_diagnostic_identity_guard_fails_before_secret_metadata(self):
        original = self.aws
        def wrong_identity(service, operation, params):
            if operation == 'get-caller-identity':
                return {'Account': 'wrong', 'Arn': 'untrusted-test-value'}
            return original(service, operation, params)
        with patch.object(self, 'aws', side_effect=wrong_identity):
            with self.assertRaises(RuntimeError):
                self.invoke()
        self.assertEqual(m.STAGE, 'checking_aws_identity')
        self.assertEqual(self.actions, [])

    def test_rotates_only_credentials_and_never_logs_values(self):
        output=self.invoke()
        expected=copy.deepcopy(self.base)
        expected['searxng']['environment']['SEARXNG_SECRET']=self.stored[m.SECRET]
        expected['cloudflared']['environment']['TUNNEL_TOKEN']=json.loads(self.stored[m.TUNNEL_SECRET])['token']
        self.assertEqual(self.new,expected)
        self.assertIn('rotation_verified',output)
        for value in [self.stored[m.SECRET],expected['cloudflared']['environment']['TUNNEL_TOKEN'],'OLD-TEST-KEY','TEST-CF-API']:
            self.assertNotIn(value,output)
        self.assertLess(self.actions.index(('secretsmanager','put-secret-value')),self.actions.index(('cf','DELETE/connections')))
        self.assertLess(self.actions.index(('lightsail','create-container-service-deployment')),self.actions.index(('cf','DELETE/connections')))
    def test_dry_run_never_mutates(self):
        self.env.pop('ROTATION_APPROVED');self.invoke()
        self.assertFalse(self.stored);self.assertIsNone(self.new)
        self.assertNotIn(('cf','PATCH'),self.actions)
    def test_feature_branch_refused(self):
        self.env['GITHUB_REF']='refs/heads/atlas/searxng-credential-rotation'
        with self.assertRaises(RuntimeError):self.invoke()
        self.assertEqual(self.actions,[])
    def test_push_event_refused(self):
        self.env['GITHUB_EVENT_NAME']='push'
        with self.assertRaises(RuntimeError):self.invoke()
        self.assertEqual(self.actions,[])
    def test_pr_event_refused(self):
        self.env['GITHUB_EVENT_NAME']='pull_request'
        with self.assertRaises(RuntimeError):self.invoke()
        self.assertEqual(self.actions,[])
    def test_wrong_current_version_refused_before_rotation(self):
        self.service['currentDeployment']['version']=74
        with self.assertRaises(RuntimeError):self.invoke()
        self.assertNotIn(('cf','PATCH'),self.actions)
    def test_public_origin_refused(self):
        self.service['currentDeployment']['publicEndpoint']={'containerName':'searxng'}
        with self.assertRaises(RuntimeError):self.invoke()
        self.assertNotIn(('cf','PATCH'),self.actions)
    def test_uncertain_submit_reconciles_without_duplicate(self):
        original = self.aws
        def uncertain(service, operation, params):
            result = original(service, operation, params)
            if operation == 'create-container-service-deployment':
                raise TimeoutError('TEST-SECRET-MUST-NOT-LOG')
            return result
        self.aws = uncertain
        output = self.invoke()
        self.assertIn('rotation_verified', output)
        self.assertEqual(self.actions.count(('lightsail','create-container-service-deployment')), 1)
        self.assertNotIn('TEST-SECRET-MUST-NOT-LOG', output)

    def test_failed_submit_does_not_disconnect(self):
        original = self.aws
        def failed(service, operation, params):
            if operation == 'create-container-service-deployment':
                raise RuntimeError('failed')
            return original(service, operation, params)
        self.aws = failed
        with patch.object(m.time, 'monotonic', side_effect=[0, 1000]), self.assertRaises(RuntimeError):
            self.invoke()
        self.assertNotIn(('cf','DELETE/connections'), self.actions)

    def test_unchanged_token_refused(self):
        original = self.cf
        def wrong(method, suffix='', body=None):
            if method == 'PATCH':
                return {'token':'OLD-TEST-TOKEN'}
            return original(method, suffix, body)
        self.cf = wrong
        with self.assertRaises(RuntimeError):self.invoke()
        self.assertFalse(self.stored)
        self.assertNotIn(('cf','DELETE/connections'), self.actions)

    def test_uncertain_secret_write_survives_transient_read(self):
        responses = [TimeoutError(), TimeoutError(), {'VersionIdsToStages':{'test-request-id':['AWSCURRENT']}}]
        with patch.object(m, 'aws', side_effect=responses) as calls, patch.object(m.uuid, 'uuid4', return_value='test-request-id'), patch.object(m.time, 'sleep'), patch('sys.stdout', io.StringIO()):
            self.assertEqual(m.store_replacement(m.SECRET, 'TEST-NEW-KEY', 'test'), 'test-request-id')
        self.assertEqual([c.args[1] for c in calls.call_args_list], ['put-secret-value','describe-secret','describe-secret'])

    def test_uncertain_disconnect_reconciles_without_repeat(self):
        original = self.cf
        def uncertain(method, suffix='', body=None):
            result = original(method, suffix, body)
            if method == 'DELETE': raise TimeoutError('TEST-NO-LOG')
            return result
        self.cf = uncertain
        output = self.invoke()
        self.assertIn('rotation_verified', output)
        self.assertIn('reconciling_connector_disconnect', output)
        self.assertNotIn('TEST-NO-LOG', output)
        self.assertEqual(self.actions.count(('cf','DELETE/connections')), 1)

    def test_transient_deployment_read_is_retried_readonly(self):
        original = self.aws
        failed = False
        def transient(service, operation, params):
            nonlocal failed
            if operation == 'get-container-services' and self.new and not failed:
                failed = True
                raise TimeoutError('TEST-NO-LOG')
            return original(service, operation, params)
        self.aws = transient
        with patch.object(m.time, 'sleep'):
            output = self.invoke()
        self.assertIn('rotation_verified', output)
        self.assertEqual(self.actions.count(('lightsail','create-container-service-deployment')),1)

    def test_policy_exact_scope(self):
        p=json.loads(pathlib.Path(__file__).with_name('policy.json').read_text())['Statement']
        self.assertEqual(len(p),1)
        self.assertEqual(set(p[0]['Action']),{'secretsmanager:PutSecretValue','secretsmanager:DescribeSecret'})
        self.assertEqual(set(p[0]['Resource']),{m.SECRET,m.TUNNEL_SECRET})
        self.assertEqual(p[0]['Condition'],{'StringEquals':{'aws:RequestedRegion':'us-east-1'}})

if __name__=='__main__':unittest.main()
