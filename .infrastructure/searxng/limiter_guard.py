"""Fail-closed WSGI boundary for the cloudflared-only SearXNG origin.

Loopback is a transport boundary, not process authentication: every workload on
this shared network must be trusted. Same-zone Cloudflare Workers also belong to
the trust boundary. Never expose this listener through a public endpoint.
This module intentionally has no SearXNG dependencies, logging, or startup side effects.
"""

from ipaddress import ip_address
import time


def normalized_ip(value):
    """Parse one address, rejecting lists, whitespace and IPv6 scope IDs."""
    if not isinstance(value, str) or not value or value != value.strip() or '%' in value:
        raise ValueError('Invalid address')
    addr = ip_address(value)
    return getattr(addr, 'ipv4_mapped', None) or addr


def sanitize_request(environ):
    """Accept only loopback transport and overwrite visitor-controlled headers."""
    peer = normalized_ip(environ.get('REMOTE_ADDR'))
    if not peer.is_loopback:
        raise ValueError('Untrusted transport')
    # Only the exact health route may omit the edge header. Remove forwarded
    # headers even here so malformed spoofed values never reach ProxyFix.
    health = environ.get('PATH_INFO') == '/healthz' and environ.get('REQUEST_METHOD') in ('GET', 'HEAD')
    visitor = environ.get('HTTP_CF_CONNECTING_IP')
    if visitor is None and health:
        addr = peer
    else:
        addr = normalized_ip(visitor)
        if not addr.is_global or addr.is_multicast:
            raise ValueError('Invalid visitor address')
    canonical = str(addr)
    environ['HTTP_X_FORWARDED_FOR'] = canonical
    environ['HTTP_X_REAL_IP'] = canonical
    # Not used by SearXNG's ProxyFix; remove to avoid future middleware ambiguity.
    environ.pop('HTTP_FORWARDED', None)
    return canonical


def wait_ready(ping, errors, timeout=30, interval=0.5, clock=time.monotonic, sleep=time.sleep):
    """Wait a bounded time before importing webapp, without leaking exceptions."""
    deadline = clock() + timeout
    while True:
        try:
            if ping():
                return
        except errors:
            pass
        remaining = deadline - clock()
        if remaining <= 0:
            raise RuntimeError('SearXNG limiter database unavailable at startup') from None
        sleep(min(interval, remaining))


class LimiterGuard:
    def __init__(self, application, ping, installed, errors):
        self.application = application
        self.ping = ping
        self.installed = installed
        self.errors = errors

    @staticmethod
    def reject(start_response, status, body):
        start_response(status, [('Content-Type', 'text/plain; charset=utf-8'),
                                ('Content-Length', str(len(body))),
                                ('Cache-Control', 'no-store')])
        return [body]

    def __call__(self, environ, start_response):
        try:
            sanitize_request(environ)
        except (ValueError, TypeError):
            return self.reject(start_response, '403 Forbidden', b'Forbidden\n')
        try:
            ready = self.installed() and self.ping()
        except self.errors:
            ready = False
        if not ready:
            return self.reject(start_response, '503 Service Unavailable', b'Service unavailable\n')
        return self.application(environ, start_response)

