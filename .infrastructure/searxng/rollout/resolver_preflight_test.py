import unittest
from unittest.mock import Mock, patch
import contextlib
import io
import json
import ssl
import urllib.error
import resolver_preflight as module
from resolver_preflight import check

TOOL={"name":"aws___run_script","inputSchema":{"type":"object","required":["code"],"properties":{"code":{"type":"string"}}}}
ENVELOPE={"status":"completed","return_value":{"SecretString":module.PROBE_MARKER},"stdout":"","stderr":""}
PROBE=({"result":{"content":[{"type":"text","text":json.dumps(ENVELOPE)}]}},None)
def extract(envelope):return envelope.get("return_value",{}).get("SecretString")

class ResolverTest(unittest.TestCase):
    def test_supported_tool(self):
        post=Mock(side_effect=[({'result':{}},'session'),({},None),
            ({'result':{'tools':[TOOL]}},None),PROBE])
        check(post,extract)
        self.assertEqual([c.args[0]['method'] for c in post.call_args_list],
                         ['initialize','notifications/initialized','tools/list','tools/call'])
        self.assertEqual(post.call_args_list[-1].args[0]['params'],{'name':module.TOOL,'arguments':{'code':module.PROBE_CODE}})

    def test_paginated_tools(self):
        post=Mock(side_effect=[({'result':{}},'s'),({},None),
            ({'result':{'tools':[],'nextCursor':'next'}},None),
            ({'result':{'tools':[TOOL]}},None),PROBE])
        check(post,extract)
        self.assertEqual(post.call_args_list[-2].args[0]['params'],{'cursor':'next'})

    def test_missing_tool(self):
        post=Mock(side_effect=[({'result':{}},'s'),({},None),({'result':{'tools':[]}},None)])
        with self.assertRaises(RuntimeError):check(post,extract)

    def test_protocol_error(self):
        with self.assertRaises(RuntimeError):check(Mock(return_value=({'error':{}},None)),extract)

    def run_main(self, post=None, load_error=None):
        out, err = io.StringIO(), io.StringIO()
        load = Mock(side_effect=load_error) if load_error else Mock(return_value={'_mcp_post':post,'_extract_secret_string':extract})
        with patch.object(module.runpy,'run_path',load), contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code=module.main()
        return code,out.getvalue(),err.getvalue()

    def test_success_output_and_no_secret_call_unchanged(self):
        post=Mock(side_effect=[({'result':{}},'session'),({},None),
            ({'result':{'tools':[TOOL]}},None),PROBE])
        code,out,err=self.run_main(post)
        self.assertEqual(code,0);self.assertEqual(err,'')
        self.assertEqual(json.loads(out),{'stage':'resolver_protocol_ready','secret_access':'not tested'})
        self.assertEqual([c.args[0]['method'] for c in post.call_args_list],['initialize','notifications/initialized','tools/list','tools/call'])

    def test_http_failure_reports_only_fixed_labels_and_status(self):
        marker='PRIVATE-TOKEN-BODY-HEADER-URL'
        error=urllib.error.HTTPError('https://'+marker,403,marker,{'Authorization':marker},io.BytesIO(marker.encode()))
        self.addCleanup(error.close)
        code,out,err=self.run_main(Mock(side_effect=error))
        self.assertEqual((code,out),(1,''));self.assertNotIn(marker,err)
        self.assertEqual(json.loads(err),{'stage':'mcp_initialize','category':'http_error','http_status':403,'secret_access':'not requested'})

    def test_no_raw_exception_text_class_name_or_string_conversion(self):
        class PRIVATE_TOKEN_CLASS(Exception):
            def __str__(self):raise AssertionError('must not stringify')
            def __repr__(self):raise AssertionError('must not represent')
        code,out,err=self.run_main(Mock(side_effect=PRIVATE_TOKEN_CLASS('PRIVATE-TOKEN')))
        self.assertEqual(code,1);self.assertEqual(out,'');self.assertNotIn('PRIVATE',err)
        self.assertEqual(json.loads(err)['category'],'unexpected_error')

    def test_http_error_response_is_closed_before_returning(self):
        body=io.BytesIO(b'PRIVATE-BODY')
        error=urllib.error.HTTPError('https://PRIVATE',403,'PRIVATE',{},body)
        self.addCleanup(error.close)
        code,out,err=self.run_main(Mock(side_effect=error))
        self.assertTrue(body.closed)
        self.assertEqual((code,out),(1,''))
        self.assertEqual(json.loads(err),{'stage':'mcp_initialize','category':'http_error','http_status':403,'secret_access':'not requested'})
        self.assertNotIn('PRIVATE',err)

    def test_http_error_close_failure_remains_sanitized(self):
        body=io.BytesIO(b'PRIVATE-BODY')
        error=urllib.error.HTTPError('https://PRIVATE',403,'PRIVATE',{},body)
        self.addCleanup(error.close)
        with patch.object(error,'close',side_effect=OSError('PRIVATE-CLOSE')) as close:
            code,out,err=self.run_main(Mock(side_effect=error))
        close.assert_called_once_with()
        self.assertEqual((code,out),(1,''))
        self.assertEqual(json.loads(err),{'stage':'mcp_initialize','category':'http_error','http_status':403,'secret_access':'not requested'})
        self.assertNotIn('PRIVATE',err)

    def test_http_status_must_be_numeric_and_in_range(self):
        for status in ('PRIVATE-TOKEN',True,99,600,None):
            error=urllib.error.HTTPError('https://PRIVATE',status,'PRIVATE',{'X':'PRIVATE'},None)
            self.addCleanup(error.close)
            code,out,err=self.run_main(Mock(side_effect=error))
            self.assertEqual(code,1);self.assertNotIn('http_status',json.loads(err));self.assertNotIn('PRIVATE',err)

    def test_failure_stage_changes_without_extra_requests(self):
        initial=({'result':{}},'PRIVATE-SESSION')
        for before,stage in [([], 'mcp_initialize'),([initial],'mcp_initialized_notification'),([initial,({},None)],'mcp_tools_list')]:
            post=Mock(side_effect=before+[TimeoutError('PRIVATE-TOKEN')])
            code,out,err=self.run_main(post)
            self.assertEqual(code,1);self.assertEqual(out,'')
            self.assertEqual(json.loads(err)['stage'],stage)
            self.assertEqual(json.loads(err)['category'],'timeout');self.assertNotIn('PRIVATE',err)
            self.assertEqual(post.call_count,len(before)+1)

    def test_module_load_failure_is_sanitized(self):
        code,out,err=self.run_main(load_error=OSError('PRIVATE-PATH'))
        self.assertEqual(code,1);self.assertEqual(out,'');self.assertNotIn('PRIVATE',err)
        self.assertEqual(json.loads(err)['stage'],'resolver_module_load')

    def test_safe_categories_do_not_leak_response_content(self):
        cases=[(ssl.SSLError('PRIVATE'),'tls_error'),(urllib.error.URLError('PRIVATE'),'url_transport_error'),
            (json.JSONDecodeError('PRIVATE','PRIVATE',0),'json_decode_error'),(RuntimeError('PRIVATE'),'runtime_error'),
            (KeyError('PRIVATE'),'response_shape_error')]
        for error,category in cases:
            with self.subTest(category=category):
                code,out,err=self.run_main(Mock(side_effect=error))
                self.assertEqual(code,1);self.assertEqual(json.loads(err)['category'],category);self.assertNotIn('PRIVATE',err)

    def test_protocol_body_never_printed(self):
        code,out,err=self.run_main(Mock(return_value=({'error':{'message':'PRIVATE-TOKEN','data':'PRIVATE-BODY'}},None)))
        self.assertEqual(code,1);self.assertEqual(json.loads(err)['category'],'protocol_error');self.assertNotIn('PRIVATE',err)

    def test_missing_tool_and_pagination_limit_remain_fail_closed(self):
        post=Mock(side_effect=[({'result':{}},'s'),({},None)]+[({'result':{'tools':[],'nextCursor':'PRIVATE-CURSOR'}},None)]*10)
        code,out,err=self.run_main(post)
        self.assertEqual(code,1);self.assertEqual(out,'');self.assertEqual(post.call_count,12)
        self.assertEqual(json.loads(err)['category'],'required_tool_missing');self.assertNotIn('PRIVATE',err)

    def test_schema_mismatch_never_calls_script(self):
        for tool in ({'name':module.TOOL}, {'name':module.TOOL,'inputSchema':{'type':'object','required':['code','other'],'properties':{'code':{'type':'string'}}}}):
            post=Mock(side_effect=[({'result':{}},'s'),({},None),({'result':{'tools':[tool]}},None)])
            code,out,err=self.run_main(post)
            self.assertEqual(code,1);self.assertEqual(post.call_count,3)

    def test_probe_is_literal_only_and_not_an_aws_call(self):
        import ast
        tree=ast.parse(module.PROBE_CODE)
        self.assertFalse(any(isinstance(n,(ast.Call,ast.Import,ast.ImportFrom,ast.Attribute)) for n in ast.walk(tree)))
        self.assertEqual(ast.literal_eval(tree.body[0].value),{'SecretString':module.PROBE_MARKER})

    def test_bad_probe_response_remains_sanitized_and_closed(self):
        for envelope in ({'status':'working','task_id':'PRIVATE'}, {'status':'error','stderr':'PRIVATE'},
                         {'return_value':{'SecretString':'PRIVATE'}}, {'stdout':'PRIVATE',**{'return_value':{'SecretString':module.PROBE_MARKER}}}):
            post=Mock(side_effect=[({'result':{}},'s'),({},None),({'result':{'tools':[TOOL]}},None),({'result':envelope},None)])
            code,out,err=self.run_main(post)
            self.assertEqual(code,1);self.assertEqual(out,'');self.assertNotIn('PRIVATE',err)
            self.assertEqual(json.loads(err)['stage'],'mcp_constant_script_probe')

if __name__=='__main__':unittest.main()

