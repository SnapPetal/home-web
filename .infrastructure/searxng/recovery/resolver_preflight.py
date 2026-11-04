"""Non-secret AWS MCP connectivity/protocol check before any image push."""
import json
from pathlib import Path
import runpy
import sys
import ssl
import urllib.error


# Labels are fixed here, never derived from responses, exception text or URLs.
STAGE = 'resolver_module_load'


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


def check(post):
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
        if any(tool.get('name')=='aws___call_aws' for tool in result.get('tools',[])):
            return
        cursor=result.get('nextCursor')
        if not cursor:break
    raise RequiredToolMissing('Required resolver tool is unavailable')


def main():
    global STAGE
    STAGE = 'resolver_module_load'
    try:
        module=runpy.run_path(str(Path(__file__).with_name('asm-exec')),run_name='asm_preflight')
        check(module['_mcp_post'])
        print(json.dumps({'stage':'resolver_protocol_ready','secret_access':'not tested'}))
        return 0
    except Exception as error:
        print(json.dumps(safe_diagnostic(error)),file=sys.stderr)
        return 1


if __name__=='__main__':
    sys.exit(main())

