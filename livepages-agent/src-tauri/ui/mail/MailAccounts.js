'use strict';
/* ═══════════════════════════════════════════════════════════════
   MAIL ACCOUNTS — modal window to manage the desktop agent mailboxes.

   Ported from static/components/Settings/MailSettings.js and adapted
   to the agent contract (workers/mail_worker/PROTOCOL.md §3.2/§4):
     get_accounts              -> {accounts:[…]} (без пароля)
     save_account {…, password} -> {account_id, reset?, server:{registered|error}}
     test_connection {…, password, account_id?}
     delete_account {account_id, keep_replies}
     mail_account_move {account_id}
     account_set_policy {account_id, initial_import?, folder_roles?}
     mailbox_reimport {account_id}

   save_account is handled by Rust (§4): it stores the password in the
   keychain and appends a `server` block describing registration with
   the livepages server:
     {registered:true} | {error:"already_bound", agent_hostname}
     | {error:"offline"|"pending"|"rejected"}

   Transport: AgentMail (window.AgentMail). Helpers ($, $$, icon, esc,
   toast, makeOverlay, closeOverlay, plural) come from NexusMail.js —
   referenced at call time, not at load time.
   ═══════════════════════════════════════════════════════════════ */

window.MailAccounts = (function () {

  const COLORS = ['#6c8cff', '#34d399', '#fbbf24', '#f87171', '#c084fc', '#22d3ee', '#fb923c', '#f472b6'];
  const ENC    = [['ssl', 'SSL/TLS'], ['tls', 'STARTTLS'], ['none', 'None']];
  const ROLES  = [['', 'Not assigned'], ['inbox', 'Inbox'], ['sent', 'Sent'], ['drafts', 'Drafts'],
                  ['trash', 'Trash'], ['junk', 'Junk'], ['archive', 'Archive']];

  let ov           = null;
  let accounts     = [];
  let mode         = 'list';      // 'list' | 'form'
  let editing      = null;        // account being edited, or null when creating
  let color        = 0;
  let folders      = [];          // [{id, name, type}] of the edited account
  let folderRoles  = {};          // {folder_id: role}
  let busy         = false;
  let notice       = null;        // {kind:'bound'|'info'|'err', text, accountId?}
  let test         = null;        // {state:'ok'|'err'|'loading', text}
  let reimport     = null;        // {state:'ok'|'err'|'loading', text}
  let confirmReset = null;        // pending save after the "reset" warning
  let confirmDel   = null;        // {id, email, keepReplies} pending delete

  const INT = v => parseInt(v, 10) || 0;
  const Q   = sel => $(sel, ov);
  const QA  = sel => $$(sel, ov);
  const val = sel => { const el = Q(sel); return el ? el.value.trim() : ''; };
  const checked = sel => { const el = Q(sel); return !!(el && el.checked); };
  const errText = r => (r && r.data && r.data.error) || 'Request failed';

  // The mail domain behind the protocol spelling of the host (ADR-08 section 4, mirrors the worker):
  // imap.gmail.com and pop.gmail.com are the same mailbox, so a protocol switch is not a mailbox change.
  function hostDomain(host) {
    const value = String(host || '').trim().toLowerCase();
    return value.replace(/^(?:imap|pop)\./, '');
  }

  function initials(s) {
    const w = String(s || '?').trim().split(/[\s@.]+/).filter(Boolean);
    return ((w[0] || '?')[0] + (w[1] ? w[1][0] : '')).toUpperCase();
  }

  function stateClass(s) {
    if (s === 'ok') return 'ok';
    if (s === 'syncing') return 'sync';
    if (s === 'auth_error' || s === 'tls_error') return 'err';
    return 'idle';
  }

  const isEdit = () => !!editing;
  const curProtocol = () => (editing && editing.protocol) || 'imap';
  /* initial_import задаётся при создании и блокируется после первой синхронизации
     (worker отвечает conflict). «Не синхронизировался» ≈ state === 'disabled'. */
  const canChangeInitial = () => !isEdit() || editing.state === 'disabled';

  /* ── data ────────────────────────────────────────────────────── */
  async function loadAccounts() {
    const r = await AgentMail.post({ metod: 'get_accounts' });
    accounts = (r && r.data && r.data.accounts) || [];
    render();
  }

  async function loadRoles(accountId) {
    folders = [];
    const r = await AgentMail.post({ metod: 'get_folders' });
    const list = (r && r.data && r.data.accounts) || [];
    const found = list.find(a => INT(a.id) === INT(accountId));
    if (!found) return;
    /* Роли можно назначать только папкам без автоматически определённой роли. */
    folders = (found.folders || [])
      .filter(f => f.type === 'other')
      .map(f => ({ id: INT(f.id), name: f.display_name || f.name || '' }));
    renderRoles();
  }

  /* ── list view ───────────────────────────────────────────────── */
  function listHTML() {
    if (!accounts.length) {
      return '<div class="acc-empty">' + icon('inbox', 30)
        + '<div class="acc-empty-t">No mailboxes connected</div>'
        + '<div class="acc-empty-h">Add your first mailbox to start working with mail</div></div>';
    }
    return accounts.map(acc => {
      const col   = COLORS[INT(acc.color) % COLORS.length];
      const st    = acc.state || 'disabled';
      const badges = '<span class="acc-badge">' + esc((acc.protocol || 'imap').toUpperCase()) + '</span>'
        + '<span class="acc-badge acc-badge-' + stateClass(st) + '">' + esc(st.replace('_', ' ')) + '</span>'
        + (acc.dispatcher ? '<span class="acc-badge">Dispatcher</span>' : '');
      const del = (confirmDel && INT(confirmDel.id) === INT(acc.id))
        ? '<div class="acc-confirm">'
          + '<span class="acc-confirm-tx">Delete «' + esc(acc.display_name || acc.email) + '»? '
          +   'All emails and folders of this mailbox will be removed locally.</span>'
          + '<span class="sp"></span>'
          + '<label class="acc-chk"><input type="checkbox" id="acc-del-keep"' + (confirmDel.keepReplies ? ' checked' : '')
          +   '>Keep replies stored on the server</label>'
          + '<button class="btn btn-ghost" data-aact="del-cancel">Cancel</button>'
          + '<button class="btn btn-danger" data-aact="del-ok" data-id="' + acc.id + '">Delete</button>'
          + '</div>'
        : '';
      return '<div class="acc-card">'
        + '<div class="acc-av" style="background:' + col + '">' + esc(initials(acc.display_name || acc.email)) + '</div>'
        + '<div class="acc-info">'
        +   '<div class="acc-name">' + esc(acc.display_name || acc.email) + '</div>'
        +   '<div class="acc-email">' + esc(acc.email) + '</div>'
        +   '<div class="acc-badges">' + badges + '</div>'
        + '</div>'
        + '<div class="acc-actions">'
        +   '<button class="lbtn" data-aact="edit" data-id="' + acc.id + '" title="Edit">' + icon('pen', 13) + '</button>'
        +   '<button class="lbtn" data-aact="del" data-id="' + acc.id + '" title="Delete">' + icon('trash', 13) + '</button>'
        + '</div></div>' + del;
    }).join('');
  }

  /* ── form view ───────────────────────────────────────────────── */
  function encOptions(sel) {
    return ENC.map(([v, t]) => '<option value="' + v + '"' + (v === sel ? ' selected' : '') + '>' + t + '</option>').join('');
  }

  function roleSelects() {
    if (!folders.length) {
      return '<div class="acc-hint">All folders already have a role.</div>';
    }
    return folders.map(f => {
      const cur = folderRoles[f.id] || '';
      const opts = ROLES.map(([v, t]) => '<option value="' + v + '"' + (v === cur ? ' selected' : '') + '>' + esc(t) + '</option>').join('');
      return '<div class="acc-role-row"><span class="acc-role-name">' + esc(f.name) + '</span>'
        + '<select class="finp" data-role-folder="' + f.id + '">' + opts + '</select></div>';
    }).join('');
  }

  function formHTML() {
    const isPop  = curProtocol() === 'pop3';
    const proto  = isEdit() ? editing.protocol : 'imap';
    const ii     = isEdit() ? (editing.initial_import || '') : '';
    const lockII = !canChangeInitial();
    const d      = editing || {};
    const segP   = (v, t) => '<button type="button" class="acc-seg-btn' + ((isPop ? 'pop3' : 'imap') === v ? ' on' : '') + '" data-aact="seg" data-seg="protocol" data-val="' + v + '">' + t + '</button>';
    const segII  = (v, t) => '<button type="button" class="acc-seg-btn' + (ii === v ? ' on' : '') + '"' + (lockII ? ' disabled' : '')
      + ' data-aact="seg" data-seg="initial" data-val="' + v + '">' + t + '</button>';

    return '<div class="acc-form">'
      + '<div class="acc-form-head"><span>' + (isEdit() ? 'Edit Mailbox' : 'New Mailbox') + '</span>'
      +   '<button class="lbtn" data-aact="back" title="Back to list">' + icon('x', 13) + '</button></div>'
      + '<div class="acc-grid">'

      + '<div class="acc-lbl">Incoming mail protocol</div>'
      + '<div class="acc-field acc-full"><div class="acc-seg" id="acc-proto-seg">' + segP('imap', 'IMAP') + segP('pop3', 'POP3') + '</div>'
      +   '<input type="hidden" id="acc-f-protocol" value="' + esc(proto) + '">'
      +   '<div class="acc-hint">' + (isPop ? 'Emails are downloaded and stored locally.' : 'Emails stay on the server; the client works with IMAP directly.') + '</div></div>'

      + '<div class="acc-lbl">Main</div>'
      + '<div class="acc-field"><label>Sender name</label>'
      +   '<input class="finp" id="acc-f-display" type="text" value="' + esc(d.display_name || '') + '" placeholder="John Doe"></div>'
      + '<div class="acc-field"><label>Email address</label>'
      +   '<input class="finp" id="acc-f-email" type="email" value="' + esc(d.email || '') + '" placeholder="john@gmail.com"></div>'

      + '<div class="acc-lbl">Incoming (<span id="acc-proto-lbl">' + (isPop ? 'POP3' : 'IMAP') + '</span>)</div>'
      + '<div class="acc-field"><label id="acc-imap-host-lbl">' + (isPop ? 'POP3' : 'IMAP') + ' host</label>'
      +   '<input class="finp" id="acc-f-imap-host" type="text" value="' + esc(d.imap_host || '') + '" placeholder="' + (isPop ? 'pop.gmail.com' : 'imap.gmail.com') + '"></div>'
      + '<div class="acc-field"><label>Port / encryption</label><div class="acc-portenc">'
      +   '<input class="finp" id="acc-f-imap-port" type="number" min="1" max="65535" value="' + INT(d.imap_port) + '">'
      +   '<select class="finp" id="acc-f-imap-enc">' + encOptions(d.imap_encryption || 'ssl') + '</select></div></div>'

      + '<div class="acc-lbl">Outgoing (SMTP)</div>'
      + '<div class="acc-field"><label>SMTP host</label>'
      +   '<input class="finp" id="acc-f-smtp-host" type="text" value="' + esc(d.smtp_host || '') + '" placeholder="smtp.gmail.com"></div>'
      + '<div class="acc-field"><label>Port / encryption</label><div class="acc-portenc">'
      +   '<input class="finp" id="acc-f-smtp-port" type="number" min="1" max="65535" value="' + INT(d.smtp_port) + '">'
      +   '<select class="finp" id="acc-f-smtp-enc">' + encOptions(d.smtp_encryption || 'ssl') + '</select></div></div>'

      + '<div class="acc-lbl">Authentication</div>'
      + '<div class="acc-field"><label>Login</label>'
      +   '<input class="finp" id="acc-f-username" type="text" autocomplete="off" value="' + esc(d.username || '') + '"></div>'
      + '<div class="acc-field"><label>' + (isEdit() ? 'Password (leave empty to keep unchanged)' : 'Password') + '</label>'
      +   '<input class="finp" id="acc-f-password" type="password" autocomplete="new-password"></div>'
      + '<div class="acc-field acc-full"><label class="acc-chk"><input type="checkbox" id="acc-f-cert"'
      +   (d.allow_invalid_cert ? ' checked' : '') + '>Allow invalid SSL certificate</label></div>'

      + '<div class="acc-lbl">Behavior</div>'
      + '<div class="acc-field acc-full"><label>' + (lockII ? 'First sync (locked)' : 'First sync') + '</label>'
      +   '<div class="acc-seg" id="acc-init-seg">' + segII('all', 'All mail') + segII('new_only', 'New mail only') + '</div>'
      +   '<input type="hidden" id="acc-f-initial" value="' + esc(ii) + '">'
      +   '<div class="acc-hint">' + (lockII ? 'Locked after the first synchronisation.' : 'Choose what to download on the first synchronisation.') + '</div></div>'
      + '<div class="acc-field acc-full"><label class="acc-chk"><input type="checkbox" id="acc-f-dispatcher"'
      +   (d.dispatcher ? ' checked' : '') + '>Use dispatcher (review letters before download)</label></div>'
      + '<div class="acc-field acc-full' + (isPop ? ' hidden' : '') + '" id="acc-offline-row"><label class="acc-chk"><input type="checkbox" id="acc-f-offline"'
      +   (d.offline_mode ? ' checked' : '') + '>Offline mode — download message bodies so Body rules can match</label>'
      +   '<div class="acc-hint">With offline mode off only headers are downloaded; bodies are fetched on demand.</div></div>'
      + '<div class="acc-field acc-full"><label class="acc-chk"><input type="checkbox" id="acc-f-showimages"'
      +   (d.show_inline_images ? ' checked' : '') + '>Show inline images without the privacy bar</label>'
      +   '<div class="acc-hint">Remote images are tracking pixels that confirm to the sender when a letter is opened. '
      +   'Turn this on only for a mailbox you trust.</div></div>'
      + '<div class="acc-field acc-full"><label>Check for new mail (seconds)</label>'
      +   '<input class="finp" id="acc-f-poll" type="number" min="0" max="86400" placeholder="auto" value="' + (INT(d.poll_interval) || '') + '">'
      +   '<div class="acc-hint">How often the mailbox is polled, in seconds. Empty or 0 = automatic '
      +   '(IMAP resyncs every 300 s, POP3 every 120 s). Allowed range: 10–86400.</div></div>'

      + '<div class="acc-lbl">Signature</div>'
      + '<div class="acc-field acc-full"><textarea class="finp" id="acc-f-signature" rows="3">' + esc(d.signature || '') + '</textarea></div>'

      + '<div class="acc-lbl">Color</div>'
      + '<div class="acc-field acc-full"><div class="acc-colors" id="acc-colors">'
      +   COLORS.map((c, i) => '<button type="button" class="acc-swatch' + (i === INT(d.color) ? ' on' : '') + '" data-aact="color" data-i="' + i + '" style="background:' + c + '"></button>').join('')
      + '</div></div>'

      + (isEdit() ? '<div class="acc-lbl">Folder roles</div>'
        + '<div class="acc-field acc-full"><div class="acc-roles" id="acc-roles">' + roleSelects() + '</div>'
        + '<div class="acc-hint">Assign roles to folders that were not detected automatically.</div></div>' : '')

      + '</div>'
      + '<div class="acc-notice hidden" id="acc-notice"></div>'
      + '<div class="acc-testbar"><button class="btn btn-ghost" data-aact="test">' + icon('refresh', 12) + 'Test connection</button>'
      +   (isEdit() ? '<button class="btn btn-ghost" data-aact="reimport" title="Offer every message on the server to the dispatcher again">' + icon('dl', 12) + 'Re-import mail</button>' : '')
      +   '<span class="acc-test-status" id="acc-test-status"></span></div>'
      + '<div class="acc-formfoot">'
      +   '<button class="btn btn-ghost" data-aact="back">Cancel</button>'
      +   '<button class="btn" data-aact="save" id="acc-save">' + icon('check', 12) + (isEdit() ? 'Save' : 'Add mailbox') + '</button>'
      + '</div>'
      + '<div class="acc-confirm hidden" id="acc-save-confirm"></div>'
      + '</div>';
  }

  /* ── render ──────────────────────────────────────────────────── */
  function render() {
    if (!ov) return;
    if (mode === 'form') {
      Q('.acc-listpane').classList.add('hidden');
      const fp = Q('.acc-formpane');
      fp.classList.remove('hidden');
      fp.innerHTML = formHTML();
      updateNotice();
      updateTest();
      updateReimport();
    } else {
      Q('.acc-formpane').classList.add('hidden');
      const lp = Q('.acc-listpane');
      lp.classList.remove('hidden');
      Q('.acc-count').textContent = accounts.length
        ? accounts.length + ' ' + plural(accounts.length, 'mailbox', 'mailboxes', 'mailboxes') : '';
      Q('.acc-cards').innerHTML = listHTML();
    }
  }

  function renderRoles() {
    const box = Q('#acc-roles');
    if (box) box.innerHTML = roleSelects();
  }

  function updateNotice() {
    const box = Q('#acc-notice');
    if (!box) return;
    if (!notice) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    box.classList.remove('hidden');
    box.className = 'acc-notice acc-notice-' + (notice.kind === 'bound' ? 'warn' : notice.kind);
    box.innerHTML = '<span class="acc-notice-tx">' + esc(notice.text) + '</span>'
      + (notice.kind === 'bound'
        ? '<button class="btn" data-aact="move" data-id="' + notice.accountId + '">Move here</button>' : '');
  }

  function updateTest() {
    const el = Q('#acc-test-status');
    if (!el) return;
    el.className = 'acc-test-status' + (test ? ' ' + test.state : '');
    el.textContent = test ? test.text : '';
  }

  function updateReimport() {
    if (!reimport) return;
    const el = Q('#acc-test-status');
    if (!el) return;
    el.className = 'acc-test-status ' + reimport.state;
    el.textContent = reimport.text;
  }

  function setSaveBusy(on) {
    const b = Q('#acc-save');
    if (!b) return;
    b.disabled = on;
    b.innerHTML = on ? 'Saving…' : icon('check', 12) + (isEdit() ? 'Save' : 'Add mailbox');
  }

  /* ── form actions ────────────────────────────────────────────── */
  async function openForm(acc) {
    mode = 'form';
    editing = acc || null;
    color = acc ? INT(acc.color) : 0;
    notice = null; test = null; reimport = null; confirmReset = null; folders = []; folderRoles = {};
    render();
    if (acc) await loadRoles(acc.id);
  }

  function backToList() {
    mode = 'list'; editing = null; notice = null; test = null; reimport = null; confirmReset = null; folderRoles = {};
    render();
  }

  function connectionChanged(p) {
    if (!isEdit()) return false;
    const d = editing;
    // The mailbox is identified by its mail domain + login (ADR-08 section 4): another port, protocol, or the
    // protocol spelling of the host (imap.<domain> <-> pop.<domain>) points at the same mailbox, so the local
    // mail is kept and only the protocol state is reset.
    return hostDomain(p.imap_host) !== hostDomain(d.imap_host)
      || p.username !== (d.username || '');
  }

  function buildPayload() {
    const p = {
      metod: 'save_account',
      protocol: val('#acc-f-protocol') || 'imap',
      display_name: val('#acc-f-display'),
      email: val('#acc-f-email'),
      imap_host: val('#acc-f-imap-host'),
      imap_port: INT(val('#acc-f-imap-port')) || (val('#acc-f-protocol') === 'pop3' ? 995 : 993),
      imap_encryption: val('#acc-f-imap-enc'),
      smtp_host: val('#acc-f-smtp-host'),
      smtp_port: INT(val('#acc-f-smtp-port')) || 465,
      smtp_encryption: val('#acc-f-smtp-enc'),
      username: val('#acc-f-username'),
      signature: val('#acc-f-signature'),
      allow_invalid_cert: checked('#acc-f-cert') ? 1 : 0,
      dispatcher: checked('#acc-f-dispatcher') ? 1 : 0,
      offline_mode: (val('#acc-f-protocol') !== 'pop3' && checked('#acc-f-offline')) ? 1 : 0,
      show_inline_images: checked('#acc-f-showimages') ? 1 : 0,
      poll_interval: INT(val('#acc-f-poll')) || 0,
      color: color,
    };
    const pwd = Q('#acc-f-password') ? Q('#acc-f-password').value : '';
    if (pwd) p.password = pwd;
    if (isEdit()) p.id = editing.id;
    else p.initial_import = val('#acc-f-initial');
    return p;
  }

  function collectRoles() {
    const out = {};
    QA('select[data-role-folder]').forEach(sel => { out[sel.dataset.roleFolder] = sel.value || null; });
    return out;
  }

  function validateCreate(p) {
    if (!isEdit() && !p.password) return 'Specify the mailbox password';
    if (!isEdit() && !p.initial_import) return 'Choose the first sync mode';
    return null;
  }

  function doSave() {
    if (busy) return;
    notice = null; updateNotice();
    const p = buildPayload();
    const missing = [['#acc-f-email', 'email'], ['#acc-f-imap-host', 'incoming host'],
                     ['#acc-f-username', 'login'], ['#acc-f-smtp-host', 'SMTP host']]
      .find(([id]) => !val(id));
    if (missing) { notice = { kind: 'err', text: 'Specify ' + missing[1] }; updateNotice(); return; }
    const vErr = validateCreate(p);
    if (vErr) { notice = { kind: 'err', text: vErr }; updateNotice(); return; }
    if (connectionChanged(p)) { askReset(() => sendSave(p)); return; }
    sendSave(p);
  }

  function askReset(onOk) {
    confirmReset = onOk;
    const box = Q('#acc-save-confirm');
    box.classList.remove('hidden');
    box.innerHTML = '<span class="acc-confirm-tx">Local mail of this mailbox will be removed. Continue?</span>'
      + '<span class="sp"></span>'
      + '<button class="btn btn-ghost" data-aact="reset-cancel">Cancel</button>'
      + '<button class="btn btn-danger" data-aact="reset-ok">Continue</button>';
  }

  function closeReset() {
    confirmReset = null;
    const box = Q('#acc-save-confirm');
    if (box) { box.classList.add('hidden'); box.innerHTML = ''; }
  }

  async function sendSave(p) {
    closeReset();
    busy = true; setSaveBusy(true);
    const r = await AgentMail.post(p);
    busy = false; setSaveBusy(false);
    if (!ov) return;
    if (!r || !r.data || !r.data.success) { notice = { kind: 'err', text: errText(r) }; updateNotice(); return; }

    const id  = INT(r.data.id || r.data.account_id);
    const srv = r.data.server || {};

    if (srv.error === 'already_bound') {
      if (Q('#acc-f-password')) Q('#acc-f-password').value = '';
      editing = editing || { id: id };
      editing.id = id;
      notice = {
        kind: 'bound',
        text: 'This mailbox is already connected to ' + (srv.agent_hostname || 'another agent'),
        accountId: id,
      };
      updateNotice();
      return;
    }

    /* Follow-ups on edit: first-sync mode (only while unlocked) and folder roles. */
    if (isEdit() && id) {
      const policy = { metod: 'account_set_policy', account_id: id };
      const ii = val('#acc-f-initial');
      if (canChangeInitial() && ii && ii !== (editing.initial_import || '')) policy.initial_import = ii;
      const roles = collectRoles();
      if (Object.keys(roles).length) policy.folder_roles = roles;
      if (policy.initial_import || policy.folder_roles) await AgentMail.post(policy);
    }

    if (srv.error === 'offline' || srv.error === 'pending') {
      toast('Not yet registered on the server; it will be done when the agent is online', { ic: 'clock' });
    }
    if (Q('#acc-f-password')) Q('#acc-f-password').value = '';

    await finish();
  }

  async function finish() {
    mode = 'list'; editing = null; notice = null; test = null; confirmReset = null; folders = []; folderRoles = {};
    await loadAccounts();
  }

  async function doMove(id) {
    if (busy) return;
    busy = true;
    const r = await AgentMail.post({ metod: 'mail_account_move', account_id: INT(id) });
    busy = false;
    if (!ov) return;
    const srv = (r && r.data && r.data.server) || {};
    if (srv.registered) { toast('Mailbox moved here', { ic: 'check', type: 'ok' }); await finish(); }
    else { notice = { kind: 'bound', text: 'Could not move the mailbox: ' + (srv.error || errText(r)), accountId: INT(id) }; updateNotice(); }
  }

  async function doTest() {
    const p = {
      metod: 'test_connection',
      protocol: val('#acc-f-protocol') || 'imap',
      imap_host: val('#acc-f-imap-host'),
      imap_port: INT(val('#acc-f-imap-port')) || 993,
      imap_encryption: val('#acc-f-imap-enc'),
      username: val('#acc-f-username'),
      password: Q('#acc-f-password') ? Q('#acc-f-password').value : '',
      allow_invalid_cert: checked('#acc-f-cert') ? 1 : 0,
    };
    if (isEdit()) p.account_id = editing.id;
    test = { state: 'loading', text: 'Testing connection…' }; reimport = null; updateTest();
    const r = await AgentMail.post(p);
    if (!ov) return;
    test = (r && r.data && r.data.success)
      ? { state: 'ok',  text: r.data.message || 'Connection successful' }
      : { state: 'err', text: errText(r) };
    updateTest();
  }

  async function doReimport() {
    if (busy || !isEdit()) return;
    busy = true;
    reimport = { state: 'loading', text: 'Re-importing…' }; test = null; updateReimport();
    const r = await AgentMail.post({ metod: 'mailbox_reimport', account_id: INT(editing.id) });
    busy = false;
    if (!ov) return;
    if (r && r.data && r.data.success) {
      reimport = { state: 'ok', text: 'Re-import started: every message is offered to the dispatcher again.' };
      toast('Re-import started', { ic: 'check', type: 'ok' });
    } else {
      reimport = { state: 'err', text: errText(r) };
    }
    updateReimport();
  }

  function askDelete(acc) {
    confirmDel = { id: INT(acc.id), email: acc.email, keepReplies: true };
    render();
  }

  async function doDelete(acc) {
    if (busy) return;
    busy = true;
    const keep = Q('#acc-del-keep') ? Q('#acc-del-keep').checked : true;
    const r = await AgentMail.post({ metod: 'delete_account', account_id: INT(acc.id), keep_replies: keep });
    busy = false;
    confirmDel = null;
    if (!r || !r.data || !r.data.success) { toast(errText(r), { ic: 'ban', type: 'err' }); render(); return; }
    await loadAccounts();
  }

  function setSeg(seg, v) {
    if (seg === 'protocol') {
      const hidden = Q('#acc-f-protocol');
      if (hidden) hidden.value = v;
      QA('#acc-proto-seg .acc-seg-btn').forEach(b => b.classList.toggle('on', b.dataset.val === v));
      const isPop = v === 'pop3';
      const lbl = Q('#acc-proto-lbl'); if (lbl) lbl.textContent = isPop ? 'POP3' : 'IMAP';
      const off = Q('#acc-offline-row'); if (off) off.classList.toggle('hidden', isPop);
      const port = Q('#acc-f-imap-port');
      if (port) {
        // Switching the protocol flips the default port (993 <-> 995); a hand-typed port is left alone.
        const from = isPop ? 993 : 995;    // default of the protocol being left
        const to = isPop ? 995 : 993;
        if (!INT(port.value) || INT(port.value) === from) port.value = to;
      }
      const host = Q('#acc-f-imap-host');
      if (host) {
        // The default host flips with the protocol (imap.<domain> <-> pop.<domain>); a custom host is left alone.
        const re = isPop ? /^imap\./i : /^pop\./i;   // spelling of the protocol being left
        if (re.test(host.value)) host.value = host.value.replace(re, isPop ? 'pop.' : 'imap.');
      }
      const hostLbl = Q('#acc-imap-host-lbl');
      if (hostLbl) hostLbl.textContent = (isPop ? 'POP3' : 'IMAP') + ' host';
    } else if (seg === 'initial') {
      const hidden = Q('#acc-f-initial');
      if (hidden) hidden.value = v;
      QA('#acc-init-seg .acc-seg-btn').forEach(b => b.classList.toggle('on', b.dataset.val === v));
    }
  }

  function setColor(i) {
    color = INT(i);
    QA('#acc-colors .acc-swatch').forEach(b => b.classList.toggle('on', INT(b.dataset.i) === color));
  }

  /* ── events ──────────────────────────────────────────────────── */
  function onClick(e) {
    const seg = e.target.closest('[data-aact="seg"]');
    if (seg) { setSeg(seg.dataset.seg, seg.dataset.val); return; }

    const col = e.target.closest('[data-aact="color"]');
    if (col) { setColor(col.dataset.i); return; }

    const b = e.target.closest('[data-aact]');
    if (!b) return;
    const act = b.dataset.aact;
    switch (act) {
      case 'close': close(); break;
      case 'add':   openForm(null); break;
      case 'back':  backToList(); break;
      case 'edit':  { const a = accounts.find(x => INT(x.id) === INT(b.dataset.id)); if (a) openForm(a); break; }
      case 'del':   { const a = accounts.find(x => INT(x.id) === INT(b.dataset.id)); if (a) askDelete(a); break; }
      case 'del-cancel': confirmDel = null; render(); break;
      case 'del-ok': { const a = accounts.find(x => INT(x.id) === INT(b.dataset.id)); if (a) doDelete(a); break; }
      case 'save':  doSave(); break;
      case 'test':  doTest(); break;
      case 'reimport': doReimport(); break;
      case 'move':  doMove(b.dataset.id); break;
      case 'reset-ok':     if (confirmReset) confirmReset(); break;
      case 'reset-cancel': closeReset(); break;
    }
  }

  function onChange(e) {
    const sel = e.target.closest('select[data-role-folder]');
    if (sel) { folderRoles[sel.dataset.roleFolder] = sel.value; return; }
  }

  /* ── open / close ────────────────────────────────────────────── */
  function close() {
    closeOverlay();
    ov = null; accounts = []; editing = null; notice = null; test = null; reimport = null;
    confirmReset = null; confirmDel = null; mode = 'list';
  }

  function open() {
    mode = 'list'; editing = null; accounts = []; notice = null; test = null; reimport = null; confirmDel = null;

    ov = makeOverlay(
      '<div class="ovl"><div class="dlg1 dlg-accounts">'
      + '<div class="dlg-head"><span class="dlg-title">' + icon('mail', 13) + 'Mailboxes</span>'
      +   '<button class="lbtn dlg-x" data-aact="close" title="Close (Esc)">' + icon('x', 13) + '</button></div>'
      + '<div class="dlg-body acc-body">'
      +   '<div class="acc-listpane">'
      +     '<div class="acc-bar"><span class="acc-count"></span><span class="sp"></span>'
      +       '<button class="btn" data-aact="add">' + icon('plus', 12) + 'Add mailbox</button></div>'
      +     '<div class="acc-cards"></div>'
      +   '</div>'
      +   '<div class="acc-formpane hidden"></div>'
      + '</div>'
      + '<div class="dlg-foot"><span class="sp"></span>'
      +   '<button class="btn btn-ghost" data-aact="close">Close</button></div>'
      + '</div></div>');

    ov.addEventListener('click', onClick);
    ov.addEventListener('change', onChange);
    render();
    loadAccounts();
  }

  return { open };
})();
