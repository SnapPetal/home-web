"""Non-secret AWS MCP connectivity/protocol check before any image push."""
import json
from pathlib import Path
import runpy
import sys
import ssl
import urllib.error


# Labels are fixed here, never derived from responses, exception text or URLs.
STAGE = 'resolver_module_load'
TOOL = 'aws___run_script'
PROBE_MARKER = 'asm-exec-public-protocol-probe'
# Synthetic data only. No imports, environment access or AWS API call.
PROBE_CODE = "result = {'SecretString': 'asm-exec-public-protocol-probe'}\nresult"


class ProtocolError(RuntimeError):
    pass


class RequiredToolMissing(RuntimeError):
    pass


def safe_diagnostic(error):
    category = 'unexpected_error'
    if isinstance(error, urllib.error.HTTPError):
        category = 'http_error'
    elif isinstance(error, ssl.SSLError):
        category = 'tls_error'
    elif isinstance(error, TimeoutError):
        category = 'timeout'
    elif isinstance(error, urllib.error.URLError):
        category = 'url_transport_error'
    elif isinstance(error, json.JSONDecodeError):
        category = 'json_decode_error'
    elif isinstance(error, RequiredToolMissing):
        category = 'required_tool_missing'
    elif isinstance(error, ProtocolError):
        category = 'protocol_error'
    elif isinstance(error, RuntimeError):
        category = 'runtime_error'
    elif isinstance(error, OSError):
        category = 'os_error'
    elif isinstance(error, (KeyError, TypeError, ValueError)):
        category = 'response_shape_error'
    result = {'stage':STAGE, 'category':category, 'secret_access':'not requested'}
    if isinstance(error, urllib.error.HTTPError):
        # Do not coerce strings/objects: their conversion could expose content.
        status = error.code
        if type(status) is int and 100 <= status <= 599:
            result['http_status'] = status
    return result


def validate_schema(tool):
    schema = tool.get('inputSchema') or {}
    required = schema.get('required')
    properties = schema.get('properties') or {}
    if (schema.get('type') != 'object' or not isinstance(required,list)
            or set(required) != {'code'} or properties.get('code',{}).get('type') != 'string'):
        raise ProtocolError('Unsupported advertised script input schema')


def probe(post, session, extract):
    global STAGE
    STAGE = 'mcp_constant_script_probe'
    response,_ = post({'jsonrpc':'2.0','id':99,'method':'tools/call',
                      'params':{'name':TOOL,'arguments':{'code':PROBE_CODE}}},session)
    if 'error' in response:
        raise ProtocolError('Script probe rejected')
    result = response.get('result')
    if not isinstance(result,dict) or result.get('isError'):
        raise ProtocolError('Script probe failed')
    # These are the two envelope forms supported by the pinned official wrapper.
    if 'content' in result:
        if (not isinstance(result['content'],list) or len(result['content']) != 1
                or result['content'][0].get('type') != 'text'):
            raise ProtocolError('Unexpected script result envelope')
        envelope = json.loads(result['content'][0]['text'])
    else:
        envelope = result
    if (not isinstance(envelope,dict) or envelope.get('status') in ('error','working')
            or envelope.get('task_id') or envelope.get('stdout') or envelope.get('stderr')
            or envelope.get('return_value') != {'SecretString':PROBE_MARKER}
            or extract(envelope) != PROBE_MARKER):
        raise ProtocolError('Official resolver response contract not verified')


def check(post, extract):
    global STAGE
    STAGE = 'mcp_initialize'
    response, session = post({'jsonrpc':'2.0','id':1,'method':'initialize','params':{
        'protocolVersion':'2024-11-05','clientInfo':{'name':'asm-preflight','version':'1.0.0'},'capabilities':{}}})
    if 'result' not in response or 'error' in response:
        raise ProtocolError('MCP initialization failed')
    STAGE = 'mcp_initialized_notification'
    post({'jsonrpc':'2.0','method':'notifications/initialized'},session)
    cursor = None
    for page in range(10):
        params = {} if cursor is None else {'cursor':cursor}
        STAGE = 'mcp_tools_list'
        response,_ = post({'jsonrpc':'2.0','id':page+2,'method':'tools/list','params':params},session)
        if 'error' in response:
            raise ProtocolError('MCP tools discovery failed')
        result=response.get('result') or {}
        matches = [tool for tool in result.get('tools',[]) if tool.get('name') == TOOL]
        if matches:
            if len(matches) != 1:
                raise ProtocolError('Ambiguous script tool')
            validate_schema(matches[0])
            probe(post,session,extract)
            return
        cursor=result.get('nextCursor')
        if not cursor:break
    raise RequiredToolMissing('Required resolver tool is unavailable')


def main():
    global STAGE
    STAGE = 'resolver_module_load'
    try:
        module=runpy.run_path(str(Path(__file__).with_name('asm-exec')),run_name='asm_preflight')
        check(module['_mcp_post'],module['_extract_secret_string'])
        print(json.dumps({'stage':'resolver_protocol_ready','secret_access':'not tested'}))
        return 0
    except Exception as error:
        diagnostic = safe_diagnostic(error)
        if isinstance(error, urllib.error.HTTPError):
            # HTTPError owns a response stream. Python 3.14 warns on implicit
            # cleanup, including its potentially sensitive URL/reason repr.
            try:
                error.close()
            except Exception:
                # Cleanup must not replace the sanitized failure diagnostic.
                pass
        print(json.dumps(diagnostic),file=sys.stderr)
        return 1


if __name__=='__main__':
    sys.exit(main())

