"""Non-secret AWS MCP connectivity/protocol check before any image push."""
import json
from pathlib import Path
import runpy
import sys


def check(post):
    response, session = post({'jsonrpc':'2.0','id':1,'method':'initialize','params':{
        'protocolVersion':'2024-11-05','clientInfo':{'name':'asm-preflight','version':'1.0.0'},'capabilities':{}}})
    if 'result' not in response or 'error' in response:
        raise RuntimeError('MCP initialization failed')
    post({'jsonrpc':'2.0','method':'notifications/initialized'},session)
    cursor = None
    for page in range(10):
        params = {} if cursor is None else {'cursor':cursor}
        response,_ = post({'jsonrpc':'2.0','id':page+2,'method':'tools/list','params':params},session)
        if 'error' in response:
            raise RuntimeError('MCP tools discovery failed')
        result=response.get('result') or {}
        if any(tool.get('name')=='aws___call_aws' for tool in result.get('tools',[])):
            return
        cursor=result.get('nextCursor')
        if not cursor:break
    raise RuntimeError('Required resolver tool is unavailable')


if __name__=='__main__':
    try:
        module=runpy.run_path(str(Path(__file__).with_name('asm-exec')),run_name='asm_preflight')
        check(module['_mcp_post'])
        print(json.dumps({'stage':'resolver_protocol_ready','secret_access':'not tested'}))
    except Exception:
        print('Secure resolver connectivity/protocol is unavailable; no secrets were requested.',file=sys.stderr)
        sys.exit(1)
