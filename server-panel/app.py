#!/usr/bin/env python3
"""Server overview and manually maintained project links; Python 3.10+."""
import argparse
import base64
from contextlib import contextmanager
import hashlib
import hmac
import json
import os
import re
import secrets
import sqlite3
import struct
import subprocess
import threading
import time
import urllib.parse
from http import cookies
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get('PANEL_DATA', ROOT / 'data'))
DB = DATA / 'panel.sqlite3'
SESSIONS = {}
FAILURES = {}
LOCK = threading.RLock()
TTL = 12 * 60 * 60
SYSTEM_PORTS = {22, 53, 323, 631}
SYSTEM_PROCESSES = {'sshd', 'systemd', 'systemd-resolve', 'containerd', 'cupsd', 'pmproxy', 'pmcd', 'pmlogger'}


@contextmanager
def database():
    con = sqlite3.connect(DB, timeout=5)
    try:
        con.execute('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
        con.execute('CREATE TABLE IF NOT EXISTS projects (id INTEGER PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, server TEXT NOT NULL, description TEXT NOT NULL)')
        con.execute('CREATE TABLE IF NOT EXISTS service_overrides (port INTEGER PRIMARY KEY, name TEXT NOT NULL, url TEXT NOT NULL, path TEXT NOT NULL, description TEXT NOT NULL)')
        yield con
        con.commit()
    except Exception:
        con.rollback()
        raise
    finally:
        con.close()


def read_setting(key):
    with database() as con:
        row = con.execute('SELECT value FROM settings WHERE key=?', (key,)).fetchone()
    return row[0] if row else None


def write_setting(key, value):
    with database() as con:
        con.execute('INSERT OR REPLACE INTO settings VALUES (?, ?)', (key, value))


def password_hash(password):
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode(), salt=salt, n=16384, r=8, p=1)
    return salt.hex() + ':' + digest.hex()


def list_projects():
    with database() as con:
        return [dict(zip(('id', 'name', 'url', 'server', 'description'), row)) for row in con.execute('SELECT id, name, url, server, description FROM projects ORDER BY id DESC')]


def validate_project(body, require_url=True):
    values = {}
    for key, limit in (('name', 80), ('url', 1024), ('server', 80), ('description', 200)):
        value = body.get(key, '')
        if not isinstance(value, str):
            raise ValueError('项目字段格式无效')
        value = value.strip()
        if len(value) > limit or any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise ValueError('项目字段过长或包含无效字符')
        values[key] = value
    if not values['name'] or (require_url and not values['url']):
        raise ValueError('请填写项目名称和访问地址' if require_url else '请填写项目名称')
    url = values['url']
    if not url:
        return values
    if '\\' in url or any(c.isspace() for c in url):
        raise ValueError('访问地址包含无效字符')
    try:
        parsed = urllib.parse.urlsplit(url)
        if parsed.scheme.lower() not in ('http', 'https') or not parsed.hostname or parsed.username is not None or parsed.password is not None:
            raise ValueError()
        if parsed.port is not None and not 1 <= parsed.port <= 65535:
            raise ValueError()
    except ValueError:
        raise ValueError('请输入不含账号密码的 HTTP 或 HTTPS 地址') from None
    return values


def initialize(password):
    if not password:
        raise ValueError('Password cannot be empty')
    DATA.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(DATA, 0o700)
    old = os.umask(0o077)
    try:
        if read_setting('password'):
            raise ValueError('Already initialized; refusing to replace existing credentials')
        write_setting('password', password_hash(password))
        os.chmod(DB, 0o600)
    finally:
        os.umask(old)


def password_ok(password):
    try:
        salt, expected = read_setting('password').split(':')
        actual = hashlib.scrypt(password.encode(), salt=bytes.fromhex(salt), n=16384, r=8, p=1)
        return hmac.compare_digest(actual, bytes.fromhex(expected))
    except (ValueError, AttributeError):
        return False


def totp(secret, counter):
    key = base64.b32decode(secret, casefold=True)
    digest = hmac.new(key, struct.pack('>Q', counter), hashlib.sha1).digest()
    offset = digest[-1] & 15
    return str((struct.unpack('>I', digest[offset:offset + 4])[0] & 0x7fffffff) % 1000000).zfill(6)


