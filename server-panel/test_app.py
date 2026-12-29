import base64
import http.client
import json
import tempfile
import threading
import time
import unittest
import subprocess
from pathlib import Path
from unittest.mock import patch

import app


class PanelTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        app.DATA = Path(self.tmp.name) / 'data'
        app.DB = app.DATA / 'panel.sqlite3'
        app.SESSIONS.clear()
        app.FAILURES.clear()
        app.initialize('test password')
        self.server = app.ThreadingHTTPServer(('127.0.0.1', 0), app.Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.cookie = ''
        self.csrf = ''

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.tmp.cleanup()

    def request(self, method, path, payload=None, csrf=True):
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        headers = {'Cookie': self.cookie}
        data = None
        if payload is not None:
            headers['Content-Type'] = 'application/json'
            data = json.dumps(payload)
        if csrf:
            headers['X-CSRF-Token'] = self.csrf
        conn.request(method, path, data, headers)
        res = conn.getresponse()
        body = json.loads(res.read())
        if res.getheader('Set-Cookie'):
            self.cookie = res.getheader('Set-Cookie').split(';')[0]
        conn.close()
        return res.status, body

    def login(self, kind, value):
        status, body = self.request('POST', '/api/login', {'kind': kind, 'value': value})
        if status == 200:
            _, session = self.request('GET', '/api/session')
            self.csrf = session['csrf']
        return status, body

    def test_access_password_binding_and_totp_replay(self):
        self.assertEqual(self.request('GET', '/api/services')[0], 401)
        self.assertEqual(self.login('password', 'wrong')[0], 401)
        self.assertEqual(self.login('password', 'test password')[0], 200)
        self.assertEqual(self.request('POST', '/api/mfa/start', {}, csrf=False)[0], 403)
        status, binding = self.request('POST', '/api/mfa/start', {})
        self.assertEqual(status, 200)
        secret = binding['secret']
        counter = int(time.time() // 30)
        with patch('app.time.time', return_value=counter * 30):
            self.assertEqual(self.request('POST', '/api/mfa/confirm', {'code': 'wrong'})[0], 400)
            self.assertEqual(self.request('POST', '/api/mfa/confirm', {'code': app.totp(secret, counter)})[0], 200)
            self.assertEqual(self.request('POST', '/api/logout', {})[0], 200)
            self.assertEqual(self.login('totp', app.totp(secret, counter))[0], 401)
        with patch('app.time.time', return_value=(counter + 1) * 30):
            self.assertEqual(self.login('totp', app.totp(secret, counter + 1))[0], 200)
            self.assertEqual(self.request('POST', '/api/logout', {})[0], 200)
            self.assertEqual(self.login('totp', app.totp(secret, counter + 1))[0], 401)
            self.assertEqual(self.login('password', 'test password')[0], 200)

    def test_login_throttling(self):
        for _ in range(8):
            self.assertEqual(self.login('password', 'wrong')[0], 401)
        self.assertEqual(self.login('password', 'test password')[0], 429)

    def test_standard_totp_vector(self):
        secret = base64.b32encode(b'12345678901234567890').decode()
        self.assertEqual(app.totp(secret, 1), '287082')

    def test_ime_guard_script_is_served(self):
        conn = http.client.HTTPConnection('127.0.0.1', self.server.server_port, timeout=3)
        conn.request('GET', '/ime-guard.js')
        response = conn.getresponse()
        self.assertEqual(response.status, 200)
        self.assertIn('javascript', response.getheader('Content-Type'))
        self.assertIn(b'shouldBlockEnter', response.read())
        conn.close()

    def test_manual_project_lifecycle_and_validation(self):
        project = {'name': '远程项目', 'url': 'https://example.com:8443/app', 'server': '备用服务器', 'description': '测试'}
        self.assertEqual(self.request('POST', '/api/projects/save', project)[0], 401)
        self.assertEqual(self.login('password', 'test password')[0], 200)
        self.assertEqual(self.request('POST', '/api/projects/save', project, csrf=False)[0], 403)
        for bad in ('javascript:alert(1)', 'https://user:pass@example.com/', 'https://example.com:99999', 'http://example.com\\@bad'):
            self.assertEqual(self.request('POST', '/api/projects/save', {**project, 'url': bad})[0], 400)
        self.assertEqual(self.request('POST', '/api/projects/save', project)[0], 200)
        with patch('app.discover', return_value=[]):
            status, result = self.request('GET', '/api/services')
        self.assertEqual(status, 200)
        self.assertEqual(result['projects'][0]['name'], '远程项目')
        project_id = result['projects'][0]['id']
        self.assertEqual(self.request('POST', '/api/projects/save', {**project, 'id': project_id, 'name': '已修改'})[0], 200)
        self.assertEqual(app.list_projects()[0]['name'], '已修改')
        self.assertEqual(self.request('POST', '/api/projects/delete', {'id': project_id})[0], 200)
        self.assertEqual(app.list_projects(), [])
        self.assertEqual(self.request('POST', '/api/projects/delete', {'id': project_id})[0], 404)

    def test_password_change_requires_reauthentication_and_revokes_session(self):
        self.assertEqual(self.login('password', 'test password')[0], 200)
        request = {'kind': 'password', 'current': 'wrong', 'new': 'new test password'}
        self.assertEqual(self.request('POST', '/api/password/change', request, csrf=False)[0], 403)
        self.assertEqual(self.request('POST', '/api/password/change', request)[0], 403)
        self.assertEqual(self.request('POST', '/api/password/change', {**request, 'current': 'test password', 'new': 'short'})[0], 400)
        self.assertEqual(self.request('POST', '/api/password/change', {**request, 'current': 'test password'})[0], 200)
        self.assertEqual(self.request('GET', '/api/services')[0], 401)
        self.assertEqual(self.login('password', 'test password')[0], 401)
        self.assertEqual(self.login('password', 'new test password')[0], 200)

    def test_password_change_with_totp_keeps_authenticator(self):
        self.assertEqual(self.login('password', 'test password')[0], 200)
        secret = base64.b32encode(b'12345678901234567890').decode()
        app.write_setting('totp', secret)
        code = app.totp(secret, int(time.time() // 30))
        self.assertEqual(self.request('POST', '/api/password/change', {'kind': 'totp', 'current': code, 'new': 'another strong password'})[0], 200)
        self.assertEqual(app.read_setting('totp'), secret)
        self.assertEqual(self.login('password', 'another strong password')[0], 200)

    def test_discovery_paths_filter_and_port_overrides(self):
        self.assertEqual(self.login('password', 'test password')[0], 200)
        payload = {'port': 3003, 'name': '我的项目', 'url': '', 'path': '/srv/my-project', 'description': '说明'}
        self.assertEqual(self.request('POST', '/api/services/save', payload)[0], 200)
        self.assertEqual(self.request('POST', '/api/services/save', {**payload, 'port': True})[0], 400)
        self.assertEqual(self.request('POST', '/api/services/save', {**payload, 'url': 'javascript:alert(1)'})[0], 400)
        def fake_run(args, **kwargs):
            if '/usr/bin/ss' in args:
                return subprocess.CompletedProcess(args, 0, 'LISTEN 0 4096 0.0.0.0:3003 0.0.0.0:* users:(("docker-proxy",pid=11,fd=7))\nLISTEN 0 5 0.0.0.0:4330 0.0.0.0:* users:(("pmlogger",pid=12,fd=7))\n', '')
            if '/usr/bin/ls' in args:
                return subprocess.CompletedProcess(args, 0, 'lrwx 1 0 0 0 Jun 1 00:00 /proc/11/exe -> /usr/bin/docker-proxy\nlrwx 1 0 0 0 Jun 1 00:00 /proc/11/cwd -> /\n', '')
            if 'ps' in args:
                return subprocess.CompletedProcess(args, 0, json.dumps({'Names': 'chatgpt2api', 'Ports': '0.0.0.0:3003->80/tcp'}) + '\n', '')
            if 'inspect' in args:
                return subprocess.CompletedProcess(args, 0, '/chatgpt2api\t/home/ubuntu/chatgpt2api\t/app\n', '')
            raise AssertionError(args)
        with patch('app.subprocess.run', side_effect=fake_run):
            services = app.discover()
        self.assertEqual(len(services), 1)
        self.assertEqual(services[0]['container'], 'chatgpt2api')
        self.assertEqual(services[0]['project_dir'], '/home/ubuntu/chatgpt2api')
        self.assertEqual(services[0]['executable'], '/usr/bin/docker-proxy')
        self.assertEqual(services[0]['override']['path'], '/srv/my-project')


if __name__ == '__main__':
    unittest.main()
