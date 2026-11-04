"""Granian target: wsgi:app. Startup and request gating are mandatory.

The image must replace the stock searx.webapp:app target with this module, not
load the guard as an optional SearXNG plugin. Keep wsgi.py and limiter_guard.py on PYTHONPATH.
"""

import valkey
from valkey.backoff import NoBackoff
from valkey.retry import Retry
from searx import get_setting

from limiter_guard import LimiterGuard, wait_ready


def bounded(client):
    # URL options can override from_url keyword arguments. Apply limits to the
    # pool before its first connection instead; never log connection details.
    client.connection_pool.connection_kwargs.update(
        socket_connect_timeout=1.0,
        socket_timeout=1.0,
        retry=Retry(NoBackoff(), 0),
        retry_on_timeout=False,
    )
    return client


def build_app():
    if not get_setting('server.limiter'):
        raise RuntimeError('SearXNG limiter must be enabled')
    url = get_setting('valkey.url') or get_setting('redis.url')
    if not url:
        raise RuntimeError('SearXNG limiter database must be configured')
    probe = bounded(valkey.Valkey.from_url(url))
    try:
        wait_ready(probe.ping, (valkey.exceptions.ValkeyError,))
    finally:
        probe.close()

    # Import only after the readiness gate: upstream otherwise starts without
    # installing the limiter when its initial Valkey connection fails.
    from searx.webapp import app as upstream
    from searx import limiter, valkeydb

    client = valkeydb.client()
    if not limiter.is_installed() or client is None:
        raise RuntimeError('SearXNG limiter failed to initialize')
    # Discard the startup connection so every connection receives the bounds.
    client.connection_pool.disconnect()
    client.connection_pool.reset()
    bounded(client)
    def writable():
        # PING can succeed when noeviction denies limiter writes. One fixed,
        # expiring marker contains no visitor data and also detects that state.
        return client.set('SearXNG_guard_ready', '1', ex=2)

    try:
        ready = writable()
    except valkey.exceptions.ValkeyError:
        ready = False
    if not ready:
        raise RuntimeError('SearXNG limiter database unavailable after initialization') from None
    upstream.wsgi_app = LimiterGuard(
        upstream.wsgi_app, writable, limiter.is_installed,
        (valkey.exceptions.ValkeyError,),
    )
    return upstream


app = build_app()