def consume_totp(secret, code):
    if not isinstance(code, str) or len(code) != 6 or not code.isascii() or not code.isdigit():
        return False
    current = int(time.time() // 30)
    with LOCK:
        last = int(read_setting('last_totp_counter') or '-1')
        for counter in (current - 1, current, current + 1):
            if counter > last and hmac.compare_digest(totp(secret, counter), code):
                write_setting('last_totp_counter', str(counter))
                return True
    return False


def discover():
    try:
        try:
            result = subprocess.run(['sudo', '-n', '/usr/bin/ss', '-H', '-lntp'], capture_output=True, text=True, timeout=4, check=True)
        except (OSError, subprocess.SubprocessError):
            result = subprocess.run(['ss', '-H', '-lntp'], capture_output=True, text=True, timeout=4, check=True)
    except (OSError, subprocess.SubprocessError):
        raise RuntimeError('无法读取监听端口，请确认系统已安装 ss。')
    found = {}
    for line in result.stdout.splitlines():
        cols = line.split()
        if len(cols) < 4:
            continue
        address = cols[3]
        try:
            port = int(address.rsplit(':', 1)[1])
        except (ValueError, IndexError):
            continue
        if port in SYSTEM_PORTS or port == SERVER_PORT:
            continue
        local = address.startswith(('127.', '[::1]'))
        entry = found.setdefault(port, {'port': port, 'addresses': [], 'public': False, 'process': '', 'pids': [], 'processes': []})
        entry['addresses'].append(address)
        entry['public'] |= not local
        for name, pid in re.findall(r'\("([^"\\]+)",pid=(\d+)', line):
            if name not in entry['processes']:
                entry['processes'].append(name[:80])
            if int(pid) not in entry['pids']:
                entry['pids'].append(int(pid))
        if entry['processes']:
            entry['process'] = entry['processes'][0]
    found = {port: item for port, item in found.items() if not item['processes'] or any(name not in SYSTEM_PROCESSES for name in item['processes'])}
    # Read executable and working-directory links only; never read process arguments or environment.
    pids = sorted({pid for item in found.values() for pid in item['pids']})[:128]
    paths = {}
    if pids:
        targets = [f'/proc/{pid}/{kind}' for pid in pids for kind in ('exe', 'cwd')]
        try:
            result = subprocess.run(['sudo', '-n', '/usr/bin/ls', '-lnd', '--quoting-style=literal', '--', *targets], capture_output=True, text=True, timeout=4)
            for line in result.stdout.splitlines():
                match = re.search(r'/proc/(\d+)/(exe|cwd) -> (.*)$', line)
                if match:
                    paths.setdefault(int(match.group(1)), {})[match.group(2)] = match.group(3)[:1024]
        except (OSError, subprocess.SubprocessError):
            pass
        for pid in pids:
            for kind in ('exe', 'cwd'):
                if kind not in paths.get(pid, {}):
                    try:
                        paths.setdefault(pid, {})[kind] = os.readlink(f'/proc/{pid}/{kind}')[:1024]
                    except OSError:
                        pass
    for item in found.values():
        item['executable'] = next((paths[pid]['exe'] for pid in item['pids'] if paths.get(pid, {}).get('exe')), '')
        item['working_dir'] = next((paths[pid]['cwd'] for pid in item['pids'] if paths.get(pid, {}).get('cwd')), '')
    # Docker access may be denied; socket discovery remains useful in that case.
    try:
        containers = subprocess.run(['sudo', '-n', '/usr/bin/docker', 'ps', '--format', '{{json .}}'], capture_output=True, text=True, timeout=4, check=True)
        names = set()
        for line in containers.stdout.splitlines():
            item = json.loads(line)
            for port in re.findall(r'(?:0\.0\.0\.0|\[::\]|127\.0\.0\.1|\[::1\]):(\d+)->\d+/tcp', item.get('Ports', '')):
                entry = found.get(int(port))
                if entry:
                    entry['container'] = item.get('Names', '')[:80]
                    if re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,79}', entry['container']):
                        names.add(entry['container'])
        if names:
            fmt = '{{.Name}}\t{{index .Config.Labels "com.docker.compose.project.working_dir"}}\t{{.Config.WorkingDir}}'
            inspect = subprocess.run(['sudo', '-n', '/usr/bin/docker', 'inspect', '--format', fmt, '--', *sorted(names)], capture_output=True, text=True, timeout=4, check=True)
            details = {}
            for line in inspect.stdout.splitlines():
                parts = line.split('\t')
                if len(parts) == 3:
                    details[parts[0].lstrip('/')] = (parts[1] if parts[1] != '<no value>' else '', parts[2])
            for entry in found.values():
                if entry.get('container') in details:
                    entry['project_dir'], entry['container_dir'] = details[entry['container']]
    except (OSError, ValueError, subprocess.SubprocessError):
        pass
    with database() as con:
        overrides = {row[0]: dict(zip(('name', 'url', 'path', 'description'), row[1:])) for row in con.execute('SELECT port,name,url,path,description FROM service_overrides')}
    for port, item in found.items():
        item['override'] = overrides.get(port)
    return sorted(found.values(), key=lambda item: item['port'])


