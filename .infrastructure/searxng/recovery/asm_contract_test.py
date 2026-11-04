"""Pinned official code exercised only with synthetic fixtures and mocked I/O."""
import ast
import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import Mock,patch
import launch

PINNED_SHA256='05a9f8164b63b286bcf88bf4223c95b799e0ecaada45ddcd805567f57b20299f'


class AsmContractTests(unittest.TestCase):
    def setUp(self):
        self.path=Path(__file__).with_name('asm-exec')
        # Loading defines functions only. No resolver/transport call runs here.
        with patch.dict(os.environ,{},clear=True):
            self.module=runpy.run_path(str(self.path),run_name='synthetic_tests')

    def test_verbatim_official_pin_and_timeout(self):
        self.assertEqual(hashlib.sha256(self.path.read_bytes()).hexdigest(),PINNED_SHA256)
        self.assertEqual(self.module['MCP_TIMEOUT'],30)

    def test_official_run_script_contract_uses_safe_literals(self):
        value='SYNTHETIC-NOT-A-SECRET'
        envelope={'status':'completed','return_value':{'SecretString':value}}
        post=Mock(side_effect=[({'result':{}},'session'),({},None),
            ({'result':{'content':[{'type':'text','text':json.dumps(envelope)}]}},None)])
        function=self.module['_resolve_via_mcp']
        with patch.dict(function.__globals__,{'_mcp_post':post}):
            result=function("test'\nINJECTION",'AWSCURRENT','us-east-1')
        self.assertEqual(result,value)
        payload=post.call_args_list[-1].args[0]
        self.assertEqual(payload['params']['name'],'aws___run_script')
        tree=ast.parse(payload['params']['arguments']['code'])
        self.assertEqual(len(tree.body),2)
        call=tree.body[0].value.value
        self.assertEqual(ast.literal_eval(next(k.value for k in call.keywords if k.arg=='params')),
                         {'SecretId':"test'\nINJECTION",'VersionStage':'AWSCURRENT'})

    def test_return_value_extraction_and_single_pass(self):
        self.assertEqual(self.module['_extract_secret_string']({'return_value':{'SecretString':'synthetic'}}),'synthetic')
        function=self.module['resolve_string']
        resolve=Mock(return_value='{{resolve:secretsmanager:must-not-rescan}}')
        with patch.dict(function.__globals__,{'resolve_one':resolve}):
            self.assertEqual(function('{{resolve:secretsmanager:synthetic}}'),'{{resolve:secretsmanager:must-not-rescan}}')
        resolve.assert_called_once()

    def test_upstream_error_output_requires_outer_stderr_suppression(self):
        function=self.module['_resolve_via_mcp'];err=io.StringIO();out=io.StringIO()
        post=Mock(return_value=({'error':{'message':'SYNTHETIC-PRIVATE-ERROR'}},None))
        with patch.dict(function.__globals__,{'_mcp_post':post}),contextlib.redirect_stderr(err),contextlib.redirect_stdout(out):
            self.assertIsNone(function('synthetic','AWSCURRENT','us-east-1'))
        self.assertEqual(out.getvalue(),'')
        # Document upstream behavior. Production launch must discard this stream.
        self.assertIn('SYNTHETIC-PRIVATE-ERROR',err.getvalue())

    def test_inherited_reference_blocks_before_subprocess(self):
        env={'RECOVERY_APPROVED':'resume-existing-searxng-rotation-73','CAUSE_RESOLUTION_EVIDENCE':'fixture',
             'REVIEWED_EVIDENCE_SHA256':'fixture','OTHER':'{{resolve:secretsmanager:unrelated}}'}
        with patch.dict(os.environ,env,clear=True),patch.object(launch.sys,'argv',['launch.py','--execute']),patch.object(launch.recover,'main'),patch.object(launch.recover,'evidence'),patch.object(launch.subprocess,'run') as run:
            with self.assertRaises(ValueError):launch.main()
            run.assert_not_called()

    def test_normal_environment_preserved_and_stderr_discarded(self):
        env={'RECOVERY_APPROVED':'resume-existing-searxng-rotation-73','CAUSE_RESOLUTION_EVIDENCE':'fixture',
             'REVIEWED_EVIDENCE_SHA256':'fixture','AWS_REGION':'us-east-1','CLOUDFLARE_API_TOKEN':'SYNTHETIC'}
        def execute(command,**kwargs):
            self.assertEqual(kwargs['stderr'],subprocess.DEVNULL)
            self.assertEqual(os.environ['CLOUDFLARE_API_TOKEN'],'SYNTHETIC')
            self.assertEqual(os.environ['AWS_REGION'],'us-east-1')
            self.assertEqual(sum('{{resolve:' in value for value in command),2)
            return subprocess.CompletedProcess(command,0)
        with patch.dict(os.environ,env,clear=True),patch.object(launch.sys,'argv',['launch.py','--execute']),patch.object(launch.recover,'main'),patch.object(launch.recover,'evidence'),patch.object(launch.subprocess,'run',side_effect=execute):launch.main()


if __name__=='__main__':unittest.main()
