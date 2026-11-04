"""Runs inside disposable CI app, never against production; no search terms."""
import http.client
import valkey


def search(visitor='8.8.8.8', spoof='9.9.9.9'):
    connection = http.client.HTTPConnection('127.0.0.1', 8080, timeout=5)
    headers = {
        'CF-Connecting-IP': visitor,
        'X-Forwarded-For': spoof,
        'X-Real-IP': spoof,
        'X-Forwarded-Proto': 'https',
        'Accept': 'text/html',
        'Accept-Encoding': 'gzip, deflate',
        'Accept-Language': 'en-US,en;q=0.9',
        'User-Agent': 'Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Dest': 'document',
    }
    # Empty search exercises limiter before query handling, without engine I/O.
    connection.request('GET', '/search', headers=headers)
    response = connection.getresponse()
    code = response.status
    response.read()
    connection.close()
    return code


codes = [search(spoof=f'9.9.9.{i+1}') for i in range(20)]
assert codes[0] < 400, codes
assert 429 in codes, ('No real limiter enforcement', codes)
assert search(spoof='1.0.0.1') == 429, 'Forged forwarding header reset quota'
assert search(visitor='1.1.1.1') < 400, 'Distinct visitors share counters'

# Fill only the disposable CI store; PING can succeed while writes fail.
client = valkey.Valkey(host='127.0.0.1', socket_timeout=2)
assert client.ping()
full = False
# Large allocation failure may leave room after its input buffer is released.
# Fill progressively smaller allocations so the limiting path truly cannot write.
for size in (1024 * 1024, 16 * 1024, 256):
    full = False
    for i in range(4096):
        try:
            client.set(f'test-memory-{size}-{i}', b'x' * size)
        except valkey.exceptions.OutOfMemoryError:
            full = True
            break
assert full, 'Expected bounded noeviction store to reject writes'
assert client.ping()
# Tiny counters may legitimately fit after a larger allocation is denied.
# Do not mislabel that as a limiter bypass. Inject a deterministic *write*
# denial in this disposable test store to verify fail-closed handling.
client.flushdb()
client.execute_command('ACL', 'SETUSER', 'default', '-set', '-eval', '-evalsha')
try:
    assert client.ping()
    code = search(visitor='8.8.4.4')
    assert code == 503, ('Datastore write denial failed open', code)
finally:
    client.execute_command('ACL', 'SETUSER', 'default', '+set', '+eval', '+evalsha')
assert search(visitor='8.8.4.4') < 400, 'Write recovery did not restore service'
client.set('restart-must-discard', 'temporary')
print('Real 429, distinct clients, forged forwarding headers, bounded memory and write-denial recovery verified')

