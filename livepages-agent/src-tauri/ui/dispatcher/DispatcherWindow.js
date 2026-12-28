'use strict';
/* ═══════════════════════════════════════════════════════════════
   DISPATCHER WINDOW — standalone UI of the native Dispatcher window.

   The Dispatcher is its own native window (ADR-09 §6 C, route /dispatcher),
   NOT a mode of the Mail window. It lists the INBOX letters that are still
   `pending` (not downloaded yet) for every mailbox with the dispatcher enabled.

   Model — The Bat!'s dispatcher (reworked per user request):
     · One flat table, one checkbox per action in every row:
         Read    — flag the letter read on the server, keep it pending
         Receive — download the letter (accept)
         Delete  — remove the letter on the server
       (there is no "Open" flag by design: the body is not downloaded yet)
     · Window-local hotkeys (Settings → Dispatcher shortcuts) toggle the flags
       of the focused row; one key applies the marks (F2 / Enter by default).
     · Arrow keys move the row focus.
     · Mailboxes are tabs showing the pending count; a mailbox without pending
       mail has no tab.

   There is no preview pane and no filter bar: pending letters have no body and
   nothing worth filtering on.

   Contract: workers/mail_worker/PROTOCOL.md §3.4, §5.
     dispatcher_list  {account_id, page, per_page}
                      -> {items:[{id, from_email, from_name, subject,
                                  received_at, size, has_attachments,
                                  att_count, is_read}], total}
     dispatcher_read  {account_id, ids}   -> {count}
     dispatcher_apply {account_id, action, ids} -> {job_id, total}
     events: dispatcher_pending  {account_id, count}
             dispatcher_progress {job_id, done, total, failed, finished, error?}

   Transport: AgentMail (window.AgentMail), served from 127.0.0.1.
   ═══════════════════════════════════════════════════════════════ */