class Handler(BaseHTTPRequestHandler):
    server_version = 'Panel'
    sys_version = ''

    def log_message(self, fmt, *args):
        # Do not log request paths, credentials, or tokens.
        pass

    def response(self, code, data, content_type='application/json; charset=utf-8', extra=()):
        body = json.dumps(data, ensure_ascii=False).encode() if content_type.startswith('application/json') else data
        self.send_response(code)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('X-Frame-Options', 'DENY')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        for key, value in extra:
            self.send_header(key, value)
        self.end_headers()
        self.wfile.write(body)

    def session(self):
        jar = cookies.SimpleCookie()
        try:
            jar.load(self.headers.get('Cookie', ''))
            sid = jar['panel_session'].value
        except (cookies.CookieError, KeyError):
            return None, None
        with LOCK:
            item = SESSIONS.get(sid)
            if not item or item['expires'] <= time.time():
                SESSIONS.pop(sid, None)
                return None, None
            return sid, item

    def body(self):
        if self.headers.get_content_type() != 'application/json':
            raise ValueError('invalid content type')
        length = int(self.headers.get('Content-Length', '0'))
        if length < 1 or length > 4096:
            raise ValueError('invalid request size')
        obj = json.loads(self.rfile.read(length))
        if not isinstance(obj, dict):
            raise ValueError('invalid body')
        return obj

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        static = {'/': ('index.html', 'text/html; charset=utf-8'), '/app.js': ('app.js', 'text/javascript; charset=utf-8'), '/ime-guard.js': ('ime-guard.js', 'text/javascript; charset=utf-8'), '/style.css': ('style.css', 'text/css; charset=utf-8')}
        if path in static:
            name, kind = static[path]
            return self.response(200, (ROOT / name).read_bytes(), kind)
        sid, session = self.session()
        if path == '/api/session':
            return self.response(200, {'authenticated': bool(session), 'csrf': session['csrf'] if session else None, 'mfa': bool(read_setting('totp')) if session else False})
        if not session:
            return self.response(401, {'error': '请先登录'})
        if path == '/api/services':
            try:
                services, warning = discover(), None
            except RuntimeError as exc:
                services, warning = [], str(exc)
            return self.response(200, {'services': services, 'projects': list_projects(), 'warning': warning, 'time': int(time.time())})
        self.response(404, {'error': '未找到请求的资源'})

    def do_POST(self):
        path = urllib.parse.urlsplit(self.path).path
        try:
            body = self.body()
        except (ValueError, json.JSONDecodeError):
            return self.response(400, {'error': '请求格式无效'})
        if path == '/api/login':
            # Global throttling also protects a single shared account from distributed guessing.
            with LOCK:
                now = time.time()
                FAILURES['global'] = [t for t in FAILURES.get('global', []) if t > now - 900]
                if len(FAILURES['global']) >= 8:
                    return self.response(429, {'error': '尝试次数过多，请 15 分钟后重试'})
                kind, value = body.get('kind'), body.get('value')
                if not isinstance(value, str) or len(value) > 256:
                    return self.response(400, {'error': '请输入有效的凭据'})
                secret = read_setting('totp')
                valid = (kind == 'password' and password_ok(value)) or (kind == 'totp' and secret and consume_totp(secret, value))
                if not valid:
                    FAILURES['global'].append(now)
                    return self.response(401, {'error': '凭据无效或动态码已使用'})
                FAILURES.clear()
                SESSIONS.clear()  # One administrator, one active session.
                sid = secrets.token_urlsafe(32)
                SESSIONS[sid] = {'csrf': secrets.token_urlsafe(32), 'expires': now + TTL}
            return self.response(200, {'ok': True}, extra=[('Set-Cookie', 'panel_session=' + sid + '; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200')])
        sid, session = self.session()
        if not session:
            return self.response(401, {'error': '请先登录'})
        if not hmac.compare_digest(self.headers.get('X-CSRF-Token', ''), session['csrf']):
            return self.response(403, {'error': '请求验证失败，请刷新页面'})
        if path == '/api/password/change':
            current, kind, new = body.get('current'), body.get('kind'), body.get('new')
            if not isinstance(current, str) or len(current) > 256 or not isinstance(new, str) or not 8 <= len(new) <= 256:
                return self.response(400, {'error': '新密码需要 8 至 256 个字符'})
            with LOCK:
                now = time.time()
                FAILURES['global'] = [t for t in FAILURES.get('global', []) if t > now - 900]
                if len(FAILURES['global']) >= 8:
                    return self.response(429, {'error': '尝试次数过多，请 15 分钟后重试'})
                secret = read_setting('totp')
                valid = (kind == 'password' and password_ok(current)) or (kind == 'totp' and secret and consume_totp(secret, current))
                if not valid:
                    FAILURES['global'].append(now)
                    return self.response(403, {'error': '当前密码或动态码无效'})
                write_setting('password', password_hash(new))
                FAILURES.clear()
                SESSIONS.clear()
            return self.response(200, {'ok': True}, extra=[('Set-Cookie', 'panel_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')])
        if path == '/api/services/save':
            try:
                port = body.get('port')
                if type(port) is not int or not 1 <= port <= 65535 or port in SYSTEM_PORTS or port == SERVER_PORT:
                    raise ValueError('端口无效')
                values = validate_project(body, require_url=False)
                custom_path = body.get('path', '')
                if not isinstance(custom_path, str) or len(custom_path) > 1024 or any(ord(c) < 32 or ord(c) == 127 for c in custom_path):
                    raise ValueError('项目路径格式无效')
            except ValueError as exc:
                return self.response(400, {'error': str(exc)})
            with database() as con:
                con.execute('INSERT OR REPLACE INTO service_overrides(port,name,url,path,description) VALUES (?,?,?,?,?)', (port, values['name'], values['url'], custom_path.strip(), values['description']))
            return self.response(200, {'ok': True})
        if path == '/api/projects/save':
            try:
                project = validate_project(body)
                project_id = body.get('id')
                if project_id is not None and (type(project_id) is not int or project_id < 1):
                    raise ValueError('项目编号无效')
            except ValueError as exc:
                return self.response(400, {'error': str(exc)})
            with database() as con:
                if project_id is None:
                    con.execute('INSERT INTO projects(name,url,server,description) VALUES (?,?,?,?)', tuple(project[k] for k in ('name', 'url', 'server', 'description')))
                else:
                    result = con.execute('UPDATE projects SET name=?,url=?,server=?,description=? WHERE id=?', (*[project[k] for k in ('name', 'url', 'server', 'description')], project_id))
                    if not result.rowcount:
                        return self.response(404, {'error': '项目不存在，可能已被删除'})
            return self.response(200, {'ok': True})
        if path == '/api/projects/delete':
            project_id = body.get('id')
            if type(project_id) is not int or project_id < 1:
                return self.response(400, {'error': '项目编号无效'})
            with database() as con:
                result = con.execute('DELETE FROM projects WHERE id=?', (project_id,))
                if not result.rowcount:
                    return self.response(404, {'error': '项目不存在，可能已被删除'})
            return self.response(200, {'ok': True})
        if path == '/api/logout':
            with LOCK:
                SESSIONS.pop(sid, None)
            return self.response(200, {'ok': True}, extra=[('Set-Cookie', 'panel_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0')])
        if path == '/api/mfa/start':
            if read_setting('totp'):
                return self.response(409, {'error': '已绑定动态验证器'})
            secret = base64.b32encode(secrets.token_bytes(20)).decode().rstrip('=')
            session['pending'] = {'secret': secret, 'expires': time.time() + 600}
            uri = 'otpauth://totp/' + urllib.parse.quote('Server Panel:admin') + '?' + urllib.parse.urlencode({'secret': secret, 'issuer': 'Server Panel', 'algorithm': 'SHA1', 'digits': 6, 'period': 30})
            return self.response(200, {'secret': secret, 'uri': uri})
        if path == '/api/mfa/confirm':
            with LOCK:
                pending = session.get('pending')
                if read_setting('totp') or not pending or pending['expires'] < time.time():
                    return self.response(400, {'error': '绑定已失效，请重新开始'})
                if pending.get('attempts', 0) >= 8:
                    return self.response(429, {'error': '尝试次数过多，请重新开始绑定'})
                code = body.get('code', '')
                current = int(time.time() // 30)
                matches = [n for n in (current - 1, current, current + 1) if isinstance(code, str) and code.isascii() and len(code) == 6 and hmac.compare_digest(totp(pending['secret'], n), code)]
                if not matches:
                    pending['attempts'] = pending.get('attempts', 0) + 1
                    return self.response(400, {'error': '验证码不正确，请检查时间同步'})
                write_setting('totp', pending['secret'])
                write_setting('last_totp_counter', str(matches[0]))
                session.pop('pending', None)
            return self.response(200, {'ok': True})
        self.response(404, {'error': '未找到请求的资源'})


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--init', action='store_true')
    parser.add_argument('--host', default='127.0.0.1')
    parser.add_argument('--port', type=int, default=7777)
    args = parser.parse_args()
    if args.init:
        import getpass
        first = getpass.getpass('设置管理员密码: ')
        if first != getpass.getpass('再次输入密码: '):
            raise SystemExit('两次密码不一致')
        initialize(first)
        print('管理员凭据已初始化。')
        return
    if not DB.exists() or not read_setting('password'):
        raise SystemExit('请先运行 python3 app.py --init 初始化管理员。')
    global SERVER_PORT
    SERVER_PORT = args.port
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f'服务已启动：{args.host}:{args.port}', flush=True)
    server.serve_forever()


SERVER_PORT = 7777
if __name__ == '__main__':
    main()
