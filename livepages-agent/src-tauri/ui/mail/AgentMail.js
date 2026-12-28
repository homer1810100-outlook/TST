'use strict';
/* ═══════════════════════════════════════════════════════════════
   AGENT MAIL — транспорт к локальному HTTP-серверу desktop-агента.

   Почтовые методы NexusMail идут напрямую в агент, а не на PHP-сервер:
   POST http://127.0.0.1:{http_port}/mail с заголовком X-Agent-Token.

   Порт и токен агента в веб-версии берутся из списка агентов пользователя
   (POST /AgentManager {metod:'agent_list'} → http_port, local_api_token),
   тем же способом, что File Manager.

   В нативном окне агента (ADR-09 §6 B, файл отдаётся роутом /mailbox)
   discovery не нужен: порт берётся из location, токен — из ?token=,
   presence считается локально онлайн. См. _isLocalWindow / _localAgent.

   Ответ агента: {success:true, ...} либо {success:false, code, error}.
   post() сохраняет прежнюю форму App.API.post — {status, ok, data},
   поэтому вызывающий код NexusMail менять не нужно.

   Контракт: workers/mail_worker/PROTOCOL.md (§2 коды, §3 формы, §4 методы).
   ═══════════════════════════════════════════════════════════════ */
window.AgentMail = (function () {
  // Тексты ошибок по кодам из PROTOCOL.md §2 (EN).
  const ERROR_TEXT = {
    auth_error:         'Authentication failed',
    account_not_open:   'Mailbox is not connected',
    body_unavailable:   'Message is no longer on the server',
    worker_unavailable: 'Mail engine is not running',
    agent_unavailable:  'Desktop Agent is not reachable',
  };

  const DEFAULT_PORT       = 8090;
  const PING_TIMEOUT_MS    = 1500;
  const REQUEST_TIMEOUT_MS = 60000;

  let _agent = null;        // { agent_id, http_port, local_api_token } | null
  let _online = false;      // присутствие связанного агента (agent_status_changed с сервера)
  let _loadPromise = null;  // дедупликация параллельных запросов списка агентов

  function _base() {
    return 'http://127.0.0.1:' + (_agent ? _agent.http_port : DEFAULT_PORT);
  }

  /** Нативное окно агента: страница сама отдаётся с 127.0.0.1:{http_port}. */
  function _isLocalWindow() {
    return typeof location !== 'undefined'
      && (location.hostname === '127.0.0.1' || location.hostname === 'localhost');
  }

  /** Локальный агент: порт из location, токен из ?token= (его добавляет tray.rs).
      Discovery через сервер в этом случае не нужен — агент и есть это окно. */
  function _localAgent() {
    return {
      agent_id:        '',
      http_port:       Number(location.port) || DEFAULT_PORT,
      local_api_token: new URLSearchParams(location.search).get('token') || '',
    };
  }

  function _agentUnavailable() {
    return { success: false, code: 'agent_unavailable', error: ERROR_TEXT.agent_unavailable };
  }

  /** Загружает связанного агента пользователя (кэшируется). */
  async function loadAgent(force) {
    if (_agent && !force) return _agent;
    // Нативное окно агента (ADR-09 §6 B): агент локальный, presence всегда онлайн.
    if (_isLocalWindow()) {
      _agent  = _localAgent();
      _online = true;
      return _agent;
    }
    if (_loadPromise) return _loadPromise;
    _loadPromise = (async () => {
      try {
        const res  = await App.API.post('/AgentManager', { metod: 'agent_list' });
        const list = res?.data?.agents || [];
        const found = list.find(a => a.local_api_token && Number(a.is_online) === 1)
                   || list.find(a => a.local_api_token)
                   || null;
        _agent = found ? {
          agent_id:        String(found.agent_id || ''),
          http_port:       Number(found.http_port) || DEFAULT_PORT,
          local_api_token: String(found.local_api_token || ''),
        } : null;
        _online = !!(_agent && Number(found.is_online) === 1);
      } catch (e) {
        _agent = null;
        _online = false;
      } finally {
        _loadPromise = null;
      }
      return _agent;
    })();
    return _loadPromise;
  }

  /** Обновляет присутствие агента (из agent_status_changed с серверного WS). */
  function setOnline(v) { _online = !!v; }

  /** Присутствие связанного агента: false → локальный HTTP-сервер не дёргаем. */
  function isOnline() { return _online; }

  /** Проверяет, отвечает ли агент на GET /ping (без токена). */
  async function isReachable() {
    const agent = await loadAgent();
    if (!agent || !_online) return false;
    try {
      const ctrl  = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), PING_TIMEOUT_MS);
      const r     = await fetch(_base() + '/ping', { signal: ctrl.signal, mode: 'cors' });
      clearTimeout(timer);
      return r.ok;
    } catch (e) {
      return false;
    }
  }

  /** Подставляет текст ошибки по коду, если он известен. */
  function _normalize(data) {
    if (data && data.success === false && data.code && ERROR_TEXT[data.code]) {
      data.error = ERROR_TEXT[data.code];
    }
    return data;
  }

  /** POST /mail {metod, ...} — форма ответа как у App.API.post. */
  async function post(body) {
    const agent = await loadAgent();
    // Агент офлайн (по presence) — не стучимся в закрытый порт и не шумим в консоль.
    if (!agent || !_online) return { status: 0, ok: false, data: _agentUnavailable() };
    try {
      const ctrl  = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
      const res   = await fetch(_base() + '/mail', {
        method:  'POST',
        mode:    'cors',
        headers: {
          'Content-Type':  'application/json',
          'Accept':        'application/json',
          'X-Agent-Token': agent.local_api_token,
        },
        body: JSON.stringify(body),
      });
      clearTimeout(timer);
      const data = _normalize(await res.json().catch(() => null)) || _agentUnavailable();
      return { status: res.status, ok: res.ok, data };
    } catch (e) {
      return { status: 0, ok: false, data: _agentUnavailable() };
    }
  }

  /** POST /mail/upload (multipart, поле file) → {upload_id, filename, mime, size}. */
  async function upload(file) {
    const agent = await loadAgent();
    if (!agent || !_online) return _agentUnavailable();
    const fd = new FormData();
    fd.append('file', file, file.name);
    try {
      const res  = await fetch(_base() + '/mail/upload', {
        method:  'POST',
        mode:    'cors',
        headers: { 'X-Agent-Token': agent.local_api_token },
        body:    fd,
      });
      const data = await res.json().catch(() => null);
      return _normalize(data) || _agentUnavailable();
    } catch (e) {
      return _agentUnavailable();
    }
  }

  /** EventSource на /mail/events?token=... (token — локальный секрет агента).
      Офлайн → null, чтобы вызывающий код не открывал бесконечный реконнект. */
  function eventSource() {
    if (!_agent || !_online) return null;
    return new EventSource(_base() + '/mail/events?token=' + encodeURIComponent(_agent.local_api_token));
  }

  /** База endpoint'а вложений агента: http://127.0.0.1:{port}/mail/attachment/ */
  function attachmentBase() {
    if (!_agent) return null;
    return _base() + '/mail/attachment/';
  }

  /** Полный URL вложения агента с токеном: .../mail/attachment/{id}[?dl=1]&token=... */
  function attachmentUrl(id, download) {
    if (!_agent || id == null || id === '') return null;
    const query = [];
    if (download) query.push('dl=1');
    query.push('token=' + encodeURIComponent(_agent.local_api_token));
    return attachmentBase() + encodeURIComponent(id) + '?' + query.join('&');
  }

  /** Открывает папку с вложением на машине агента (WS-команда open_folder).
      Программное скачивание из webview ненадёжно: у Tauri/WebView2 нет
      обработчика скачиваний, и <a download> с blob молча игнорируется. Файл
      вложения при этом уже лежит локально у агента (attachment_path его
      материализует), поэтому открываем его в проводнике. Для агента за NAT —
      отдельный механизм: ADR-08-mail-model.md §5.

      В нативном окне (ADR-09 §6 B / DQ5) агент на этой же машине, поэтому
      сначала идём в локальный /fs/open; серверный WS-релей остаётся fallback. */
  async function download(id, filename) {
    const agent = await loadAgent();
    if (!agent || id == null || id === '') return false;
    // open_folder осмысленен только для агента на этой же машине.
    if (!(await isReachable())) return false;
    try {
      const info = await post({ metod: 'attachment_path', attachment_id: id });
      const path = info && info.data && info.data.path;
      if (!path) return false;

      // Локальный вызов: окно живёт в том же процессе, что и агент.
      if (_isLocalWindow()) {
        const r = await fetch(_base() + '/fs/open?path=' + encodeURIComponent(path), {
          headers: { 'X-Agent-Token': agent.local_api_token },
        });
        const data = await r.json().catch(() => null);
        if (data && data.opened) return true;
        // Локально не вышло — ниже серверный fallback (если он доступен).
      }

      // Веб-версия (или fallback): open_folder через серверный WS-релей.
      if (!window.App || !window.App.API) return false;
      const res = await App.API.post('/AgentManager', {
        metod: 'file_operation',
        agent_id: agent.agent_id,
        operation: 'open_folder',
        params: { path },
      });
      return !!(res && res.data && res.data.success);
    } catch (e) {
      return false;
    }
  }

  return {
    loadAgent,
    isReachable,
    isOnline,
    setOnline,
    post,
    upload,
    eventSource,
    attachmentBase,
    attachmentUrl,
    download,
    errorText: code => ERROR_TEXT[code] || 'Request failed',
    getAgent:  () => _agent,
    reset:     () => { _agent = null; _online = false; },
  };
})();
