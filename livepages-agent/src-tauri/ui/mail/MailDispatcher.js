'use strict';
/* ═══════════════════════════════════════════════════════════════
   MAIL DISPATCHER — modal window of the desktop agent dispatcher.

   Shown per account with the dispatcher enabled. Lists INBOX letters
   that are still `pending` (not downloaded yet) and lets the user
   Accept / Accept and delete / Delete them in bulk.

   Contract: workers/mail_worker/PROTOCOL.md §3.4, §5.
     dispatcher_list  {account_id, page, per_page, filter, group_by?}
                      -> {items:[{id, from_email, from_name, subject,
                                  received_at, size, has_attachments}], total}
                      -> {groups:[{from_email, from_name, count}], total}
     dispatcher_apply {account_id, action, ids|filter} -> {job_id, total}
     events: dispatcher_pending {account_id, count}
             dispatcher_progress {job_id, done, total, failed, finished, error?}

   Transport: AgentMail (window.AgentMail). Helpers ($, icon, esc, toast,
   makeOverlay, closeOverlay, accById, fmtFull, fmtSize) come from
   NexusMail.js — referenced at call time, not at load time.
   ═══════════════════════════════════════════════════════════════ */

window.MailDispatcher = (function () {

  const PER_PAGE = 100;
  const ACTIONS = { accept: 'Accept', accept_delete: 'Accept and delete', delete: 'Delete' };

  /* Диспетчер работает только для одного открытого окна за раз. */
  let ov      = null;   // overlay root element
  let acc     = null;   // account object from DB.accounts
  let state   = null;   // per-window state

  /* ── helpers ─────────────────────────────────────────────────── */
  const INT = v => parseInt(v, 10) || 0;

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

  /* «After»/«Before» передаём рабочим как UTC-границы суток (before — включительно). */
  function nextDay(d) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
    if (!m) return d;
    return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3] + 1)).toISOString().slice(0, 10);
  }

  function filterObj() {
    const f = {};
    const s = state.filter;
    if (s.from.trim())    f.from    = s.from.trim();
    if (s.subject.trim()) f.subject = s.subject.trim();
    if (s.after)          f.after   = s.after  + 'T00:00:00Z';
    if (s.before)         f.before  = nextDay(s.before) + 'T00:00:00Z';
    if (s.hasAttachments) f.has_attachments = true;
    return f;
  }

  const filterActive = () => Object.keys(filterObj()).length > 0;

  /* ── data ────────────────────────────────────────────────────── */
  async function load() {
    if (!state) return;
    state.loading = true;
    renderBody();
    const params = {
      metod: 'dispatcher_list', account_id: acc.id,
      page: state.page, per_page: PER_PAGE,
    };
    const flt = filterObj();
    if (Object.keys(flt).length) params.filter = flt;
    if (state.mode === 'group') params.group_by = 'sender';

    const r = await AgentMail.post(params);
    state.loading = false;
    if (!ov) return;
    if (!r || !r.data || !r.data.success) {
      toast((r && r.data && r.data.error) || 'Could not load the dispatcher queue', { ic: 'ban', type: 'err' });
      state.items = []; state.groups = []; state.total = 0;
      renderBody();
      return;
    }
    state.total = INT(r.data.total);
    if (state.mode === 'group') {
      state.groups = r.data.groups || [];
    } else {
      state.items = r.data.items || [];
      applySort();
    }
    renderBody();
  }

  function sortValue(it, key) {
    if (key === 'from') return String((it.from_name || '') + ' ' + (it.from_email || '')).toLowerCase();
    if (key === 'subject') return String(it.subject || '').toLowerCase();
    if (key === 'size') return INT(it.size);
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
    renderBody();
  }

  /* ── apply actions ───────────────────────────────────────────── */
  function selectedCount() {
    return state.selectAllFilter ? state.total : state.selected.size;
  }

  async function apply(action) {
    const useFilter = state.selectAllFilter;
    const ids = Array.from(state.selected);
    if (!useFilter && !ids.length) { toast('Select messages first', { ic: 'inbox', type: 'err' }); return; }

    const params = { metod: 'dispatcher_apply', account_id: acc.id, action };
    if (useFilter) params.filter = filterObj();
    else params.ids = ids;

    const r = await AgentMail.post(params);
    if (!ov) return;
    if (!r || !r.data || !r.data.success) {
      toast((r && r.data && r.data.error) || 'Request failed', { ic: 'ban', type: 'err' });
      return;
    }
    const total = INT(r.data.total);
    state.selected.clear();
    state.selectAllFilter = false;
    state.job = { job_id: r.data.job_id, done: 0, total, failed: 0, finished: false };
    toast(total + ' ' + plural(total, 'message', 'messages', 'messages') + ' queued', { ic: 'check', type: 'ok' });
    renderBody();
  }

  function runAction(action) {
    if (action === 'accept') { apply('accept'); return; }
    const n = selectedCount();
    if (!n) { toast('Select messages first', { ic: 'inbox', type: 'err' }); return; }
    const word = action === 'accept_delete' ? 'download and delete' : 'delete';
    confirmDialog('This will ' + word + ' ' + n + ' ' + plural(n, 'message', 'messages', 'messages') + '. Continue?',
      () => apply(action));
  }

  /* ── preview ─────────────────────────────────────────────────── */
  async function openPreview(id) {
    state.previewId = id;
    state.preview = { loading: true };
    renderPreview();
    const r = await AgentMail.post({ metod: 'get_message', account_id: acc.id, id });
    if (!ov || state.previewId !== id) return;
    if (!r || !r.data || !r.data.success) {
      state.preview = { error: (r && r.data && r.data.error) || 'Could not load the message' };
      renderPreview();
      return;
    }
    const full = r.data.message || {};
    state.preview = {
      from:      full.from_name || full.from_email || '',
      fromEmail: full.from_email || '',
      subject:   full.subject || '',
      date:      full.received_at || '',
      body:      full.body_html || full.body_text || '',
      html:      !!full.body_html && !full._body_error,
      bodyError: !!full._body_error,
      att: (full.attachments || []).map(a => ({
        id:  INT(a.id),
        n:   a.original_name || a.filename || '',
        s:   Math.round(INT(a.size) / 1024),
        cid: a.content_id || '',
        inline: !!a.is_inline,
      })),
      _showImages: !!(acc && acc.show_inline_images),
    };
    renderPreview();
  }

  /* ── confirmation (inside the dialog) ────────────────────────── */
  function confirmDialog(message, onOk) {
    const box = $('.disp-confirm', ov);
    box.innerHTML = '<span class="disp-confirm-tx">' + esc(message) + '</span>'
      + '<span class="sp"></span>'
      + '<button class="btn btn-ghost" data-cact="cancel">Cancel</button>'
      + '<button class="btn btn-danger" data-cact="ok">Confirm</button>';
    box.classList.remove('hidden');
    box._onOk = onOk;
  }
  function closeConfirm() {
    const box = ov && $('.disp-confirm', ov);
    if (box) { box.classList.add('hidden'); box._onOk = null; }
  }

  /* ── render ──────────────────────────────────────────────────── */
  function renderBody() {
    if (!ov) return;
    renderSelbar();
    renderTable();
    renderPager();
    renderProgress();
    renderFoot();
  }

  function renderSelbar() {
    const box = $('.disp-selbar', ov);
    if (state.mode === 'group') {
      box.innerHTML = '<span class="disp-hint">Grouped by sender · ' + state.total + ' pending</span>';
      return;
    }
    const n = state.selected.size;
    let h = '<label class="disp-all"><input type="checkbox" data-dact="all-page"'
      + (state.items.length && state.items.every(it => state.selected.has(it.id)) ? ' checked' : '')
      + '><span>Select page</span></label>'
      + '<span class="disp-count">' + (state.selectAllFilter ? state.total : n) + ' selected</span>';

    if (state.selectAllFilter) {
      h += '<span class="disp-allf">All ' + state.total + ' matching the filter are selected</span>'
         + '<button class="disp-link" data-dact="clear-all">Clear</button>';
    } else if (filterActive() && state.total > state.items.length) {
      h += '<button class="disp-link" data-dact="select-all-filter">Select all ' + state.total + ' matching filter</button>';
    }
    box.innerHTML = h;
  }

  function sortArrow(key) {
    if (state.sort.key !== key) return '';
    return '<span class="disp-arr">' + (state.sort.dir === 'asc' ? '↑' : '↓') + '</span>';
  }

  function renderTable() {
    const wrap = $('.disp-tablewrap', ov);
    if (state.loading && !state.items.length && !state.groups.length) {
      wrap.innerHTML = '<div class="disp-loading">Loading…</div>';
      return;
    }
    if (state.mode === 'group') { wrap.innerHTML = renderGroups(); return; }
    if (!state.items.length) {
      wrap.innerHTML = '<div class="disp-empty">No pending messages</div>';
      return;
    }
    const rows = state.items.map(it => {
      const on = state.selected.has(it.id);
      return '<tr data-id="' + it.id + '" class="' + (on ? 'on' : '') + '">'
        + '<td class="disp-cb"><input type="checkbox" data-did="' + it.id + '"' + (on ? ' checked' : '') + '></td>'
        + '<td class="disp-from"><div class="disp-fn">' + esc(it.from_name || it.from_email || '') + '</div>'
        +   '<div class="disp-fe">' + esc(it.from_email || '') + '</div></td>'
        + '<td class="disp-subj">' + esc(it.subject || '(no subject)') + '</td>'
        + '<td class="disp-cdate">' + esc(fmtDate(it.received_at)) + '</td>'
        + '<td class="disp-csize">' + fmtBytes(it.size) + '</td>'
        + '<td class="disp-catt">' + (INT(it.has_attachments) ? icon('clip', 12) : '') + '</td>'
        + '</tr>';
    }).join('');

    wrap.innerHTML = '<table class="disp-table"><thead><tr>'
      + '<th class="disp-cb"><input type="checkbox" data-dact="all-page"'
      +   (state.items.every(it => state.selected.has(it.id)) ? ' checked' : '') + '></th>'
      + '<th data-sort="from">From' + sortArrow('from') + '</th>'
      + '<th data-sort="subject">Subject' + sortArrow('subject') + '</th>'
      + '<th class="disp-cdate" data-sort="received_at">Date' + sortArrow('received_at') + '</th>'
      + '<th class="disp-csize" data-sort="size">Size' + sortArrow('size') + '</th>'
      + '<th class="disp-catt"></th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderGroups() {
    if (!state.groups.length) return '<div class="disp-empty">No pending messages</div>';
    const rows = state.groups.map(g => {
      const from = esc(g.from_email || '');
      return '<tr data-from="' + from + '">'
        + '<td class="disp-from"><div class="disp-fn">' + esc(g.from_name || g.from_email || '') + '</div>'
        +   '<div class="disp-fe">' + from + '</div></td>'
        + '<td class="disp-csize">' + INT(g.count) + '</td>'
        + '<td class="disp-catt disp-gacts">'
        +   '<button class="btn btn-ghost" data-gact="accept" data-from="' + from + '">Accept</button>'
        +   '<button class="btn btn-ghost" data-gact="accept_delete" data-from="' + from + '" data-count="' + INT(g.count) + '">Accept and delete</button>'
        +   '<button class="btn btn-danger" data-gact="delete" data-from="' + from + '" data-count="' + INT(g.count) + '">Delete</button>'
        + '</td></tr>';
    }).join('');
    return '<table class="disp-table disp-gtable"><thead><tr>'
      + '<th>Sender</th><th class="disp-csize">Count</th><th class="disp-catt">Actions</th>'
      + '</tr></thead><tbody>' + rows + '</tbody></table>';
  }

  function renderPager() {
    const box = $('.disp-pager', ov);
    const pages = Math.max(1, Math.ceil(state.total / PER_PAGE));
    box.innerHTML = '<button class="btn btn-ghost" data-dact="prev"' + (state.page <= 1 ? ' disabled' : '') + '>Prev</button>'
      + '<span class="disp-pageinfo">Page ' + state.page + ' / ' + pages + ' · '
      + state.total + ' ' + plural(state.total, 'message', 'messages', 'messages') + '</span>'
      + '<button class="btn btn-ghost" data-dact="next"' + (state.page >= pages ? ' disabled' : '') + '>Next</button>';
  }

  function renderProgress() {
    const box = $('.disp-progress', ov);
    const j = state.job;
    if (!j || (j.finished && !j.error)) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    const pct = j.total ? Math.round((j.done / j.total) * 100) : 0;
    box.innerHTML = '<div class="disp-prog-tx">' + (j.error ? esc(j.error)
        : 'Processing ' + j.done + ' / ' + j.total + (j.failed ? ' · failed: ' + j.failed : ''))
      + '</div><div class="disp-prog-bar"><i style="width:' + pct + '%"></i></div>';
  }

  function renderFoot() {
    const n = selectedCount();
    const disabled = state.mode === 'group' || !n;
    ['accept', 'accept-delete', 'delete'].forEach(a => {
      const b = $('[data-dact="' + a + '"]', ov);
      if (b) b.disabled = disabled;
    });
    const info = $('#disp-selinfo', ov);
    if (info) info.textContent = n ? n + ' selected' : '';
  }

  function renderPreview() {
    const box = $('.disp-preview', ov);
    const p = state.preview;
    if (!p) { box.innerHTML = '<div class="disp-prev-empty">Click a row to preview</div>'; return; }
    if (p.loading) { box.innerHTML = '<div class="disp-prev-empty">Loading…</div>'; return; }
    if (p.error) { box.innerHTML = '<div class="disp-prev-empty">' + esc(p.error) + '</div>'; return; }

    const files = (p.att || []).filter(a => !a.inline);
    let body;
    if (p.bodyError) {
      body = '<div class="disp-prev-note">' + icon('ban', 16)
        + '<p>Message body is not available until it is accepted.</p>'
        + '<p class="disp-prev-sub">With POP3 the letter is downloaded only after Accept.</p></div>';
    } else if (p.html) {
      body = '<iframe id="rd-frame" class="rd-frame" title="Message body" referrerpolicy="no-referrer" '
        + 'sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"></iframe>';
    } else {
      body = '<div class="rd-body">' + esc(p.body || '').replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>') + '</div>';
    }
    const atts = files.length ? '<div class="disp-prev-atts">' + files.map(a =>
        '<span class="att"><span class="att-ic">' + icon('file', 13) + '</span>'
        + '<span><span class="att-n">' + esc(a.n) + '</span><br><span class="att-s">' + fmtSize(a.s) + '</span></span></span>'
      ).join('') + '</div>' : '';

    box.innerHTML = '<div class="disp-prev-head">'
      + '<div class="disp-prev-subj">' + esc(p.subject || '(no subject)') + '</div>'
      + '<div class="disp-prev-meta">' + esc(p.from || p.fromEmail || '')
      + '<span class="disp-prev-date">' + esc(fmtDate(p.date)) + '</span></div>'
      + '<div class="disp-prev-actions">'
      +   '<button class="btn" data-pact="accept" data-id="' + state.previewId + '">' + icon('check', 12) + 'Accept</button>'
      +   '<button class="btn btn-danger" data-pact="delete" data-id="' + state.previewId + '">' + icon('trash', 12) + 'Delete</button>'
      + '</div></div>'
      + '<div class="disp-prev-scroll">' + body + atts + '</div>';

    if (p.html && !p.bodyError) mountMailFrame(p, box);
  }

  function renderAll() { renderBody(); renderPreview(); }

  /* ── events ──────────────────────────────────────────────────── */
  function onOverlayClick(e) {
    /* confirmation bar */
    const c = e.target.closest('[data-cact]');
    if (c) {
      const onOk = $('.disp-confirm', ov)._onOk;
      closeConfirm();
      if (c.dataset.cact === 'ok' && typeof onOk === 'function') onOk();
      return;
    }
    /* sortable header */
    const th = e.target.closest('th[data-sort]');
    if (th) { toggleSort(th.dataset.sort); return; }

    /* group row action */
    const gb = e.target.closest('[data-gact]');
    if (gb) {
      const action = gb.dataset.gact;
      const flt = { from: gb.dataset.from };
      if (action === 'accept') {
        applyGroup(action, flt);
      } else {
        const n = INT(gb.dataset.count);
        confirmDialog('This will ' + (action === 'accept_delete' ? 'download and delete ' : 'delete ')
          + n + ' ' + plural(n, 'message', 'messages', 'messages') + '. Continue?', () => applyGroup(action, flt));
      }
      return;
    }

    /* preview action buttons */
    const pb = e.target.closest('[data-pact]');
    if (pb) {
      const id = INT(pb.dataset.id);
      state.selected = new Set([id]); state.selectAllFilter = false;
      runAction(pb.dataset.pact === 'delete' ? 'delete' : 'accept');
      return;
    }

    /* checkbox in a row */
    const cb = e.target.closest('input[data-did]');
    if (cb) { toggleRow(INT(cb.dataset.did), cb.checked); return; }

    /* row click -> preview */
    const tr = e.target.closest('tr[data-id]');
    if (tr) { openPreview(INT(tr.dataset.id)); return; }

    /* group row click -> drill in */
    const gtr = e.target.closest('tr[data-from]');
    if (gtr && !e.target.closest('[data-gact]')) {
      state.filter.from = gtr.dataset.from;
      state.mode = 'list'; state.page = 1;
      syncFilterInputs();
      load();
      return;
    }

    const b = e.target.closest('[data-dact]');
    if (!b) return;
    const act = b.dataset.dact;
    switch (act) {
      case 'close':      close(); break;
      case 'refresh':    load(); break;
      case 'group':
        state.mode = state.mode === 'group' ? 'list' : 'group';
        state.page = 1;
        state.selected.clear(); state.selectAllFilter = false;
        load();
        break;
      case 'prev':       if (state.page > 1) { state.page--; load(); } break;
      case 'next':       state.page++; load(); break;
      case 'accept':     runAction('accept'); break;
      case 'accept-delete': runAction('accept_delete'); break;
      case 'delete':     runAction('delete'); break;
      case 'all-page':   setPageSelection(b.checked); break;
      case 'select-all-filter':
        state.selectAllFilter = true; state.selected.clear(); renderBody(); break;
      case 'clear-all':
        state.selectAllFilter = false; renderBody(); break;
    }
  }

  async function applyGroup(action, flt) {
    const r = await AgentMail.post({ metod: 'dispatcher_apply', account_id: acc.id, action, filter: flt });
    if (!ov) return;
    if (!r || !r.data || !r.data.success) {
      toast((r && r.data && r.data.error) || 'Request failed', { ic: 'ban', type: 'err' });
      return;
    }
    const total = INT(r.data.total);
    state.job = { job_id: r.data.job_id, done: 0, total, failed: 0, finished: false };
    toast(total + ' ' + plural(total, 'message', 'messages', 'messages') + ' queued', { ic: 'check', type: 'ok' });
    renderBody();
  }

  function toggleRow(id, on) {
    if (on) state.selected.add(id); else state.selected.delete(id);
    if (state.selectAllFilter && on) { state.selectAllFilter = false; state.selected = new Set([id]); }
    const tr = $('tr[data-id="' + id + '"]', ov);
    if (tr) tr.classList.toggle('on', state.selected.has(id));
    renderSelbar();
    renderFoot();
  }

  function setPageSelection(on) {
    state.selectAllFilter = false;
    if (on) state.items.forEach(it => state.selected.add(it.id));
    else state.selected.clear();
    renderBody();
  }

  function onOverlayChange(e) {
    if (e.target.id === 'disp-from')    { state.filter.from = e.target.value; onFilterChange(); return; }
    if (e.target.id === 'disp-subj')    { state.filter.subject = e.target.value; onFilterChange(); return; }
    if (e.target.id === 'disp-after')   { state.filter.after = e.target.value; onFilterChange(); return; }
    if (e.target.id === 'disp-before')  { state.filter.before = e.target.value; onFilterChange(); return; }
    if (e.target.id === 'disp-hasatt')  { state.filter.hasAttachments = e.target.checked; onFilterChange(); return; }
  }

  let filterTimer = null;
  function onFilterChange() {
    state.page = 1;
    state.selected.clear();
    state.selectAllFilter = false;
    if (filterTimer) clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { filterTimer = null; load(); }, 300);
  }

  function syncFilterInputs() {
    $('#disp-from', ov).value   = state.filter.from;
    $('#disp-subj', ov).value   = state.filter.subject;
    $('#disp-after', ov).value  = state.filter.after;
    $('#disp-before', ov).value = state.filter.before;
    $('#disp-hasatt', ov).checked = state.filter.hasAttachments;
  }

  /* ── open / close ────────────────────────────────────────────── */
  function close() {
    closeOverlay();      // убирает оверлей из DOM (Esc/клик по фону делает это напрямую)
    ov = null; state = null; acc = null;
  }

  function open(accId) {
    acc = accById(accId);
    if (!acc) { toast('Account not found', { ic: 'ban', type: 'err' }); return; }

    state = {
      mode: 'list', page: 1, total: 0,
      items: [], groups: [],
      filter: { from: '', subject: '', after: '', before: '', hasAttachments: false },
      sort: { key: 'received_at', dir: 'desc' },
      selected: new Set(), selectAllFilter: false,
      job: null, preview: null, previewId: null, loading: false,
    };

    ov = makeOverlay(
      '<div class="ovl"><div class="dlg1 dlg-dispatch">'
      + '<div class="dlg-head"><span class="dlg-title">' + icon('inbox', 13) + 'Dispatcher'
      +   '<span class="chip">' + esc(acc.email) + '</span></span>'
      +   '<button class="lbtn dlg-x" data-dact="close" title="Close (Esc)">' + icon('x', 13) + '</button></div>'
      + '<div class="dlg-body disp-body">'
      +   '<div class="disp-bar">'
      +     '<label class="disp-f"><span>From</span><input class="finp" id="disp-from" placeholder="name or address" spellcheck="false"></label>'
      +     '<label class="disp-f"><span>Subject</span><input class="finp" id="disp-subj" placeholder="text" spellcheck="false"></label>'
      +     '<label class="disp-f disp-date"><span>After</span><input class="finp" type="date" id="disp-after"></label>'
      +     '<label class="disp-f disp-date"><span>Before</span><input class="finp" type="date" id="disp-before"></label>'
      +     '<label class="disp-chk"><input type="checkbox" id="disp-hasatt">Has attachments</label>'
      +     '<span class="sp"></span>'
      +     '<button class="btn btn-ghost" data-dact="group">' + icon('tag', 12) + 'Group by sender</button>'
      +     '<button class="btn btn-ghost" data-dact="refresh">' + icon('refresh', 12) + 'Refresh</button>'
      +   '</div>'
      +   '<div class="disp-main">'
      +     '<div class="disp-list">'
      +       '<div class="disp-selbar"></div>'
      +       '<div class="disp-tablewrap"></div>'
      +       '<div class="disp-pager"></div>'
      +     '</div>'
      +     '<div class="disp-preview"></div>'
      +   '</div>'
      +   '<div class="disp-progress hidden"></div>'
      + '</div>'
      + '<div class="dlg-foot">'
      +   '<button class="btn" data-dact="accept">' + icon('check', 12) + 'Accept</button>'
      +   '<button class="btn" data-dact="accept-delete">' + icon('dl', 12) + 'Accept and delete</button>'
      +   '<button class="btn btn-danger" data-dact="delete">' + icon('trash', 12) + 'Delete</button>'
      +   '<span class="sp"></span>'
      +   '<span class="disp-selinfo" id="disp-selinfo"></span>'
      +   '<button class="btn btn-ghost" data-dact="close">Close</button>'
      + '</div>'
      + '<div class="disp-confirm hidden"></div>'
      + '</div></div>');

    ov.addEventListener('click', onOverlayClick);
    ov.addEventListener('change', onOverlayChange);

    syncFilterInputs();
    renderAll();
    load();
  }

  /* ── SSE hooks (called from NexusMail MAIL_EVENTS) ───────────── */
  function onProgress(data) {
    if (!state || !state.job || !data || INT(data.job_id) !== INT(state.job.job_id)) return;
    state.job = {
      job_id:   data.job_id,
      done:     INT(data.done),
      total:    INT(data.total),
      failed:   INT(data.failed),
      finished: !!data.finished,
      error:    data.error || null,
    };
    if (!ov) return;
    renderProgress();
    if (state.job.finished) {
      if (state.job.error) toast(state.job.error, { ic: 'ban', type: 'err' });
      else toast('Dispatcher job finished' + (state.job.failed ? ' (' + state.job.failed + ' failed)' : ''),
                 { ic: 'check', type: 'ok' });
      state.page = 1;
      load();
    }
  }

  return { open, onProgress };
})();