(function () {

  const PER_PAGE = 100;
  /** Auto-load threshold: start fetching the next page when this close to the end. */
  const SCROLL_TRIGGER = 120;
  /** Actions, in the order the checkbox columns appear. */
  const FLAGS = ['read', 'receive', 'delete'];
  /** Fallback hotkeys when the config has none (kept in sync with config.rs). */
  const DEFAULT_KEYS = {
    read: 'R', receive: 'G', delete: 'D', apply: 'F2',
    read_all: 'Shift+R', receive_all: 'Shift+G', delete_all: 'Shift+D',
  };

  /* ── helpers ─────────────────────────────────────────────────── */
  const INT = v => parseInt(v, 10) || 0;
  const $ = (s, el) => (el || document).querySelector(s);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, m => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]
  ));

  /* SVG-иконки (Lucide-совместимые контуры) — только то, что нужно диспетчеру. */
  const ICONS = {
    inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/>',
    ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  };
  const icon = (n, s) => '<span class="ic"><svg width="' + (s || 14) + '" height="' + (s || 14) +
    '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
    + (ICONS[n] || '') + '</svg></span>';

  /* ── dates & formatting ──────────────────────────────────────── */
  const MN = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const pad2 = n => (n < 10 ? '0' : '') + n;

  function fmtFull(ts) {
    const d = new Date(ts), now = new Date();
    return d.getDate() + ' ' + MN[d.getMonth()] +
      (d.getFullYear() !== now.getFullYear() ? ' ' + d.getFullYear() : '') +
      ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }
  function fmtBytes(b) {
    b = INT(b);
    if (b >= 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + ' MB';
    if (b >= 1024) return Math.round(b / 1024) + ' KB';
    return b + ' B';
  }
  function fmtDate(v) {
    if (!v) return '';
    const t = Date.parse(v);
    return isNaN(t) ? String(v) : fmtFull(t);
  }
  const plural = (n, one, few, many) => {
    const m = Math.abs(n) % 100, d = m % 10;
    if (m > 10 && m < 20) return many;
    if (d > 1 && d < 5) return few;
    if (d === 1) return one;
    return many;
  };
  const msgN = n => n + ' ' + plural(n, 'message', 'messages', 'messages');

  /* ── toast (Portfolio-free copy of the NexusMail toast) ──────── */
  function toast(text, opts) {
    opts = opts || {};
    const root = $('#toast-root');
    if (!root) return;
    while (root.children.length > 3) root.firstChild.remove();
    const el = document.createElement('div');
    el.className = 'tst';
    const icCls = opts.type === 'ok' ? 'okc' : (opts.type === 'err' ? 'err' : '');
    el.innerHTML = '<span class="tst-ic ' + icCls + '">' + icon(opts.ic || 'check', 13) + '</span>'
      + '<span class="tst-tx">' + esc(text) + '</span>';
    root.appendChild(el);
    let done = false;
    const kill = () => { if (done) return; done = true; el.classList.add('out'); setTimeout(() => el.remove(), 190); };
    setTimeout(kill, 4600);
  }

  /* ── hotkey mapping (must match Settings → Dispatcher shortcuts) ─ */
  const MODS = { Control: 1, Shift: 1, Alt: 1, Meta: 1 };
  const NAMED = {
    Space: 'Space', Enter: 'Enter', Tab: 'Tab', Escape: 'Escape',
    ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Minus: '-', Equal: '=', Comma: ',', Period: '.', Slash: '/', Backslash: '\\',
    Semicolon: ';', Quote: "'", BracketLeft: '[', BracketRight: ']', Backquote: '`',
  };
  function keyToken(e) {
    if (MODS[e.key]) return null;
    if (/^Key[A-Z]$/.test(e.code)) return e.code.slice(3);
    if (/^Digit[0-9]$/.test(e.code)) return e.code.slice(5);
    if (/^Numpad[0-9]$/.test(e.code)) return 'Numpad' + e.code.slice(6);
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.code)) return e.code;
    return NAMED[e.code] || null;
  }
  function comboOf(e) {
    const token = keyToken(e);
    if (!token) return null;
    const mods = [];
    if (e.ctrlKey) mods.push('Ctrl');
    if (e.altKey) mods.push('Alt');
    if (e.shiftKey) mods.push('Shift');
    if (e.metaKey) mods.push('Super');
    return mods.concat(token).join('+');
  }

  /** Reads the flag hotkeys from the agent settings; falls back to the defaults. */
  async function loadHotkeys() {
    let keys = {}, gen = {};
    try {
      const r = await fetch('/settings/get', { cache: 'no-store' });
      const d = await r.json();
      gen = (d && d.general) || {};
      keys = gen.dispatcher_keys || {};
    } catch (e) { /* keep the defaults */ }

    state.hotkeys = {
      read:        keys.read        != null ? String(keys.read)        : DEFAULT_KEYS.read,
      receive:     keys.receive     != null ? String(keys.receive)     : DEFAULT_KEYS.receive,
      delete:      keys.delete      != null ? String(keys.delete)      : DEFAULT_KEYS.delete,
      apply:       keys.apply       != null ? String(keys.apply)       : DEFAULT_KEYS.apply,
      read_all:    keys.read_all    != null ? String(keys.read_all)    : DEFAULT_KEYS.read_all,
      receive_all: keys.receive_all != null ? String(keys.receive_all) : DEFAULT_KEYS.receive_all,
      delete_all:  keys.delete_all  != null ? String(keys.delete_all)  : DEFAULT_KEYS.delete_all,
    };

    state.globalFlags = {
      read:    !!gen.dispatcher_all_read,
      receive: !!gen.dispatcher_all_receive,
      delete:  !!gen.dispatcher_all_delete,
    };

    const label = $('#lbl-apply');
    if (label) label.innerHTML = 'Apply' + (state.hotkeys.apply ? ' <kbd>' + esc(state.hotkeys.apply) + '</kbd>' : '');
  }

  /** Saves the global flags to the agent settings (§9 T1). */
  async function saveGlobalFlags() {
    try {
      await fetch('/settings/set', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          general: {
            dispatcher_all_read:    state.globalFlags.read,
            dispatcher_all_receive: state.globalFlags.receive,
            dispatcher_all_delete:  state.globalFlags.delete,
          }
        })
      });
    } catch (e) { console.error('Failed to save global flags:', e); }
  }

  /* ── state ───────────────────────────────────────────────────── */
  let state = null;      // see boot()
  let _es = null;        // EventSource
  let _esRetry = null;   // reconnect timer
  let _accRetry = 0;     // get_accounts retry counter (worker may not be up yet)
  let _reloadTimer = null;

  const countOf = a => INT(state.counts[a.id]);
  const hasMail = a => countOf(a) > 0;

  /* ── accounts & tabs ─────────────────────────────────────────── */
  async function loadAccounts() {
    const r = await AgentMail.post({ metod: 'get_accounts' });
    if (!r || !r.data || !r.data.success) {
      // The worker may still be starting — retry a few times before giving up.
      if (_accRetry++ < 20) { setTimeout(loadAccounts, 3000); }
      else toast((r && r.data && r.data.error) || 'Could not load mailboxes', { ic: 'ban', type: 'err' });
      return;
    }
    _accRetry = 0;
    state.accounts = (r.data.accounts || []).filter(a => a.dispatcher);
    state.accounts.forEach(a => { state.counts[a.id] = INT(a.pending); });
    state.loadedAccounts = true;
    activate();
  }

  /** Chooses the mailbox to show: the current one if it still has mail, else the first with mail. */
  function pickActive() {
    const withMail = state.accounts.filter(hasMail);
    if (state.acc && withMail.some(a => String(a.id) === String(state.acc.id))) return state.acc;
    if (state.wantAccount) {
      const wanted = withMail.find(a => String(a.id) === String(state.wantAccount));
      if (wanted) { state.wantAccount = ''; return wanted; }
    }
    return withMail[0] || null;
  }

  /** Picks and loads the active mailbox; renders the empty state when none has mail. */
  function activate() {
    const acc = pickActive();
    if (!acc) {
      state.acc = null; state.items = []; state.total = 0;
      state.flags.clear(); state.focusId = null;
      renderTabs(); renderBody();
      return;
    }
    if (state.acc && String(state.acc.id) === String(acc.id)) { renderTabs(); return; }
    state.acc = acc; state.flags.clear(); state.focusId = null; state.jobs.clear();
    renderTabs();
    load(true);
  }

  function selectAccount(id) {
    const acc = state.accounts.find(a => String(a.id) === String(id));
    if (!acc || (state.acc && String(state.acc.id) === String(acc.id))) return;
    state.acc = acc; state.flags.clear(); state.focusId = null; state.jobs.clear();
    renderTabs();
    load(true);
  }

  function renderTabs() {
    const box = $('#disp-tabs');
    const list = state.accounts.filter(hasMail);
    if (!list.length) { box.innerHTML = ''; return; }
    box.innerHTML = list.map(a => {
      const on = state.acc && String(state.acc.id) === String(a.id);
      const label = a.name || a.email || ('#' + a.id);
      const title = (a.name && a.email) ? a.name + ' <' + a.email + '>' : label;
      return '<button class="disp-tab' + (on ? ' on' : '') + '" type="button" data-acc="' + esc(a.id) + '"'
        + ' title="' + esc(title) + '">' + esc(label)
        + '<span class="disp-tab-n">' + countOf(a) + '</span></button>';
    }).join('');
  }

  /* ── data ────────────────────────────────────────────────────── */
  function reload() {
    if (_reloadTimer) clearTimeout(_reloadTimer);
    _reloadTimer = setTimeout(() => { _reloadTimer = null; load(true); }, 300);
  }

  async function load(reset) {
    if (!state.acc) { renderBody(); return; }
    if (reset) { state.page = 1; state.items = []; state.hasMore = true; }
    if (state.loading) return;

    state.loading = true;
    renderTable();
    const r = await AgentMail.post({
      metod: 'dispatcher_list', account_id: state.acc.id, page: state.page, per_page: PER_PAGE,
    });
    state.loading = false;
    if (!r || !r.data || !r.data.success) {
      toast((r && r.data && r.data.error) || 'Could not load the dispatcher queue', { ic: 'ban', type: 'err' });
      renderBody();
      return;
    }
    state.total = INT(r.data.total);
    const items = r.data.items || [];
    // Apply global flags to newly loaded items (§9 T1).
    items.forEach(it => {
      FLAGS.forEach(flag => {
        if (state.globalFlags[flag]) setFlag(it.id, flag, true);
      });
    });
    state.items = reset ? items : state.items.concat(items);
    applySort();
    state.hasMore = items.length > 0 && state.items.length < state.total;
    state.counts[state.acc.id] = state.total;

    // The mailbox is drained — drop it and move to the next one with pending mail.
    if (!state.total) {
      state.acc = null; state.focusId = null; state.flags.clear();
      renderTabs();
      activate();
      return;
    }
    if (!state.items.some(it => it.id === state.focusId)) state.focusId = state.items[0] ? state.items[0].id : null;
    renderTabs();
    renderBody();
  }

  /** Fetches the next page (called from the scroll handler). */
  function loadMore() {
    if (!state.acc || state.loading || !state.hasMore) return;
    state.page++;
    load(false);
  }

  /* ── sorting ─────────────────────────────────────────────────── */
  function sortValue(it, key) {
    if (key === 'from')    return String((it.from_name || '') + ' ' + (it.from_email || '')).toLowerCase();
    if (key === 'subject') return String(it.subject || '').toLowerCase();
    if (key === 'size')    return INT(it.size);
    return Date.parse(it.received_at) || 0;
  }
  function applySort() {
    const { key, dir } = state.sort;
    const mul = dir === 'asc' ? 1 : -1;
    state.items.sort((a, b) => {
      const va = sortValue(a, key), vb = sortValue(b, key);
      if (va < vb) return -1 * mul;
      if (va > vb) return 1 * mul;
      return 0;
    });
  }
  function toggleSort(key) {
    if (state.sort.key === key) state.sort.dir = state.sort.dir === 'asc' ? 'desc' : 'asc';
    else state.sort = { key, dir: key === 'received_at' ? 'desc' : 'asc' };
    applySort();
    if (state.items.length) state.focusId = state.items[0].id;
    renderBody();
  }

  /* ── flags ───────────────────────────────────────────────────── */
  function flagsOf(id) { return state.flags.get(id); }

  function setFlag(id, flag, value) {
    let f = state.flags.get(id);
    if (!f) { if (!value) return; f = { read: false, receive: false, delete: false }; state.flags.set(id, f); }
    f[flag] = !!value;
    if (!f.read && !f.receive && !f.delete) state.flags.delete(id);
    updateRowVisual(id);
  }

  function toggleFlag(id, flag) {
    const f = flagsOf(id);
    setFlag(id, flag, !(f && f[flag]));
    renderHeaderChecks();
    renderFoot();
  }

  function toggleAllFlag(flag, on) {
    state.globalFlags[flag] = !!on;
    state.items.forEach(it => setFlag(it.id, flag, on));
    renderHeaderChecks();
    renderFoot();
    saveGlobalFlags();
  }

  function clearMarks() {
    if (!state.flags.size) return;
    state.flags.clear();
    renderTable();
    renderFoot();
  }

  const markedCount = () => state.items.reduce((n, it) => n + (state.flags.has(it.id) ? 1 : 0), 0);

  /** Splits the marked rows into the server operations they imply. */
  function buildPlan() {
    const plan = { read: [], accept: [], accept_delete: [], delete: [] };
    state.items.forEach(it => {
      const f = flagsOf(it.id);
      if (!f) return;
      if (f.read) plan.read.push(it.id);
      if (f.receive && f.delete) plan.accept_delete.push(it.id);
      else if (f.receive) plan.accept.push(it.id);
      else if (f.delete) plan.delete.push(it.id);
    });
    return plan;
  }

  /* ── apply ───────────────────────────────────────────────────── */
  function applyMarked() {
    const marked = markedCount();
    if (!marked) { toast('Mark a message first', { ic: 'ban', type: 'err' }); return; }
    runPlan(buildPlan());
  }

  async function runPlan(plan) {
    plan = plan || buildPlan();

    // 1. Mark the read-only rows seen (synchronous, no job).
    let readCount = 0;
    if (plan.read.length) {
      const r = await AgentMail.post({ metod: 'dispatcher_read', account_id: state.acc.id, ids: plan.read });
      if (r && r.data && r.data.success) readCount = INT(r.data.count);
      else toast((r && r.data && r.data.error) || 'Could not mark as read', { ic: 'ban', type: 'err' });
    }

    // 2. Queue the download / delete jobs (one job per action combination).
    state.jobs.clear();
    let submitted = 0;
    for (const [action, ids] of [['accept', plan.accept], ['accept_delete', plan.accept_delete], ['delete', plan.delete]]) {
      if (!ids.length) continue;
      const r = await AgentMail.post({ metod: 'dispatcher_apply', account_id: state.acc.id, action, ids });
      if (!r || !r.data || !r.data.success) {
        toast((r && r.data && r.data.error) || 'Request failed', { ic: 'ban', type: 'err' });
        continue;
      }
      const total = INT(r.data.total);
      if (total) { state.jobs.set(INT(r.data.job_id), { done: 0, total, failed: 0, finished: false, error: null }); submitted += total; }
    }

    clearMarks();
    if (!submitted) {
      if (readCount) toast(readCount + ' marked as read', { ic: 'check', type: 'ok' });
      renderProgress();
      reload();
      return;
    }
    renderProgress();
  }

  /* ── render ──────────────────────────────────────────────────── */
  function renderBody() { renderTable(); renderProgress(); renderFoot(); }

  function sortArrow(key) {
    if (state.sort.key !== key) return '';
    return '<span class="disp-arr">' + (state.sort.dir === 'asc' ? '↓' : '↑') + '</span>';
  }

  function renderTable() {
    const wrap = $('.disp-tablewrap');
    const st = wrap.scrollTop;
    if (!state.loadedAccounts) { wrap.innerHTML = '<div class="disp-loading">Loading…</div>'; return; }
    if (!state.acc) { wrap.innerHTML = '<div class="disp-empty">No new mail</div>'; return; }
    if (state.loading && !state.items.length) { wrap.innerHTML = '<div class="disp-loading">Loading…</div>'; return; }
    if (!state.items.length) { wrap.innerHTML = '<div class="disp-empty">No pending messages</div>'; return; }

    const rows = state.items.map((it, idx) => {
      const f = flagsOf(it.id) || {};
      const marked = f.read || f.receive || f.delete;
      const att = INT(it.att_count);
      return '<tr data-id="' + it.id + '" class="' + (marked ? 'marked' : '') + (state.focusId === it.id ? ' focus' : '') + '">'
        + '<td class="disp-cidx">' + (idx + 1) + '</td>'
        + FLAGS.map(flag => '<td class="disp-cflag"><input type="checkbox" tabindex="-1" data-fid="' + it.id
            + '" data-flag="' + flag + '"' + (f[flag] ? ' checked' : '') + '></td>').join('')
        + '<td class="disp-catt">' + (att ? '<span class="disp-attn">' + icon('clip', 11) + att + '</span>' : '') + '</td>'
        + '<td class="disp-csize">' + fmtBytes(it.size) + '</td>'
        + '<td class="disp-from"><div class="disp-fn">' + esc(it.from_name || it.from_email || '') + '</div>'
        +   '<div class="disp-fe">' + esc(it.from_email || '') + '</div></td>'
        + '<td class="disp-subj">' + esc(it.subject || '(no subject)') + '</td>'
        + '<td class="disp-cdate">' + esc(fmtDate(it.received_at)) + '</td>'
        + '</tr>';
    }).join('');

    const headFlags = FLAGS.map(flag =>
      '<th class="disp-cflag"><label class="disp-hflag"><input type="checkbox" tabindex="-1" data-hflag="' + flag + '">'
      + '<span>' + flag.charAt(0).toUpperCase() + flag.slice(1) + '</span></label></th>').join('');

    const more = (state.hasMore && state.loading) ? '<tr class="disp-more"><td colspan="9">Loading more…</td></tr>' : '';
    wrap.innerHTML = '<table class="disp-table"><thead><tr>'
      + '<th class="disp-cidx">№</th>' + headFlags
      + '<th class="disp-catt"></th>'
      + '<th class="disp-csize" data-sort="size">Size' + sortArrow('size') + '</th>'
      + '<th data-sort="from">From' + sortArrow('from') + '</th>'
      + '<th data-sort="subject">Subject' + sortArrow('subject') + '</th>'
      + '<th class="disp-cdate" data-sort="received_at">Date' + sortArrow('received_at') + '</th>'
      + '</tr></thead><tbody>' + rows + more + '</tbody></table>';

    if (st) requestAnimationFrame(() => { wrap.scrollTop = st; });
    renderHeaderChecks();
  }

  /** Header checkbox reflects the global flag state (§9 T1). */
  function renderHeaderChecks() {
    FLAGS.forEach(flag => {
      const cb = $('input[data-hflag="' + flag + '"]');
      if (!cb) return;
      cb.checked = !!state.globalFlags[flag];
      cb.indeterminate = false; // In global mode, header checkbox is a simple toggle.
    });
  }

  function updateRowVisual(id) {
    const tr = $('tr[data-id="' + id + '"]');
    if (!tr) return;
    const f = flagsOf(id);
    tr.classList.toggle('marked', !!(f && (f.read || f.receive || f.delete)));
    FLAGS.forEach(flag => {
      const cb = tr.querySelector('input[data-flag="' + flag + '"]');
      if (cb) cb.checked = !!(f && f[flag]);
    });
  }

  function renderProgress() {
    const box = $('.disp-progress');
    if (!state.jobs.size) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    let done = 0, total = 0, failed = 0, err = null;
    state.jobs.forEach(j => { done += j.done; total += j.total; failed += j.failed; if (j.error) err = j.error; });
    box.classList.remove('hidden');
    const pct = total ? Math.round((done / total) * 100) : 0;
    box.innerHTML = '<div class="disp-prog-tx">'
      + (err ? esc(err) : 'Processing ' + done + ' / ' + total + (failed ? ' · failed: ' + failed : ''))
      + '</div><div class="disp-prog-bar"><i style="width:' + pct + '%"></i></div>';
  }

  function renderFoot() {
    const marked = markedCount();
    const btn = $('#btn-apply');
    if (btn) btn.disabled = !state.acc || marked === 0;
    const info = $('#disp-selinfo');
    if (info) info.textContent = !state.acc ? '' :
      (marked ? marked + ' marked · ' + state.total + ' pending' : state.total + ' pending');
  }

  /* ── focus & keyboard navigation ─────────────────────────────── */
  function setFocus(id, scroll) {
    if (state.focusId === id) { if (scroll !== false) scrollToRow(id); return; }
    const prev = $('tr[data-id="' + state.focusId + '"]');
    if (prev) prev.classList.remove('focus');
    state.focusId = id;
    const tr = $('tr[data-id="' + id + '"]');
    if (tr) { tr.classList.add('focus'); if (scroll !== false) tr.scrollIntoView({ block: 'nearest' }); }
  }
  function scrollToRow(id) {
    const tr = $('tr[data-id="' + id + '"]');
    if (tr) tr.scrollIntoView({ block: 'nearest' });
  }
  function moveFocus(delta) {
    const ids = state.items.map(it => it.id);
    if (!ids.length) return;
    let i = ids.indexOf(state.focusId);
    if (i < 0) i = delta > 0 ? -1 : ids.length;
    let n = i + delta;
    if (n >= ids.length && state.hasMore) loadMore();
    n = Math.max(0, Math.min(ids.length - 1, n));
    setFocus(ids[n]);
  }
  function focusEdge(which) {
    const ids = state.items.map(it => it.id);
    if (!ids.length) return;
    setFocus(which === 0 ? ids[0] : ids[ids.length - 1]);
  }
  function pageStep() {
    const tr = $('.disp-table tbody tr');
    const h = tr && tr.offsetHeight ? tr.offsetHeight : 24;
    const wrap = $('.disp-tablewrap');
    return Math.max(1, Math.floor((wrap ? wrap.clientHeight : 480) / h));
  }
  function toggleFocusFlag(flag) {
    if (!state.focusId && state.items.length) setFocus(state.items[0].id);
    if (!state.focusId) return;
    toggleFlag(state.focusId, flag);
  }

  function onKeyDown(e) {
    switch (e.key) {
      case 'ArrowDown':  e.preventDefault(); moveFocus(1); return;
      case 'ArrowUp':    e.preventDefault(); moveFocus(-1); return;
      case 'Home':       e.preventDefault(); focusEdge(0); return;
      case 'End':        e.preventDefault(); focusEdge(-1); return;
      case 'PageDown':   e.preventDefault(); moveFocus(pageStep()); return;
      case 'PageUp':     e.preventDefault(); moveFocus(-pageStep()); return;
    }
    // Enter always applies (The Bat! behaviour), regardless of the configured key.
    if (e.key === 'Enter' && !e.ctrlKey && !e.altKey && !e.metaKey) { e.preventDefault(); applyMarked(); return; }

    const combo = comboOf(e);
    if (!combo) return;
    const k = state.hotkeys;
    if (k.apply && combo === k.apply)   { e.preventDefault(); applyMarked(); return; }
    if (k.read && combo === k.read)     { e.preventDefault(); toggleFocusFlag('read'); return; }
    if (k.receive && combo === k.receive) { e.preventDefault(); toggleFocusFlag('receive'); return; }
    if (k.delete && combo === k.delete) { e.preventDefault(); toggleFocusFlag('delete'); return; }

    // Global toggles (§9 T1)
    if (k.read_all && combo === k.read_all) {
      e.preventDefault();
      toggleAllFlag('read', !state.globalFlags.read);
      renderTable();
      return;
    }
    if (k.receive_all && combo === k.receive_all) {
      e.preventDefault();
      toggleAllFlag('receive', !state.globalFlags.receive);
      renderTable();
      return;
    }
    if (k.delete_all && combo === k.delete_all) {
      e.preventDefault();
      toggleAllFlag('delete', !state.globalFlags.delete);
      renderTable();
      return;
    }
  }

  /* ── events ──────────────────────────────────────────────────── */
  function onRootClick(e) {
    const tab = e.target.closest('.disp-tab');
    if (tab) { selectAccount(tab.dataset.acc); return; }

    const th = e.target.closest('th[data-sort]');
    if (th) { toggleSort(th.dataset.sort); return; }

    if (e.target.closest('#btn-refresh')) { loadAccounts(); reload(); return; }
    if (e.target.closest('[data-dact="apply"]')) { applyMarked(); return; }
    if (e.target.closest('[data-dact="clear"]')) { clearMarks(); return; }

    const tr = e.target.closest('tr[data-id]');
    if (tr) { setFocus(INT(tr.dataset.id)); return; }
  }

  function onRootChange(e) {
    const t = e.target;
    if (t.matches('input[data-hflag]')) { toggleAllFlag(t.dataset.hflag, t.checked); return; }
    if (t.matches('input[data-fid]')) {
      setFlag(INT(t.dataset.fid), t.dataset.flag, t.checked);
      renderHeaderChecks();
      renderFoot();
    }
  }

  function onListScroll(e) {
    const el = e.target;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - SCROLL_TRIGGER) loadMore();
  }

  /* ── SSE (dispatcher events from the local mail worker) ──────── */
  function startEvents() {
    stopEvents();
    const es = AgentMail.eventSource();
    if (!es) return;
    _es = es;
    es.onerror = () => {
      try { es.close(); } catch (e) {}
      if (_es === es) { _es = null; scheduleReconnect(); }
    };
    ['dispatcher_pending', 'dispatcher_progress', 'mail_changed', 'resync'].forEach(name =>
      es.addEventListener(name, ev => {
        let data = null;
        try { data = ev && ev.data ? JSON.parse(ev.data) : null; } catch (e) {}
        handleEvent(name, data);
      }));
  }
  function stopEvents() {
    if (_esRetry) { clearTimeout(_esRetry); _esRetry = null; }
    if (_es) { try { _es.close(); } catch (e) {} _es = null; }
  }
  function scheduleReconnect() {
    if (_esRetry) return;
    _esRetry = setTimeout(() => { _esRetry = null; startEvents(); }, 2000);
  }

  function handleEvent(name, data) {
    if (name === 'dispatcher_progress') { onProgress(data); return; }
    if (name === 'mail_changed') { loadAccounts(); reload(); return; }
    if (name === 'resync') { loadAccounts(); reload(); return; }
    // dispatcher_pending {account_id, count}
    if (!data || data.account_id == null) return;
    state.counts[data.account_id] = INT(data.count);
    renderTabs();
    if (state.acc && String(state.acc.id) === String(data.account_id)) reload();
  }

  function onProgress(data) {
    if (!data) return;
    const id = INT(data.job_id);
    if (!state.jobs.has(id)) return;
    state.jobs.set(id, {
      done: INT(data.done), total: INT(data.total), failed: INT(data.failed),
      finished: !!data.finished, error: data.error || null,
    });
    renderProgress();
    let allDone = true, failed = 0, err = null;
    state.jobs.forEach(j => { if (!j.finished) allDone = false; failed += j.failed; if (j.error) err = j.error; });
    if (!allDone) return;
    state.jobs.clear();
    renderProgress();
    if (err) toast(err, { ic: 'ban', type: 'err' });
    else toast('Dispatcher job finished' + (failed ? ' (' + failed + ' failed)' : ''), { ic: 'check', type: 'ok' });
    reload();
  }

  /* ── boot ────────────────────────────────────────────────────── */
  function renderStatic() {
    $('#disp-logo').innerHTML = icon('inbox', 14);
    $('#ic-refresh').innerHTML = icon('refresh', 12);
    $('#ic-apply').innerHTML = icon('check', 12);
    $('#ic-clear').innerHTML = icon('ban', 12);
  }

  function bindEvents() {
    document.addEventListener('click', onRootClick);
    document.addEventListener('change', onRootChange);
    document.addEventListener('keydown', onKeyDown);
    const wrap = $('.disp-tablewrap');
    if (wrap) wrap.addEventListener('scroll', onListScroll);
  }

  function boot() {
    renderStatic();
    state = {
      accounts: [], acc: null, counts: {}, wantAccount: new URLSearchParams(location.search).get('account') || '',
      loadedAccounts: false,
      page: 1, total: 0, items: [], hasMore: true, loading: false,
      sort: { key: 'received_at', dir: 'desc' },
      flags: new Map(), focusId: null, jobs: new Map(),
      hotkeys: Object.assign({}, DEFAULT_KEYS),
      globalFlags: { read: false, receive: false, delete: false },
    };
    renderTabs();
    renderBody();
    bindEvents();
    (async () => {
      await AgentMail.loadAgent();
      await loadHotkeys();
      await loadAccounts();
      startEvents();
      // Safety net: re-establish the event stream if it was lost while idle.
      setInterval(() => { if (!_es) startEvents(); }, 15000);
    })();
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();

})();
