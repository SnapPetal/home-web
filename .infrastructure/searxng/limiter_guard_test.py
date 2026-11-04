"""Dependency-free tests for mandatory origin guarding."""
import pathlib
import runpy
import sys
import types
import unittest
from unittest.mock import Mock, patch
from limiter_guard import LimiterGuard, sanitize_request, wait_ready

class DatabaseError(Exception):
    pass

class GuardTests(unittest.TestCase):
    def env(self, **changes):
        env = dict(REMOTE_ADDR='127.0.0.1', PATH_INFO='/search', REQUEST_METHOD='GET',
                   HTTP_CF_CONNECTING_IP='8.8.8.8', HTTP_X_FORWARDED_FOR='169.254.1.1, garbage',
                   HTTP_X_REAL_IP='1.1.1.1', HTTP_FORWARDED='for=1.1.1.1')
        env.update(changes)
        return env

    def test_spoofed_headers_replaced(self):
        env = self.env()
        self.assertEqual(sanitize_request(env), '8.8.8.8')
        self.assertEqual(env['HTTP_X_FORWARDED_FOR'], '8.8.8.8')
        self.assertEqual(env['HTTP_X_REAL_IP'], '8.8.8.8')
        self.assertNotIn('HTTP_FORWARDED', env)

    def test_address_normalization(self):
        for value, expected in [('::ffff:8.8.8.8', '8.8.8.8'),
                                ('2606:4700:4700:0000::1111', '2606:4700:4700::1111')]:
            self.assertEqual(sanitize_request(self.env(REMOTE_ADDR='::ffff:127.0.0.1',
                                                        HTTP_CF_CONNECTING_IP=value)), expected)

    def test_bad_transport(self):
        for value in (None, '', '10.0.0.1', '8.8.8.8', '::', '::1%eth0'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                sanitize_request(self.env(REMOTE_ADDR=value))

    def test_bad_visitor(self):
        for value in (None, '', '8.8.8.8,1.1.1.1', ' 8.8.8.8', '8.8.8.8 ', '127.0.0.1',
                      '169.254.1.1', '10.0.0.1', '::1', 'fe80::1', '2606:4700::1%eth0',
                      '224.0.0.1', 'ff0e::1', '100.64.0.1'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                sanitize_request(self.env(HTTP_CF_CONNECTING_IP=value))

    def test_health_exception(self):
        env = self.env(PATH_INFO='/healthz')
        del env['HTTP_CF_CONNECTING_IP']
        self.assertEqual(sanitize_request(env), '127.0.0.1')
        self.assertEqual(env['HTTP_X_FORWARDED_FOR'], '127.0.0.1')
        for path, method, value in [('/healthz/', 'GET', None), ('/healthz', 'POST', None),
                                    ('/search', 'GET', None), ('/healthz', 'GET', 'bad')]:
            with self.subTest(path=path, method=method), self.assertRaises(ValueError):
                sanitize_request(self.env(PATH_INFO=path, REQUEST_METHOD=method, HTTP_CF_CONNECTING_IP=value))

    def invoke(self, ping=None, installed=True, env=None):
        application, start = Mock(return_value=[b'upstream']), Mock()
        guard = LimiterGuard(application, ping or Mock(return_value=True), lambda: installed, (DatabaseError,))
        result = guard(env if env is not None else self.env(), start)
        return application, start, result

    def test_success(self):
        application, start, result = self.invoke()
        application.assert_called_once()
        start.assert_not_called()
        self.assertEqual(result, [b'upstream'])

    def test_failures_closed(self):
        for ping, installed in [(Mock(side_effect=DatabaseError('secret')), True),
                                (Mock(return_value=False), True), (Mock(return_value=True), False)]:
            application, start, result = self.invoke(ping=ping, installed=installed)
            application.assert_not_called()
            self.assertEqual(start.call_args.args[0], '503 Service Unavailable')
            self.assertNotIn(b'secret', b''.join(result))
            self.assertIn(('Cache-Control', 'no-store'), start.call_args.args[1])

    def test_health_checks_database(self):
        env = self.env(PATH_INFO='/healthz')
        del env['HTTP_CF_CONNECTING_IP']
        application, start, _ = self.invoke(Mock(side_effect=DatabaseError), env=env)
        application.assert_not_called()
        self.assertEqual(start.call_args.args[0], '503 Service Unavailable')

    def test_bad_headers_closed(self):
        application, start, _ = self.invoke(env=self.env(HTTP_CF_CONNECTING_IP='bad'))
        application.assert_not_called()
        self.assertEqual(start.call_args.args[0], '403 Forbidden')

    def test_no_positive_health_cache(self):
        application = Mock(return_value=[])
        guard = LimiterGuard(application, Mock(side_effect=[True, DatabaseError()]), lambda: True, (DatabaseError,))
        guard(self.env(), Mock())
        start = Mock()
        guard(self.env(), start)
        application.assert_called_once()
        self.assertEqual(start.call_args.args[0], '503 Service Unavailable')

    def test_wait_retries(self):
        ping, sleep = Mock(side_effect=[DatabaseError(), False, True]), Mock()
        wait_ready(ping, (DatabaseError,), sleep=sleep)
        self.assertEqual(ping.call_count, 3)
        self.assertEqual(sleep.call_count, 2)

    def test_wait_times_out(self):
        with self.assertRaisesRegex(RuntimeError, 'unavailable at startup') as error:
            wait_ready(Mock(side_effect=DatabaseError('secret')), (DatabaseError,), timeout=1,
                       clock=Mock(side_effect=[0, 2]), sleep=Mock())
        self.assertNotIn('secret', str(error.exception))

    def test_wsgi_assembly_and_assertions(self):
        for enabled, installed, present in [(True, True, True), (False, True, True),
                                            (True, False, True), (True, True, False)]:
            with self.subTest(enabled=enabled, installed=installed, present=present):
                probe, actual = Mock(), Mock()
                probe.ping.return_value = actual.ping.return_value = True
                original = Mock()
                upstream = types.SimpleNamespace(wsgi_app=original)
                searx = types.ModuleType('searx')
                searx.get_setting = {'server.limiter': enabled, 'valkey.url': 'valkey://127.0.0.1:6379/0'}.get
                searx.limiter = types.SimpleNamespace(is_installed=lambda: installed)
                searx.valkeydb = types.SimpleNamespace(client=lambda: actual if present else None)
                modules = {
                    'searx': searx, 'searx.webapp': types.SimpleNamespace(app=upstream),
                    'valkey': types.SimpleNamespace(Valkey=types.SimpleNamespace(from_url=lambda url: probe),
                        exceptions=types.SimpleNamespace(ValkeyError=DatabaseError)),
                    'valkey.backoff': types.SimpleNamespace(NoBackoff=lambda: None),
                    'valkey.retry': types.SimpleNamespace(Retry=lambda *args: None),
                }
                with patch.dict(sys.modules, modules):
                    path = str(pathlib.Path(__file__).with_name('wsgi.py'))
                    if enabled and installed and present:
                        result = runpy.run_path(path)
                        self.assertIs(result['app'], upstream)
                        self.assertIsInstance(upstream.wsgi_app, LimiterGuard)
                        self.assertIs(upstream.wsgi_app.application, original)
                        probe.close.assert_called_once()
                        actual.connection_pool.disconnect.assert_called_once()
                        actual.connection_pool.reset.assert_called_once()
                        self.assertEqual(actual.connection_pool.connection_kwargs.update.call_args.kwargs['socket_timeout'], 1)
                    else:
                        with self.assertRaises(RuntimeError):
                            runpy.run_path(path)

if __name__ == '__main__':
    unittest.main()

