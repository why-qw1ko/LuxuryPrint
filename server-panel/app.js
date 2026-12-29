'use strict';
const $ = (selector) => document.querySelector(selector);
// Locally embedded linear icons, based on the ISC-licensed Lucide icon set.
const ICONS = {
  dashboard: ['M3 3h7v9H3z', 'M14 3h7v5h-7z', 'M14 12h7v9h-7z', 'M3 16h7v5H3z'],
  shield: ['M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z', 'm9 12 2 2 4-4'],
  logout: ['M10 17v4H4V3h6v4', 'M14 8l4 4-4 4', 'M18 12H8'],
  refresh: ['M20 11a8 8 0 0 0-14-5L4 8', 'M4 4v4h4', 'M4 13a8 8 0 0 0 14 5l2-2', 'M16 16h4v4'],
  plus: ['M12 5v14', 'M5 12h14'],
  cards: ['M3 3h8v8H3z', 'M13 3h8v8h-8z', 'M3 13h8v8H3z', 'M13 13h8v8h-8z'],
  list: ['M8 6h13', 'M8 12h13', 'M8 18h13', 'M3 6h.01', 'M3 12h.01', 'M3 18h.01'],
  search: ['M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16z', 'm21 21-4.35-4.35'],
  server: ['M4 3h16v7H4z', 'M4 14h16v7H4z', 'M7 6.5h.01', 'M7 17.5h.01'],
  globe: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M2 12h20', 'M12 2a15 15 0 0 1 0 20', 'M12 2a15 15 0 0 0 0 20'],
  monitor: ['M3 4h18v13H3z', 'M8 21h8', 'M12 17v4'],
  info: ['M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20z', 'M12 11v5', 'M12 8h.01'],
  alert: ['M12 3 2 21h20L12 3z', 'M12 9v4', 'M12 17h.01'],
  close: ['M18 6 6 18', 'M6 6l12 12'],
  sun: ['M12 16a4 4 0 1 0 0-8 4 4 0 0 0 0 8z', 'M12 2v2', 'M12 20v2', 'M4.93 4.93l1.42 1.42', 'm17.65 17.65 1.42 1.42', 'M2 12h2', 'M20 12h2', 'm4.93 19.07 1.42-1.42', 'm17.65 6.35 1.42-1.42'],
  moon: ['M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13z'],
  copy: ['M8 8h12v13H8z', 'M16 8V3H4v13h4'],
  check: ['M20 6 9 17l-5-5']
};
function icon(name) { const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor'); svg.setAttribute('stroke-width', '1.7'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round'); svg.setAttribute('aria-hidden', 'true'); svg.classList.add('icon'); for (const data of ICONS[name]) { const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', data); svg.append(path); } return svg; }
function setIcon(selector, name) { const element = $(selector); if (element) element.replaceChildren(icon(name)); }
setIcon('[data-page="overview"] .nav-icon', 'dashboard'); setIcon('[data-page="security"] .nav-icon', 'shield'); setIcon('#logout', 'logout'); setIcon('.refresh-icon', 'refresh'); setIcon('.search > span', 'search'); setIcon('.stat-icon.blue', 'server'); setIcon('.stat-icon.green', 'globe'); setIcon('.stat-icon.orange', 'monitor'); setIcon('.lock-icon', 'shield'); setIcon('#overview .notice > span', 'info'); setIcon('#security .notice > span', 'alert'); setIcon('.dialog-close', 'close');
const themeButton = document.createElement('button'); themeButton.type = 'button'; themeButton.className = 'theme-button';
function setTheme(theme, save = false) { document.documentElement.dataset.theme = theme; themeButton.replaceChildren(icon(theme === 'dark' ? 'sun' : 'moon')); themeButton.title = theme === 'dark' ? '切换到浅色模式' : '切换到暗色模式'; themeButton.setAttribute('aria-label', themeButton.title); if (save) localStorage.setItem('panel-theme', theme); }
const preferredDark = window.matchMedia('(prefers-color-scheme: dark)');
setTheme(localStorage.getItem('panel-theme') || (preferredDark.matches ? 'dark' : 'light')); themeButton.addEventListener('click', () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true)); preferredDark.addEventListener('change', event => { if (!localStorage.getItem('panel-theme')) setTheme(event.matches ? 'dark' : 'light'); });
$('.top-right > span:nth-child(2)').classList.add('connection-label'); $('.top-right').insertBefore(themeButton, $('.top-avatar'));
let csrf = '', mode = 'password', services = [], projects = [], mfaEnabled = false, editingId = null, editingPort = null, deletingId = null, view = localStorage.getItem('panel-view') === 'table' ? 'table' : 'cards';
$('#security').append($('#password-card').content.cloneNode(true));
async function api(path, body) {
  const options = body === undefined ? {} : { method: 'POST', headers: {'Content-Type': 'application/json', 'X-CSRF-Token': csrf}, body: JSON.stringify(body) };
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) { if (res.status === 401 && path !== '/api/login') showLogin(); throw new Error(data.error || '请求失败'); }
  return data;
}
function showLogin() { $('#login').hidden = false; $('#app').hidden = true; csrf = ''; $('#credential').value = ''; }
async function showApp() {
  const state = await api('/api/session');
  if (!state.authenticated) return showLogin();
  csrf = state.csrf; mfaEnabled = state.mfa; $('#login').hidden = true; $('#app').hidden = false;
  updateMfa(); await refresh();
}
function updateMfa() { $('#mfa-status').textContent = mfaEnabled ? '已绑定' : '未绑定'; $('#mfa-status').classList.toggle('enabled', mfaEnabled); $('#mfa-start').hidden = mfaEnabled; $('#password-methods').hidden = !mfaEnabled; }
document.querySelectorAll('[name="password-auth"]').forEach(radio => radio.addEventListener('change', () => { const isTotp = radio.value === 'totp' && radio.checked; if (!radio.checked) return; $('#password-current-label').textContent = isTotp ? '验证器动态码' : '当前密码'; $('#password-current').type = isTotp ? 'text' : 'password'; $('#password-current').inputMode = isTotp ? 'numeric' : 'text'; $('#password-current').autocomplete = isTotp ? 'one-time-code' : 'current-password'; $('#password-current').value = ''; }));
$('#password-form').addEventListener('submit', async event => { event.preventDefault(); const button = event.submitter; const next = $('#password-new').value; $('#password-error').textContent = ''; if (next !== $('#password-confirm').value) { $('#password-error').textContent = '两次输入的新密码不一致'; return; } button.disabled = true; try { await api('/api/password/change', {kind: document.querySelector('[name="password-auth"]:checked').value, current: $('#password-current').value, new: next}); event.target.reset(); showLogin(); $('#login-error').textContent = '密码已更新，请重新登录。'; } catch (error) { $('#password-error').textContent = error.message; } finally { button.disabled = false; } });
document.querySelectorAll('[data-mode]').forEach(button => button.addEventListener('click', () => {
  mode = button.dataset.mode;
  document.querySelectorAll('[data-mode]').forEach(tab => { const active = tab === button; tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); });
  const input = $('#credential'); input.value = ''; input.type = mode === 'password' ? 'password' : 'text'; input.inputMode = mode === 'totp' ? 'numeric' : 'text'; input.autocomplete = mode === 'password' ? 'current-password' : 'one-time-code'; input.placeholder = mode === 'password' ? '请输入管理员密码' : '请输入 6 位动态码'; $('#login-label').textContent = mode === 'password' ? '管理员密码' : '动态验证码'; $('#login-error').textContent = ''; input.focus();
}));
$('#login-form').addEventListener('submit', async event => { event.preventDefault(); const button = event.submitter; button.disabled = true; $('#login-error').textContent = ''; try { await api('/api/login', {kind: mode, value: $('#credential').value}); await showApp(); } catch (error) { $('#login-error').textContent = error.message; } finally { button.disabled = false; } });
$('#logout').addEventListener('click', async () => { try { await api('/api/logout', {}); showLogin(); } catch (error) { window.location.reload(); } });
document.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => { const page = button.dataset.page; $('#overview').hidden = page !== 'overview'; $('#security').hidden = page !== 'security'; $('#breadcrumb-current').textContent = page === 'overview' ? '项目概览' : '安全设置'; document.querySelectorAll('[data-page]').forEach(item => item.classList.toggle('active', item === button)); }));
function cell(row, text, className = '') { const td = document.createElement('td'); td.textContent = text; td.className = className; row.append(td); return td; }
const viewSwitch = document.createElement('div'); viewSwitch.className = 'view-switch'; viewSwitch.setAttribute('aria-label', '展示方式');
for (const [key, label, iconName] of [['cards', '卡片', 'cards'], ['table', '列表', 'list']]) { const button = document.createElement('button'); button.type = 'button'; button.append(icon(iconName), document.createTextNode(label)); button.dataset.view = key; button.addEventListener('click', () => { view = key; localStorage.setItem('panel-view', view); render(); }); viewSwitch.append(button); }
$('#search').parentElement.parentElement.append(viewSwitch);
const addProject = document.createElement('button'); addProject.type = 'button'; addProject.className = 'button primary'; addProject.append(icon('plus'), document.createTextNode('添加项目')); const headingActions = document.createElement('div'); headingActions.className = 'heading-actions'; $('#refresh').before(headingActions); headingActions.append($('#refresh'), addProject);
$('#overview .page-heading .muted').textContent = '集中查看本机监听服务和手动添加的项目入口。'; $('#overview .footer').textContent = 'SERVER PANEL · 服务与项目概览';
const projectDialog = $('#project-dialog');
function editProject(project) { editingPort = null; editingId = project ? project.id : null; $('#project-dialog-title').textContent = project ? '编辑项目' : '添加项目'; $('#project-dialog-help').textContent = '保存访问入口，适用于当前服务器或其他服务器。'; $('#project-server-label').textContent = '服务器名称'; $('#project-server').placeholder = '例如：生产服务器'; $('#project-server').maxLength = 80; $('#project-url').required = true; $('#project-url-required').hidden = false; $('#project-name').value = project?.name || ''; $('#project-url').value = project?.url || ''; $('#project-server').value = project?.server || ''; $('#project-description').value = project?.description || ''; $('#project-error').textContent = ''; projectDialog.showModal(); }
function editService(service) { editingId = null; editingPort = service.port; const custom = service.override || {}; $('#project-dialog-title').textContent = '编辑发现的服务'; $('#project-dialog-help').textContent = '自定义信息与端口绑定；端口被其他程序复用时请重新检查。'; $('#project-server-label').textContent = '项目路径（可手动填写）'; $('#project-server').placeholder = '留空时显示自动发现的路径'; $('#project-server').maxLength = 1024; $('#project-url').required = false; $('#project-url-required').hidden = true; $('#project-name').value = custom.name || service.container || service.process || ''; $('#project-url').value = custom.url || ''; $('#project-server').value = custom.path || ''; $('#project-description').value = custom.description || ''; $('#project-error').textContent = ''; projectDialog.showModal(); }
addProject.addEventListener('click', () => editProject(null)); document.querySelectorAll('[data-close-dialog]').forEach(button => button.addEventListener('click', () => projectDialog.close()));
$('#project-form').addEventListener('submit', async event => { event.preventDefault(); const button = event.submitter; button.disabled = true; $('#project-error').textContent = ''; try { const common = {name: $('#project-name').value, url: $('#project-url').value, description: $('#project-description').value}; if (editingPort !== null) await api('/api/services/save', {...common, port: editingPort, path: $('#project-server').value}); else await api('/api/projects/save', {...common, id: editingId, server: $('#project-server').value}); projectDialog.close(); await refresh(); } catch (error) { $('#project-error').textContent = error.message; } finally { button.disabled = false; } });
function deleteProject(project) { deletingId = project.id; $('#delete-name').textContent = project.name; $('#delete-error').textContent = ''; $('#delete-dialog').showModal(); }
$('#delete-cancel').addEventListener('click', () => $('#delete-dialog').close());
$('#delete-confirm').addEventListener('click', async event => { event.currentTarget.disabled = true; try { await api('/api/projects/delete', {id: deletingId}); $('#delete-dialog').close(); await refresh(); } catch (error) { $('#delete-error').textContent = error.message; } finally { event.currentTarget.disabled = false; } });
function windowIcon(service) { return icon(service.manual ? 'globe' : 'server'); }
function serviceName(s) { return s.manual ? s.name : (s.override?.name || s.container || s.process || '未识别的服务'); }
function serviceSource(s) { return s.manual ? (s.server || '手动添加') : (s.container ? 'Docker 容器' : (s.process ? '监听进程' : '暂无进程权限或归属信息')); }
function openLink(s) { if (!s.manual && !s.public && !s.override?.url) return null; const a = document.createElement('a'); if (s.manual || s.override?.url) { a.href = s.manual ? s.url : s.override.url; a.textContent = '打开项目 ↗'; } else { const url = new URL(location.href); url.protocol = 'http:'; url.port = String(s.port); url.pathname = '/'; url.search = ''; url.hash = ''; a.href = url.href; a.textContent = '尝试访问 ↗'; a.title = '使用 HTTP 打开此端口，服务可能不支持网页访问'; } a.target = '_blank'; a.rel = 'noopener noreferrer'; return a; }
function actionButton(label, handler) { const button = document.createElement('button'); button.className = 'text-action'; button.textContent = label; button.type = 'button'; button.addEventListener('click', handler); return button; }
function render() {
  const all = [...projects.map(project => ({...project, manual: true})), ...services];
  const query = $('#search').value.trim().toLowerCase();
  const matches = all.filter(s => [s.port, serviceName(s), s.server, s.url, s.description, s.process, s.executable, s.working_dir, s.project_dir, s.override?.path, s.override?.description].some(value => String(value || '').toLowerCase().includes(query)));
  const body = $('#services'); body.replaceChildren(); body.className = view === 'cards' ? 'service-grid' : 'table-wrap';
  viewSwitch.querySelectorAll('button').forEach(button => { const active = button.dataset.view === view; button.classList.toggle('active', active); button.setAttribute('aria-pressed', String(active)); });
  $('#total').textContent = services.length; $('#public-count').textContent = services.filter(s => s.public).length; $('#local-count').textContent = services.filter(s => !s.public).length; $('#count-badge').textContent = all.length;
  const discoveredPath = s => s.override?.path || s.project_dir || (!s.container && s.working_dir) || '';
  const location = s => discoveredPath(s) || (s.container_dir ? `容器内：${s.container_dir}` : '无法读取');
  const detailRows = s => {
    if (s.manual) return [['访问地址', s.url], ['备注', s.description || '—'], ['来源', '手动添加']];
    const rows = [['监听端口', String(s.port)], ['监听进程', s.process || '无法读取'], ['项目 / 工作目录', location(s)]];
    if (s.executable) rows.push(['进程可执行文件', s.executable]);
    if (s.container && s.project_dir && s.container_dir) rows.push(['容器内工作目录', s.container_dir]);
    if (s.override?.description) rows.push(['备注', s.override.description]);
    return rows;
  };
  if (view === 'cards') for (const service of matches) {
    const card = document.createElement('article'); card.className = 'service-card';
    const top = document.createElement('div'); top.className = 'card-top';
    const glyph = document.createElement('span'); glyph.className = 'card-icon'; glyph.append(windowIcon(service));
    const status = document.createElement('span'); status.className = service.manual ? 'card-status unverified' : 'card-status'; status.textContent = service.manual ? '未检测' : '● 监听中'; top.append(glyph, status);
    const name = document.createElement('h3'); name.textContent = serviceName(service);
    const source = document.createElement('p'); source.className = 'card-source'; source.textContent = serviceSource(service);
    const meta = document.createElement('div'); meta.className = 'card-meta';
    for (const [label, value] of detailRows(service)) { const item = document.createElement('div'); const key = document.createElement('span'); const val = document.createElement('strong'); key.textContent = label; val.textContent = value; item.append(key, val); meta.append(item); }
    const bottom = document.createElement('div'); bottom.className = 'card-bottom'; const actions = document.createElement('div'); actions.className = 'card-actions';
    actions.append(actionButton('编辑', () => service.manual ? editProject(service) : editService(service)));
    if (service.manual) actions.append(actionButton('删除', () => deleteProject(service)));
    bottom.append(actions); const link = openLink(service); if (link) bottom.append(link);
    card.append(top, name, source, meta, bottom); body.append(card);
  } else {
    const table = document.createElement('table'); const head = document.createElement('thead'); const header = document.createElement('tr');
    for (const label of ['服务 / 项目', '端口', '进程', '项目 / 工作目录', '可执行文件', '状态', '操作']) { const th = document.createElement('th'); th.textContent = label; header.append(th); }
    head.append(header); table.append(head); const rows = document.createElement('tbody');
    for (const service of matches) {
      const row = document.createElement('tr'); const first = cell(row, serviceName(service)); first.title = serviceSource(service);
      cell(row, service.manual ? (new URL(service.url).port || '默认') : String(service.port), 'port');
      cell(row, service.manual ? serviceSource(service) : (service.process || '无法读取'));
      cell(row, service.manual ? service.url : location(service), 'addresses');
      cell(row, service.manual ? '—' : (service.executable || '无法读取'), 'addresses');
      cell(row, service.manual ? '未检测' : '● 监听中', service.manual ? '' : 'listening');
      const action = cell(row, ''); action.classList.add('table-actions'); const link = openLink(service); if (link) action.append(link);
      action.append(actionButton('编辑', () => service.manual ? editProject(service) : editService(service)));
      if (service.manual) action.append(actionButton('删除', () => deleteProject(service)));
      rows.append(row);
    }
    table.append(rows); body.append(table);
  }
  if (!matches.length) { const empty = document.createElement('div'); empty.className = 'empty'; empty.textContent = query ? '没有匹配的服务' : '暂未发现非系统监听端口'; body.append(empty); }
  $('#table-foot').textContent = `显示 ${matches.length} 项，共 ${all.length} 项；统计仅包含本机监听端口`;
}
async function refresh() { const button = $('#refresh'); button.disabled = true; try { const data = await api('/api/services'); services = data.services; projects = data.projects || []; render(); if (data.warning) $('#table-foot').textContent += '；' + data.warning; } catch (error) { const empty = document.createElement('div'); empty.className = 'empty error'; empty.textContent = error.message; $('#services').replaceChildren(empty); } finally { button.disabled = false; } }
$('#refresh').addEventListener('click', refresh); $('#search').addEventListener('input', render);
const copySecret = document.createElement('button'); copySecret.type = 'button'; copySecret.className = 'copy-button'; copySecret.setAttribute('aria-label', '复制验证器密钥'); copySecret.title = '复制验证器密钥'; copySecret.append(icon('copy')); $('#mfa-secret').after(copySecret);
let copyTimer;
copySecret.addEventListener('click', async () => { const value = $('#mfa-secret').textContent; if (!value) return; try { if (navigator.clipboard && window.isSecureContext) await navigator.clipboard.writeText(value); else { const field = document.createElement('textarea'); field.className = 'clipboard-field'; field.value = value; document.body.append(field); field.select(); const copied = document.execCommand('copy'); field.remove(); if (!copied) throw new Error('copy failed'); } copySecret.replaceChildren(icon('check')); copySecret.setAttribute('aria-label', '已复制'); copySecret.title = '已复制'; clearTimeout(copyTimer); copyTimer = setTimeout(() => { copySecret.replaceChildren(icon('copy')); copySecret.setAttribute('aria-label', '复制验证器密钥'); copySecret.title = '复制验证器密钥'; }, 2500); } catch (_) { $('#mfa-error').textContent = '复制失败，请手动选择密钥复制。'; } });
$('#mfa-start').addEventListener('click', async event => { event.currentTarget.disabled = true; try { const data = await api('/api/mfa/start', {}); $('#mfa-secret').textContent = data.secret; $('#mfa-setup').hidden = false; $('#mfa-error').textContent = ''; } catch (error) { $('#mfa-error').textContent = error.message; $('#mfa-setup').hidden = false; } finally { event.currentTarget.disabled = false; } });
$('#mfa-form').addEventListener('submit', async event => { event.preventDefault(); const button = event.submitter; button.disabled = true; try { await api('/api/mfa/confirm', {code: $('#mfa-code').value}); mfaEnabled = true; updateMfa(); $('#mfa-secret').textContent = ''; $('#mfa-code').value = ''; $('#mfa-setup').hidden = true; } catch (error) { $('#mfa-error').textContent = error.message; } finally { button.disabled = false; } });
showApp().catch(() => showLogin());
