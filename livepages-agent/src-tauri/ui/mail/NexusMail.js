'use strict';
/* ═══════════════════════════════════════════════════════════════
   NEXUS MAIL — emailclient.js
   Чистый JavaScript без фреймворков. Многопользовательский
   почтовый клиент: дерево ящиков, две темы, поиск,
   редактор писем, уведомления.
   ═══════════════════════════════════════════════════════════════ */

/* ── Утилиты ─────────────────────────────────────────────────── */
// $ и $$ ищут внутри _nmRoot (корень NexusMail при встраивании) или document
let _nmRoot = null;  // устанавливается NexusMailTab перед вызовом init()
const $  = (s, el) => (el || _nmRoot || document).querySelector(s);
const $$ = (s, el) => Array.prototype.slice.call((el || _nmRoot || document).querySelectorAll(s));
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, m => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]
));
// Текст из HTML без исполнения: DOMParser не запускает обработчики и не грузит ресурсы
// (в отличие от div.innerHTML = h, где срабатывают <img onerror> и уходят запросы за картинками).
const stripHtml = h => {
  if (!h) return '';
  const doc = new DOMParser().parseFromString(String(h), 'text/html');
  doc.querySelectorAll('script,style,head,template,noscript').forEach(n => n.remove());
  doc.querySelectorAll('br').forEach(n => n.replaceWith('\n'));
  doc.querySelectorAll('p,div,li,tr,blockquote,h1,h2,h3,h4,h5,h6').forEach(n => n.append('\n'));
  return doc.body ? (doc.body.textContent || '') : '';
};
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));

/* ── Safe HTML mail rendering ─────────────────────────────────
   Moved to the shared MailFrame (ADR-08, task P5): DOMPurify +
   <iframe sandbox> + CSP, now used by both NexusMail and EmailBoard.
   This file keeps only its own transport/UI code. */
const MAIL_PURIFY_CFG = window.MailFrame.MAIL_PURIFY_CFG;
const loadPurify = () => window.MailFrame.loadPurify();
/* Перед рендером тела сообщаем MailFrame, как строить URL вложений агента
   (origin + ?token=). Без связанного агента провайдер не задаём — остаётся дефолт MailFrame. */
function _configureMailFrame() {
  const agent = AgentMail.getAgent();
  if (agent && window.MailFrame.setAttachmentProvider) {
    const base = AgentMail.attachmentBase();
    window.MailFrame.setAttachmentProvider({
      cspBase: base,
      url: att => AgentMail.attachmentUrl(att.id, false),
    });
  }
}
const mountMailFrame = (msg, box) => { _configureMailFrame(); return window.MailFrame.mountMailFrame(msg, box); };

/* ── SVG-иконки (Lucide-совместимые контуры) ────────────────── */
const ICONS = {
  mail: '<rect width="20" height="16" x="2" y="4" rx="3"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
  mailOpen: '<path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0l8 6Z"/><path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10"/>',
  inbox: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  inboxes: '<path d="M8 22h8"/><path d="M12 17v5"/><rect x="2" y="3" width="20" height="12" rx="2"/><path d="m2 9 4 4M22 9l-4 4"/>',
  send: '<path d="m22 2-7 20-4-9-9-4Z"/><path d="M22 2 11 13"/>',
  pen: '<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/>',
  spam: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
  star: '<polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  checkCheck: '<path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/>',
  chevD: '<path d="m6 9 6 6 6-6"/>',
  clip: '<path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
  reply: '<polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/>',
  replyAll: '<polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/><path d="M22 18v-2a4 4 0 0 0-4-4H7"/>',
  fwd: '<polyline points="15 17 20 12 15 7"/><path d="M4 18v-2a4 4 0 0 1 4-4h12"/>',
  refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M3 21v-5h5"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
  tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  dl: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><line x1="4" x2="4" y1="22" y2="15"/>',
  userPlus: '<path d="M2 21a8 8 0 0 1 13.292-6"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M22 11h-6"/>',
  folderIn: '<path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="12 10 12 16 8 13"/><line x1="12" x2="12" y1="12" y2="16"/><polyline points="16 13 12 16 8 13"/>',
  ban: '<circle cx="12" cy="12" r="10"/><path d="m4.9 4.9 14.2 14.2"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
  funnel: '<polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>',
  spark: '<path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9Z"/>'
};
const icon = (n, s) => '<span class="ic"><svg width="' + (s || 14) + '" height="' + (s || 14) +
  '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
  + (ICONS[n] || '') + '</svg></span>';

/* ── Даты и форматирование ───────────────────────────────────── */
const MN  = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MNS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const WD  = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const DAY = 864e5;
const pad2 = n => (n < 10 ? '0' : '') + n;
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

function fmtListTime(ts) {
  const t0 = startOfToday();
  if (ts >= t0) { const d = new Date(ts); return pad2(d.getHours()) + ':' + pad2(d.getMinutes()); }
  if (ts >= t0 - DAY) return 'Yesterday';
  if (ts >= t0 - 6 * DAY) return WD[new Date(ts).getDay()];
  const d = new Date(ts);
  return d.getDate() + ' ' + MNS[d.getMonth()];
}
function fmtFull(ts) {
  const d = new Date(ts), now = new Date();
  return d.getDate() + ' ' + MN[d.getMonth()] +
    (d.getFullYear() !== now.getFullYear() ? ' ' + d.getFullYear() : '') +
    ', ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
function fmtSize(kb) {
  if (kb >= 1024) return (kb / 1024).toFixed(1) + ' MB';
  return Math.round(kb) + ' KB';
}
const plural = (n, one, few, many) => {
  const m = Math.abs(n) % 100, d = m % 10;
  if (m > 10 && m < 20) return many;
  if (d > 1 && d < 5) return few;
  if (d === 1) return one;
  return many;
};

/* ── Метаданные ──────────────────────────────────────────────── */
const SYS_FOLDERS = [
  { key: 'inbox',  name: 'Inbox',  ic: 'inbox' },
  { key: 'sent',   name: 'Sent', ic: 'send'  },
  { key: 'drafts', name: 'Drafts', ic: 'pen'   },
  { key: 'spam',   name: 'Spam',      ic: 'spam'  },
  { key: 'trash',  name: 'Trash', ic: 'trash' }
];
const SYS_MAP = {}; SYS_FOLDERS.forEach(f => { SYS_MAP[f.key] = f; });

/* ── Умные папки (правила): палитра и метаданные условий ─────────
   Источник — воркер (rules.py): COND_FIELD_OPS, MATCH_MODES, KEEP_OFFLINE.
   Значения f/op/v совпадают с валидатором rules_save — менять синхронно. */
const PALETTE = ['#6c8cff', '#34d399', '#fbbf24', '#f87171', '#c084fc', '#22d3ee', '#fb923c', '#f472b6'];
// Акцентный цвет ящика (Settings → Color). Хранится индексом в PALETTE.
const accColor = acc => PALETTE[(parseInt(acc && acc.color) || 0) % PALETTE.length];
const COND_FIELDS = [
  { v: 'from', n: 'From',        ops: ['has', 'nohas', 'eq', 'domain'] },
  { v: 'to',   n: 'To',          ops: ['has', 'nohas', 'eq'] },
  { v: 'subj', n: 'Subject',     ops: ['has', 'nohas', 'eq', 'starts'] },
  { v: 'body', n: 'Body',        ops: ['has', 'nohas'] },
  { v: 'att',  n: 'Attachments', ops: ['is'] },
  { v: 'prio', n: 'Priority',    ops: ['eq'] }
];
const COND_OPS = { has: 'contains', nohas: 'does not contain', eq: 'equals', starts: 'starts with', domain: 'domain is', is: '—' };
const KEEP_OFFLINE = { all: 'Everything', none: 'Headers & meta only' };

/* ── Состояние ───────────────────────────────────────────────── */
// LS_KEY убран — данные приходят с API, не из localStorage
const LS_THEME = 'nexusmail.theme';

// DB — живые данные с сервера. accounts/messages заполняются через API.
let DB = { accounts: [], messages: [] };

/* Диспетчер (шаг 7): ящики с включённым dispatcher и число ожидающих писем.
   _dispEnabled — из get_accounts (поле dispatcher);
   _dispPending — из get_accounts (поле pending, сразу при подключении) и событий dispatcher_pending. */
const _dispEnabled = {};   // accId -> true
const _dispPending = {};   // accId -> count
const dispEnabled  = accId => !!_dispEnabled[String(accId)];
const dispPending  = accId => _dispPending[String(accId)] || 0;
const setDispEnabled = (accId, on) => { if (on) _dispEnabled[String(accId)] = true; else delete _dispEnabled[String(accId)]; };
const setDispPending = (accId, n) => { _dispPending[String(accId)] = parseInt(n, 10) || 0; };
let ui = {
  view: { t: 'all' },           // {t:'all'} | {t:'sys',acc,f,folderId} | {t:'filter',acc,ruleId}
  open: null,                   // id открытого письма
  sel: new Set(),               // выбранные id (мультивыбор)
  q: '',                        // поисковый запрос
  scope: 'folder',              // область поиска: 'folder' (текущая папка) | 'all' (все ящики)
  sort: 'date'                  // 'date' | 'unread'
};
let viewIds = [];               // id текущего списка (для навигации клавишами)

/* Серверная пагинация текущего списка (get_messages / search_messages) */
const PAGE_SIZE  = 50;
const pageState  = { page: 1, perPage: PAGE_SIZE, total: 0, totalPages: 1, loading: false, key: '' };
let _searchIds   = new Set();   // id писем, вернувшихся серверным поиском (когда ui.q не пуст)
let _ruleIds     = new Set();   // id писем текущей умной папки (get_messages{rule_id})

/* Кэш тел открытых писем: id -> {body, html, att, cc, replyTo, bodyError}.
   Поля тела приходят только из get_message, а mail_changed пересобирает объекты
   писем в DB.messages (без тела). Тело держим отдельно и подставляем при
   пересоздании объекта, иначе предпросмотр теряет текст до второго клика. */
const _bodyCache = new Map();

/* save()/load() из localStorage убраны — состояние на сервере */
/* save() оставляем как no-op чтобы не ломать существующие вызовы. */
function save() { /* no-op */ }

// Папки которые сейчас синхронизируются — folder_id => true
const _syncingFolders = {};

/* ── Доступ к данным ─────────────────────────────────────────── */
const accById = id => DB.accounts.find(a => parseInt(a.id) === parseInt(id));
const msgById = id => DB.messages.find(m => parseInt(m.id) === parseInt(id));
const msgsIn = (accId, folder) => DB.messages.filter(m => m.acc === accId && m.folder === folder);
const initialsOf = nameOrEmail => {
  const base = (nameOrEmail || '?').trim();
  const words = base.split(/[\s@.]+/).filter(Boolean);
  return ((words[0] || '?')[0] + (words[1] ? words[1][0] : '')).toUpperCase();
};
const avkOf = email => {
  let h = 0;
  for (let i = 0; i < email.length; i++) h = (h * 31 + email.charCodeAt(i)) >>> 0;
  return 'avk-' + (h % 8);
};
const displayOf = p => (p && p.n) ? p.n : (p && p.e ? p.e.split('@')[0] : '—');

/* ── Представления и счётчики ────────────────────────────────── */
function viewMsgs() {
  let list;
  const v = ui.view;
  if (ui.q) {
    // Результаты серверного поиска: get_messages{search} (текущая папка) либо search_messages (все ящики).
    // Клиентской фильтрации по тексту больше нет — список уже отобран сервером.
    list = DB.messages.filter(m => _searchIds.has(m.id));
  } else if (v.t === 'all') {
    list = DB.messages.filter(m => m.folder === 'inbox');
  } else if (v.t === 'filter') {
    // Умная папка: письма, отнесённые к правилу при приёме (загружены loadList по rule_id).
    list = DB.messages.filter(m => _ruleIds.has(m.id));
  } else {
    if (v.folderId) {
      // Фильтруем по числовому ID папки — надёжно для любого type включая 'other'
      list = DB.messages.filter(m => m.acc === v.acc && parseInt(m._folderId) === parseInt(v.folderId));
    } else {
      // Fallback для локально созданных писем (без _folderId) — фильтр по типу
      list = msgsIn(v.acc, v.f);
    }
  }
  list = list.slice();
  if (ui.sort === 'unread') list.sort((a, b) => (a.read - b.read) || (b.ts - a.ts));
  else list.sort((a, b) => b.ts - a.ts);
  return list;
}
const unreadIn = (accId, folder) => msgsIn(accId, folder).filter(m => !m.read).length;
// Для бейджа ящика — берём unread_count из _folders (серверный, точный, всегда число)
const unreadAcc = accId => {
  const acc = accById(accId);
  if (acc && acc._folders) {
    const inbox = acc._folders.find(f => f.type === 'inbox');
    if (inbox) return inbox.unread_count;
  }
  return DB.messages.filter(m => m.acc === String(accId) && m.folder === 'inbox' && !m.read).length;
};
// Для "Все входящие" — суммируем unread_count по всем ящикам
const unreadAll = () => {
  let total = 0;
  DB.accounts.forEach(acc => {
    if (acc._folders) {
      const inbox = acc._folders.find(f => f.type === 'inbox');
      if (inbox) { total += inbox.unread_count; return; }
    }
    total += DB.messages.filter(m => m.acc === acc.id && m.folder === 'inbox' && !m.read).length;
  });
  return total;
};

// Ставит точное значение unread_count полученное с сервера
function _applyFolderUnread(msg, count) {
  if (!msg || count == null) return;
  const acc = accById(msg.acc);
  if (!acc || !acc._folders) return;
  const folder = acc._folders.find(f => parseInt(f.id) === parseInt(msg._folderId));
  if (folder) folder.unread_count = parseInt(count);
}
function viewMeta() {
  const v = ui.view;
  if (ui.q) return {
    title: (ui.scope === 'all' ? 'All mailboxes: «' : 'This folder: «') + ui.q + '»',
    icon: 'search', sys: null,
  };
  if (v.t === 'all') return { title: 'All Inboxes', icon: 'inboxes', sys: null };
  if (v.t === 'filter') {
    const acc = accById(v.acc);
    const rule = acc && acc._rules && acc._rules.find(r => parseInt(r.id) === parseInt(v.ruleId));
    return { title: rule ? rule.name : 'Smart folder', icon: 'funnel', sys: null, acc, rule };
  }
  const acc = accById(v.acc);
  // Ищем папку по folderId (надёжнее чем по key для 'other' папок)
  const folderObj = acc && acc._folders && v.folderId
    ? acc._folders.find(f => parseInt(f.id) === parseInt(v.folderId))
    : null;
  const s = SYS_MAP[v.f] || null;
  const title = folderObj ? (folderObj.display_name || folderObj.name) : (s ? s.name : v.f);
  const ic    = s ? s.ic : 'mail';
  return { title, icon: ic, sys: v.f, acc };
}

/* ═══ РЕНДЕР: общий план ═══════════════════════════════════════ */
function renderAll() {
  renderTree();
  renderListHead();
  renderList();
  renderRead();
  renderStatus();
}

/* ── Дерево ящиков и папок ───────────────────────────────────── */
function isSel(kind, accId, key) {
  const v = ui.view;
  if (ui.q) return false;
  if (kind === 'all') return v.t === 'all';
  if (kind === 'sys') return v.t === 'sys' && v.acc === accId && v.f === key;
  if (kind === 'filter') return v.t === 'filter' && v.acc === accId && parseInt(v.ruleId) === parseInt(key);
  return false;
}

function folderRowHTML(acc, f) {
  // key — для роутинга view. Для known types (inbox/sent/drafts/trash/spam) используем type.
  // Для 'other' используем строковый id чтобы каждая папка была уникальной.
  const key      = (f.type && f.type !== 'other') ? (f.key || f.type) : ('folder_' + (f.id || f.name));
  const folderId = f.id  || null;
  const sysMeta  = SYS_MAP[f.type] || SYS_MAP[f.key] || { ic: 'mail' };
  const name     = f.display_name || f.name || f.key || key;
  const ic       = sysMeta.ic || 'mail';
  const un    = f.unread_count || unreadIn(acc.id, f.type || key);
  const total = f.total_count  || 0;
  const isInbox = (f.type === 'inbox');
  const badge = isInbox ? un : total;
  const sel = isSel('sys', acc.id, key) ? ' sel' : '';
  const accent = accColor(acc);
  const fidAttr = folderId != null ? ' data-folder-id="' + folderId + '"' : '';

  let badgeHTML = '';
  if (isInbox) {
    if (un)    badgeHTML += '<span class="tn-count tn-count-new is-hidable" style="background:' + accent + '">' + un + '</span>';
    if (total) badgeHTML += '<span class="tn-count tn-count-total is-hidable">' + total + '</span>';
  } else {
    if (badge) badgeHTML = '<span class="tn-count tn-count-total">' + badge + '</span>';
  }

  // Карандаш на узле Inbox — редактор политики правила по умолчанию (is_default):
  // фильтр у него фиксирован, редактируется только офлайн-хранение и автосохранение вложений.
  const policyBtn = isInbox
    ? '<span class="tn-hover"><button class="tn-hbtn" data-act="edit-inbox-policy" data-acc="' + acc.id + '" title="Inbox storage policy">' + icon('pen', 11) + '</button></span>'
    : '';

  return '<div class="tnode fld' + sel + '" data-kind="sys" data-acc="' + acc.id + '" data-f="' + esc(key) + '"' + fidAttr + ' title="' + esc(name) + ' · ' + esc(acc.email) + '">'
    + icon(ic, 13)
    + '<span class="tn-label' + (un ? ' tn-new' : '') + '">' + esc(name) + '</span>'
    + (_syncingFolders[folderId] ? '<span class="tn-spin"></span>' : '')
    + badgeHTML
    + policyBtn
    + '</div>';
}

/* Узел умной папки. Цвет — по индексу PALETTE (совпадает со swatch-палитрой редактора). */
function filterRowHTML(acc, rule) {
  const sel = isSel('filter', acc.id, rule.id) ? ' sel' : '';
  const c = PALETTE[(parseInt(rule.color) || 0) % PALETTE.length];
  return '<div class="tnode flt' + sel + '" data-kind="filter" data-acc="' + acc.id + '" data-rid="' + rule.id + '" title="Smart folder: ' + esc(rule.name) + '">'
    + '<span class="flt-ic" style="color:' + c + '">' + icon('funnel', 10) + '</span>'
    + '<span class="tn-label">' + esc(rule.name) + '</span>'
    + '<span class="flt-badge">' + (rule.match === 'all' ? 'ALL' : 'ANY') + '</span>'
    + '<span class="tn-hover">'
    +   '<button class="tn-hbtn" data-act="edit-filter" data-acc="' + acc.id + '" data-rid="' + rule.id + '" title="Edit smart folder">' + icon('pen', 10) + '</button>'
    + '</span>'
    + '</div>';
}

function renderTree() {
  const tree = $('#tree');
  let h = '';

  /* агрегированный узел «Все входящие» */
  const unAll = unreadAll();
  h += '<div class="tnode all' + (isSel('all') ? ' sel' : '') + '" data-kind="all" title="All inboxes of all accounts">'
    + icon('inboxes', 14)
    + '<span class="tn-label">All Inboxes</span>'
    + (unAll ? '<span class="tn-count">' + unAll + '</span>' : '')
    + '</div>';

  DB.accounts.forEach(acc => {
    const un = unreadAcc(acc.id);
    const accent = accColor(acc);
    /* узел ящика */
    h += '<div class="tnode acc' + (isSel('sys', acc.id, 'inbox') ? '' : '') + '" data-kind="acc" data-acc="' + acc.id + '" title="' + esc(acc.email) + '">'
      + '<button class="chev' + (acc.collapsed ? ' closed' : '') + '" data-act="toggle" data-acc="' + acc.id + '" title="Collapse / expand">' + icon('chevD', 11) + '</button>'
      + '<span class="tn-dot" style="background:' + accent + '"></span>'
      + '<span class="tn-main"><span class="tn-name">' + esc(acc.email) + '</span>'
      + (un ? '<span class="tn-count tn-count-new is-hidable" style="background:' + accent + '">' + un + '</span>' : '<span class="tn-count is-hidable"></span>')
      + '<span class="tn-hover">'
      + (dispEnabled(acc.id)
          ? '<button class="tn-hbtn tn-hbtn-disp" data-act="dispatcher" data-acc="' + acc.id + '" title="Message dispatcher">'
            + icon('dl', 11)
            + (dispPending(acc.id) ? '<span class="tn-dbadge">' + dispPending(acc.id) + '</span>' : '')
            + '</button>'
          : '')
      + '</span>'
      + '</div>';

    if (acc.collapsed) return;

    /* системные папки с сервера */
    const foldersToRender = (acc._folders && acc._folders.length) ? acc._folders : [];

    if (!foldersToRender.length) {
      // Папки ещё не синхронизированы — показываем онбординг
      h += '<div class="tnode-onboard" data-acc="' + acc.id + '">'
        + icon('info', 11)
        + '<span>Click "Initialize" in the account settings</span>'
        + '</div>';
    } else {
      foldersToRender.forEach(f => { h += folderRowHTML(acc, f); });
    }

    /* умные папки: правила ящика, кроме правила по умолчанию Inbox */
    const rules = (acc._rules || []).filter(r => !r.is_default);
    h += '<div class="tree-cap">' + icon('funnel', 10) + '<span>Smart folders</span>'
      + '<button class="tn-hbtn" data-act="add-filter" data-acc="' + acc.id + '" title="New smart folder">' + icon('plus', 11) + '</button>'
      + '</div>';
    rules.forEach(r => { h += filterRowHTML(acc, r); });
  });

  tree.innerHTML = h;
}

function bindTree() {
  $('#tree').addEventListener('click', e => {
    const actBtn = e.target.closest('[data-act]');
    if (actBtn) {
      e.stopPropagation();
      const acc = accById(actBtn.dataset.acc);
      if (actBtn.dataset.act === 'toggle') { acc.collapsed = !acc.collapsed; save(); renderTree(); return; }
      if (actBtn.dataset.act === 'dispatcher') { if (window.MailDispatcher) window.MailDispatcher.open(acc.id); return; }
      if (actBtn.dataset.act === 'add-filter') { openFilterModal(acc.id, null); return; }
      if (actBtn.dataset.act === 'edit-filter') { openFilterModal(acc.id, actBtn.dataset.rid); return; }
      if (actBtn.dataset.act === 'edit-inbox-policy') {
        const def = (acc._rules || []).find(r => r.is_default);
        if (def) openFilterModal(acc.id, def.id);
        return;
      }
    }
    const node = e.target.closest('.tnode');
    if (!node) return;
    const kind = node.dataset.kind;
    if (kind === 'all') setView({ t: 'all' });
    else if (kind === 'acc') {
      // Клик по ящику — открываем его Inbox
      const acc   = accById(node.dataset.acc);
      const inbox = acc && acc._folders && acc._folders.find(f => f.type === 'inbox');
      setView({ t: 'sys', acc: node.dataset.acc, f: 'inbox', folderId: inbox ? inbox.id : null });
    }
    else if (kind === 'sys') {
      const folderId = node.dataset.folderId ? parseInt(node.dataset.folderId) : null;
      setView({ t: 'sys', acc: node.dataset.acc, f: node.dataset.f, folderId });
    }
    else if (kind === 'filter') setView({ t: 'filter', acc: node.dataset.acc, ruleId: node.dataset.rid });
  });
}

/* ═══ Редактор умной папки / политики Inbox ═══════════════════
   Одна модалка обслуживает три случая (все через rules_save):
     • правило по умолчанию (is_default, узел Inbox) — фильтр фиксирован,
       правится только политика хранения;
     • существующее правило — фильтр + политика;
     • новое правило — фильтр + политика.
   Фильтр: name/color/match/conds. Политика: keep_offline /
   save_attachments / attachments_max_bytes. */
function openFilterModal(accId, ruleId) {
  const acc = accById(accId);
  if (!acc) return;
  const src = ruleId != null
    ? (acc._rules || []).find(r => parseInt(r.id) === parseInt(ruleId))
    : null;
  const isDefault = !!(src && src.is_default);
  const st = src
    ? JSON.parse(JSON.stringify(src))
    : { id: null, name: '', color: (acc._rules || []).length % PALETTE.length, match: 'any',
        conds: [{ f: 'subj', op: 'has', v: '' }],
        keep_offline: 'all', save_attachments: false, attachments_max_bytes: 0 };
  st.conds = (st.conds && st.conds.length) ? st.conds : [{ f: 'subj', op: 'has', v: '' }];
  st.save_attachments = !!st.save_attachments;

  const title = isDefault ? 'Inbox storage policy' : (src ? 'Edit smart folder' : 'New smart folder');

  const ov = makeOverlay(
    '<div class="ovl"><div class="dlg1 dlg-filter">'
    + '<div class="dlg-head"><span class="dlg-title">' + icon('funnel', 13) + esc(title)
    +   '<span class="chip">' + esc(acc.email) + '</span></span>'
    +   '<button class="lbtn dlg-x" data-fact="close" title="Close (Esc)">' + icon('x', 13) + '</button></div>'
    + '<div class="dlg-body">'
    +   (isDefault
          ? '<div class="flt-hint">This rule matches all incoming mail of the mailbox. Its filter is fixed — only the storage policy below can be changed.</div>'
          : '<div class="f-row"><span class="f-lbl">Name</span><input id="flt-name" class="finp" placeholder="e.g. Customers" value="' + esc(st.name) + '"></div>'
            + '<div class="f-row"><span class="f-lbl">Color</span><span class="flt-colors" id="flt-colors">'
            +   PALETTE.map((c, i) => '<button class="sw sw-' + i + (i === st.color ? ' on' : '') + '" data-c="' + i + '"></button>').join('')
            + '</span></div>'
            + '<div class="f-row"><span class="f-lbl">Conditions</span><span class="seg" id="flt-match">'
            +   '<button data-m="all"' + (st.match === 'all' ? ' class="on"' : '') + '>All (AND)</button>'
            +   '<button data-m="any"' + (st.match === 'any' ? ' class="on"' : '') + '>Any (OR)</button>'
            + '</span></div>'
            + '<div id="flt-conds"></div>'
            + '<button class="cond-add" data-fact="add-cond">' + icon('plus', 11) + 'Add condition</button>'
            + '<div class="flt-hint' + (acc.offline_mode ? ' hidden' : '') + '" id="flt-body-hint">Body conditions match only when “Offline mode” is on for this mailbox — otherwise the body is never fetched.</div>'
      )
    +   '<div class="flt-sec">Storage policy</div>'
    +   '<div class="f-row"><span class="f-lbl">Keep offline</span><span class="selwrap"><select id="flt-keep">'
    +     Object.keys(KEEP_OFFLINE).map(k => '<option value="' + k + '"' + (st.keep_offline === k ? ' selected' : '') + '>' + KEEP_OFFLINE[k] + '</option>').join('')
    +   '</select></span></div>'
    +   '<div class="flt-hint' + (st.keep_offline === 'none' ? '' : ' hidden') + '" id="flt-search-hint">With “Headers &amp; meta only” the body is not kept — full-text search by body is unavailable for this folder.</div>'
    +   '<div class="f-row"><span class="f-lbl"></span><label class="ck"><input type="checkbox" id="flt-save"' + (st.save_attachments ? ' checked' : '') + '><span class="ct">Save attachments automatically</span></label></div>'
    +   '<div class="f-row' + (st.save_attachments ? '' : ' hidden') + '" id="flt-max-row"><span class="f-lbl">Max size</span><input id="flt-max" class="finp" type="number" min="0" placeholder="MB (0 = no limit)" value="' + (st.attachments_max_bytes ? Math.round(st.attachments_max_bytes / 1048576) : '') + '"></div>'
    +   '<div class="flt-hint">Attachments are saved automatically only for messages picked by this rule — trust is set per folder, not per mailbox.</div>'
    + '</div>'
    + '<div class="dlg-foot">'
    +   (src && !isDefault ? '<button class="btn btn-danger" data-fact="del">' + icon('trash', 12) + 'Delete</button>' : '')
    +   (src && !isDefault ? '<button class="btn btn-ghost" data-fact="rescan">' + icon('refresh', 12) + 'Re-scan</button>' : '')
    +   '<span class="sp"></span>'
    +   '<button class="btn btn-ghost" data-fact="close">Cancel</button>'
    +   '<button class="btn btn-acc" data-fact="save">' + icon('check', 12) + (src ? 'Save' : 'Create') + '</button>'
    + '</div></div></div>');

  const fieldOpts = sel => COND_FIELDS.map(f => '<option value="' + f.v + '"' + (f.v === sel ? ' selected' : '') + '>' + f.n + '</option>').join('');
  const opOpts = (fv, sel) => {
    const fd = COND_FIELDS.find(f => f.v === fv);
    return fd.ops.map(o => '<option value="' + o + '"' + (o === sel ? ' selected' : '') + '>' + COND_OPS[o] + '</option>').join('');
  };
  const valSlot = c => {
    if (c.f === 'att') return '<span class="selwrap c-val"><select class="c-v">'
      + '<option value="есть"' + (c.v !== 'нет' ? ' selected' : '') + '>has</option>'
      + '<option value="нет"' + (c.v === 'нет' ? ' selected' : '') + '>none</option></select></span>';
    if (c.f === 'prio') return '<span class="selwrap c-val"><select class="c-v">'
      + '<option value="high"' + (c.v === 'high' ? ' selected' : '') + '>high</option>'
      + '<option value="norm"' + (c.v === 'norm' ? ' selected' : '') + '>normal</option>'
      + '<option value="low"' + (c.v === 'low' ? ' selected' : '') + '>low</option></select></span>';
    return '<input class="finp c-val c-v" placeholder="value…" value="' + esc(c.v) + '" spellcheck="false">';
  };

  function renderConds() {
    if (isDefault) return;
    const box = $('#flt-conds', ov);
    box.innerHTML = st.conds.map((c, i) =>
      '<div class="cond" data-i="' + i + '">'
      + '<span class="selwrap"><select class="c-f">' + fieldOpts(c.f) + '</select></span>'
      + '<span class="selwrap c-op"><select class="c-o">' + opOpts(c.f, c.op) + '</select></span>'
      + valSlot(c)
      + '<button class="cond-x" data-rm="' + i + '" title="Remove condition">' + icon('x', 11) + '</button>'
      + '</div>').join('');
  }
  function syncPolicy() {
    const maxRow  = $('#flt-max-row', ov);
    const noBody  = $('#flt-search-hint', ov);
    if (maxRow) maxRow.classList.toggle('hidden', !st.save_attachments);
    if (noBody) noBody.classList.toggle('hidden', st.keep_offline !== 'none');
  }
  const liveConds = () => st.conds.filter(c => c.f === 'att' || String(c.v || '').trim() !== '');

  ov.addEventListener('change', e => {
    const row = e.target.closest('.cond');
    if (row) {
      const c = st.conds[+row.dataset.i];
      if (e.target.classList.contains('c-f')) {
        c.f = e.target.value;
        c.op = COND_FIELDS.find(f => f.v === c.f).ops[0];
        c.v = c.f === 'att' ? 'есть' : (c.f === 'prio' ? 'high' : '');
        renderConds();
      } else if (e.target.classList.contains('c-o')) c.op = e.target.value;
      else if (e.target.classList.contains('c-v')) c.v = e.target.value;
    }
    if (e.target.id === 'flt-keep') { st.keep_offline = e.target.value; syncPolicy(); }
    if (e.target.id === 'flt-save') { st.save_attachments = e.target.checked; syncPolicy(); }
  });
  ov.addEventListener('input', e => {
    if (e.target.id === 'flt-name') st.name = e.target.value;
    if (e.target.classList.contains('c-v')) {
      const row = e.target.closest('.cond');
      if (row) st.conds[+row.dataset.i].v = e.target.value;
    }
  });
  ov.addEventListener('click', e => {
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      if (st.conds.length > 1) { st.conds.splice(+rm.dataset.rm, 1); renderConds(); }
      else toast('At least one condition is required', { ic: 'funnel', type: 'err' });
      return;
    }
    const sw = e.target.closest('.sw');
    if (sw) { st.color = +sw.dataset.c; $$('.sw', ov).forEach(x => x.classList.toggle('on', x === sw)); return; }
    const mb = e.target.closest('#flt-match button');
    if (mb) { st.match = mb.dataset.m; $$('#flt-match button', ov).forEach(x => x.classList.toggle('on', x === mb)); return; }

    const b = e.target.closest('[data-fact]');
    if (!b) return;
    const act = b.dataset.fact;
    if (act === 'close') closeOverlay();
    else if (act === 'add-cond') { st.conds.push({ f: 'from', op: 'has', v: '' }); renderConds(); }
    else if (act === 'del') saveRule(acc, st, null);
    else if (act === 'rescan') rescanRule(acc, b);
    else if (act === 'save') {
      if (!isDefault) {
        const conds = liveConds();
        if (!conds.length) { toast('Add at least one condition', { ic: 'funnel', type: 'err' }); return; }
        st._conds = conds;
      }
      saveRule(acc, st, b);
    }
  });

  renderConds();
  syncPolicy();
  setTimeout(() => { const n = $('#flt-name', ov); if (n && !src) n.focus(); }, 30);
}

/* Сохранение (mode=null) или удаление правила умной папки; после — обновление дерева и списка. */
async function saveRule(acc, st, btn) {
  const isDefault = !!st.is_default;
  try {
    if (btn === null) {
      const r = await AgentMail.post({ metod: 'rules_delete', account_id: acc.id, rule_id: st.id });
      if (!r?.data?.success) { toast('Delete error: ' + (r?.data?.error || 'unknown error'), { ic: 'ban', type: 'err' }); return; }
      closeOverlay();
      toast('Smart folder deleted', { ic: 'trash' });
      const viewing = ui.view.t === 'filter' && parseInt(ui.view.ruleId) === parseInt(st.id);
      await loadFolders();
      if (viewing) {
        const inbox = (acc._folders || []).find(f => f.type === 'inbox');
        setView({ t: 'sys', acc: acc.id, f: 'inbox', folderId: inbox ? inbox.id : null });
      } else renderTree();
      return;
    }

    const p = { metod: 'rules_save', account_id: acc.id };
    if (st.id != null) p.rule_id = st.id;
    if (!isDefault) {
      p.name  = (st.name || '').trim() || 'Untitled folder';
      p.match = st.match;
      p.conds = st._conds || [];
    }
    p.keep_offline = st.keep_offline;
    p.save_attachments = st.save_attachments ? 1 : 0;
    p.attachments_max_bytes = st.save_attachments
      ? Math.max(0, parseInt($('#flt-max', overlay)?.value) || 0) * 1048576 : 0;

    if (btn) btn.disabled = true;
    const r = await AgentMail.post(p);
    if (!r?.data?.success) {
      if (btn) btn.disabled = false;
      toast('Save error: ' + (r?.data?.error || 'unknown error'), { ic: 'ban', type: 'err' });
      return;
    }
    closeOverlay();
    toast(isDefault ? 'Inbox policy saved' : ('Smart folder «' + p.name + '» saved'), { ic: 'funnel', type: 'ok' });
    const viewing = ui.view.t === 'filter' && parseInt(ui.view.acc) === parseInt(acc.id);
    await loadFolders();
    if (viewing) loadList(true); else renderTree();
  } catch (e) {
    console.error('[NexusMail] saveRule:', e);
    if (btn) btn.disabled = false;
    toast('Request failed', { ic: 'ban', type: 'err' });
  }
}

/* Re-scan: пересчитывает rule_id у писем, уже принятых в INBOX (правило могли создать после приёма).
   Это операция воркера по ящику (сканирует INBOX-папки); сохранённый raw не удаляется. */
async function rescanRule(acc, btn) {
  if (btn) btn.disabled = true;
  try {
    const r = await AgentMail.post({ metod: 'rules_rescan', account_id: acc.id });
    if (!r?.data?.success) {
      if (btn) btn.disabled = false;
      toast('Re-scan error: ' + (r?.data?.error || 'unknown error'), { ic: 'ban', type: 'err' });
      return;
    }
    closeOverlay();
    toast('Re-scan: ' + (r.data.scanned || 0) + ' scanned, ' + (r.data.changed || 0) + ' moved', { ic: 'refresh', type: 'ok' });
    const viewing = ui.view.t === 'filter';
    await loadFolders();
    if (viewing) loadList(true); else renderTree();
  } catch (e) {
    console.error('[NexusMail] rescanRule:', e);
    if (btn) btn.disabled = false;
    toast('Request failed', { ic: 'ban', type: 'err' });
  }
}

function setView(v) {
  ui.view = v;
  ui.q = ''; $('#search').value = '';
  ui.scope = 'folder';
  ui.sel.clear();

  // Сброс открытого письма
  ui.open = null;

  // Рендерим сразу (список будет пустой или со старыми данными)
  renderAll();

  // Письма системной папки и умной папки грузим с сервера (с пагинацией)
  if ((v.t === 'sys' && v.folderId) || v.t === 'filter') loadList(true);
  // Для 'all' работаем с локальными данными
}

/* доп. иконки для второй половины приложения */
ICONS.sort = '<path d="m21 16-4 4-4-4"/><path d="M17 20V4"/><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/>';
ICONS.restore = '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>';

/* ═══ РЕНДЕР: шапка списка ═══════════════════════════════════ */
function renderListHead() {
  const meta = viewMeta();
  const list = viewMsgs();
  viewIds = list.map(m => m.id);

  // Для системных папок берём unread_count с сервера (точный, не ограничен 50 письмами)
  let un;
  if (meta.sys && ui.view.folderId) {
    const acc = meta.acc;
    const folder = acc && acc._folders && acc._folders.find(f => parseInt(f.id) === parseInt(ui.view.folderId));
    un = folder ? (folder.unread_count || list.filter(m => !m.read).length) : list.filter(m => !m.read).length;
  } else {
    un = list.filter(m => !m.read).length;
  }
  const head = $('#list-head');
  let h = '';

  const allChecked = list.length > 0 && ui.sel.size === list.length;
  h += '<span class="lh-check" title="Select all"><label class="ck"><input type="checkbox" id="lh-ckall"' + (allChecked ? ' checked' : '') + '></label></span>';

  if (ui.sel.size === 0) {
    let sub;
    if (ui.q) {
      const found = pageState.total || list.length;
      sub = 'found: ' + found + ' ' + plural(found, 'message', 'messages', 'messages') + ' · Esc — reset';
    }
    else {
      sub = list.length + ' ' + plural(list.length, 'message', 'messages', 'messages');
      if (un) sub += ' · ' + un + ' ' + plural(un, 'new', 'new', 'new');
    }
    h += '<div class="lh-titles"><span class="lh-title">' + icon(meta.icon, 12) + esc(meta.title) + '</span>'
      + '<span class="lh-sub">' + sub + '</span></div>'
      + '<div class="lh-act">'
      + (ui.q ? '<div class="lh-scope">'
          + '<button type="button" class="scp' + (ui.scope === 'folder' ? ' on' : '') + '" data-lact="scope-folder" title="Search the current folder">This folder</button>'
          + '<button type="button" class="scp' + (ui.scope === 'all' ? ' on' : '') + '" data-lact="scope-all" title="Search all mailboxes">All mailboxes</button>'
          + '</div>' : '')
      + (un && !ui.q ? '<button class="lbtn" data-lact="read-all" title="Mark all as read">' + icon('checkCheck', 13) + '</button>' : '')
      + '<button class="lbtn' + (ui.sort === 'unread' ? ' on' : '') + '" data-lact="sort" title="Sort: ' + (ui.sort === 'unread' ? 'unread first' : 'by date') + '">' + icon('sort', 12) + '</button>'
      + (meta.sys === 'trash' && list.length ? '<span class="lh-sep"></span><button class="lbtn danger" data-lact="clear" title="Empty &quot;Trash&quot;">' + icon('ban', 12) + '</button>' : '')
      + (meta.sys === 'spam' && list.length ? '<span class="lh-sep"></span><button class="lbtn danger" data-lact="clear" title="Empty &quot;Spam&quot;">' + icon('ban', 12) + '</button>' : '')
      + '</div>';
  } else {
    h += '<div class="lh-titles"><span class="lh-bulk-tx">Selected: ' + ui.sel.size + '</span></div>'
      + '<div class="lh-act">'
      + '<button class="lbtn" data-bact="read" title="Mark as read">' + icon('mailOpen', 13) + '</button>'
      + '<button class="lbtn" data-bact="star" title="Star">' + icon('star', 13) + '</button>'
      + '<button class="lbtn" data-bact="spam" title="Mark as spam">' + icon('spam', 13) + '</button>'
      + '<button class="lbtn danger" data-bact="del" title="Delete selected">' + icon('trash', 13) + '</button>'
      + '<span class="lh-sep"></span>'
      + '<button class="lbtn" data-bact="clear" title="Clear selection">' + icon('x', 12) + '</button>'
      + '</div>';
  }
  head.innerHTML = h;
}

/* ═══ РЕНДЕР: список писем ═══════════════════════════════════ */
const EXT_MAP = {
  pdf: 'ext-pdf', xls: 'ext-xls', xlsx: 'ext-xls', csv: 'ext-xls',
  png: 'ext-img', jpg: 'ext-img', jpeg: 'ext-img', gif: 'ext-img', svg: 'ext-img', webp: 'ext-img',
  zip: 'ext-zip', rar: 'ext-zip', '7z': 'ext-zip', tar: 'ext-zip',
  doc: 'ext-doc', docx: 'ext-doc', txt: 'ext-doc', md: 'ext-doc',
  fig: 'ext-fig', sketch: 'ext-fig'
};
const extOf = n => EXT_MAP[(n.split('.').pop() || '').toLowerCase()] || 'ext-gen';

function dayLabel(ts) {
  const t0 = startOfToday();
  if (ts >= t0) return 'TODAY';
  if (ts >= t0 - DAY) return 'YESTERDAY';
  const d = new Date(ts);
  return (d.getDate() + ' ' + MN[d.getMonth()] + (d.getFullYear() !== new Date().getFullYear() ? ' ' + d.getFullYear() : '')).toUpperCase();
}

/* Подпись папки/ящика в строке результата поиска */
function _fldTagText(msg) {
  const fname = msg.folderName || (SYS_MAP[msg.folder] || {}).name || msg.folder || '';
  if (ui.scope === 'all') {
    const a = accById(msg.acc);
    return ((a && a.email) ? a.email : '') + (fname ? ' · ' + fname : '');
  }
  return fname;
}

function rowHTML(msg) {
  const cls = ['msg'];
  if (!msg.read) cls.push('unread');
  if (msg.id === ui.open) cls.push('open');
  if (ui.sel.has(msg.id)) cls.push('selrow');

  let fromHTML;
  if (msg.folder === 'drafts') fromHTML = '<span class="mfrom draft">Draft</span>';
  else if (msg.folder === 'sent') fromHTML = '<span class="mfrom"><span class="to-lbl">To:</span> ' + esc(msg.to.map(displayOf).join(', ') || '—') + '</span>';
  else fromHTML = '<span class="mfrom">' + esc(displayOf(msg.from)) + '</span>';

  const preview = (msg.html ? stripHtml(msg.body || '') : (msg.body || ''))
    .replace(/\s+/g, ' ').trim()
    // Обрезаем цитату ответа — всё после маркеров цитирования
    .replace(/\s*[—–-]\s*\d{1,2}\s+[а-яёa-z]/i, '').slice(0, 110);
  const flag = msg.prio === 'high' ? '<span class="flgp" title="Important">' + icon('flag', 10) + '</span>' : '';
  const realAtt = msg.att.filter(a => !a.inline);
  const at = realAtt.length ? '<span title="' + realAtt.length + ' ' + plural(realAtt.length, 'attachment', 'attachments', 'attachments') + '">' + icon('clip', 10) + '</span>' : '';
  const st = msg.star ? '<span class="fstar">' + icon('star', 10) + '</span>' : '';
  const fldTag = ui.q ? '<span class="fld-tag">' + esc(_fldTagText(msg)) + '</span>' : '';

  return '<div class="' + cls.join(' ') + '" data-id="' + msg.id + '" role="listitem">'
    + '<span class="udot"></span>'
    + '<label class="ck"><input type="checkbox" class="row-ck"' + (ui.sel.has(msg.id) ? ' checked' : '') + '></label>'
    + '<div class="mm">'
    +   '<div class="m1">' + fromHTML + fldTag + '<span class="mtime">' + fmtListTime(msg.ts) + '</span></div>'
    +   '<div class="m2">' + flag + '<span class="msubj">' + esc(msg.subj || '(no subject)') + '</span>'
    +   '<span class="mprev">— ' + esc(preview) + '</span>'
    +   '<span class="mic">' + at + st + '</span></div>'
    + '</div>'
    + '<span class="mhover">'
    +   '<button class="hbtn" data-hact="reply" title="Reply">' + icon('reply', 11) + '</button>'
    +   '<button class="hbtn' + (msg.star ? ' warned' : '') + '" data-hact="star" title="' + (msg.star ? 'Unstar' : 'Star') + '">' + icon('star', 11) + '</button>'
    +   '<button class="hbtn" data-hact="read" title="' + (msg.read ? 'Mark as unread' : 'Mark as read') + '">' + icon(msg.read ? 'mail' : 'mailOpen', 11) + '</button>'
    +   '<button class="hbtn danger" data-hact="del" title="' + (msg.folder === 'trash' ? 'Delete permanently' : 'Move to Trash') + '">' + icon('trash', 11) + '</button>'
    + '</span>'
    + '</div>';
}

function renderList() {
  const box = $('#maillist');
  const list = viewMsgs();

  if (!list.length) {
    if (pageState.loading && _listPaged()) {
      box.innerHTML = '<div class="list-empty"><span class="mm-spin"></span><span class="le-t">Loading…</span></div>';
      return;
    }
    box.innerHTML = '<div class="list-empty"><span class="le-ic">' + icon(ui.q ? 'search' : 'inbox', 22) + '</span>'
      + '<span class="le-t">' + (ui.q ? 'Nothing found' : 'Folder is empty') + '</span>'
      + '<span class="le-s">' + (ui.q ? 'No messages for "' + esc(ui.q) + '". Try a different query.' : 'Messages will appear here when they arrive in this folder.') + '</span></div>';
    return;
  }

  let h = '', lastGroup = null;
  list.forEach(msg => {
    const g = dayLabel(msg.ts);
    if (g !== lastGroup) { h += '<div class="dgroup">' + g + '</div>'; lastGroup = g; }
    h += rowHTML(msg);
  });

  /* футер пагинации: «Load more» и счётчик */
  if (_hasMore() || (pageState.loading && _listPaged())) {
    h += '<div class="msgs-more">'
      + (pageState.loading
          ? '<span class="mm-spin"></span><span class="mm-tx">Loading…</span>'
          : '<button type="button" class="mm-load">Load more</button>')
      + (pageState.total ? '<span class="mm-total">' + list.length + ' / ' + pageState.total + '</span>' : '')
      + '</div>';
  }
  box.innerHTML = h;
}

function bindList() {
  const box = $('#maillist');

  box.addEventListener('click', e => {
    if (e.target.closest('.mm-load')) { loadList(false); return; }
    const hb = e.target.closest('.hbtn');
    if (hb) {
      e.stopPropagation();
      const row = hb.closest('.msg');
      const msg = msgById(parseInt(row.dataset.id, 10));
      if (!msg) return;
      const act = hb.dataset.hact;
      if (act === 'del') doDelete([msg.id]);
      else if (act === 'star') toggleStar(msg);
      else if (act === 'read') toggleRead(msg);
      else if (act === 'reply') { openMsg(msg.id); openCompose({ replyTo: msg }); }
      return;
    }
    if (e.target.closest('.ck')) return;
    const row = e.target.closest('.msg');
    if (!row) return;
    const id = parseInt(row.dataset.id, 10);
    if (e.ctrlKey || e.metaKey) {
      ui.sel.has(id) ? ui.sel.delete(id) : ui.sel.add(id);
      renderListHead(); renderList();
      return;
    }
    if (msgById(id).folder === 'drafts') { editDraft(msgById(id)); return; }
    openMsg(id);
  });

  box.addEventListener('change', e => {
    if (!e.target.classList.contains('row-ck')) return;
    const row = e.target.closest('.msg');
    const id = parseInt(row.dataset.id, 10);
    e.target.checked ? ui.sel.add(id) : ui.sel.delete(id);
    renderListHead(); renderList();
  });

  $('#list-head').addEventListener('click', e => {
    const b = e.target.closest('[data-lact],[data-bact]');
    if (!b) return;
    const la = b.dataset.lact, ba = b.dataset.bact;
    if (la === 'sort') { ui.sort = ui.sort === 'date' ? 'unread' : 'date'; renderListHead(); renderList(); }
    else if (la === 'scope-folder') { setScope('folder'); }
    else if (la === 'scope-all') { setScope('all'); }
    else if (la === 'read-all') {
      // Серверный mark_all_read для папки либо mark_read для каждого письма списка
      markReadMany(viewMsgs().map(m => m.id))
        .then(() => {
          renderAll();
          toast('All messages marked as read', { ic: 'checkCheck', type: 'ok' });
        })
        .catch(e => {
          console.error('[NexusMail] read-all:', e);
          toast('Could not mark messages as read', { ic: 'ban', type: 'err' });
        });
    }
    else if (la === 'clear') clearFolder();
    else if (ba === 'clear') { ui.sel.clear(); renderListHead(); renderList(); }
    else if (ba === 'read') {
      const ids = Array.from(ui.sel);
      markReadMany(ids)
        .then(() => { ui.sel.clear(); renderAll(); toast('Marked as read: ' + ids.length, { ic: 'mailOpen', type: 'ok' }); })
        .catch(e => { console.error('[NexusMail] bulk read:', e); toast('Could not mark messages as read', { ic: 'ban', type: 'err' }); });
    }
    else if (ba === 'star') {
      const ids = Array.from(ui.sel);
      starMany(ids)
        .then(() => { renderList(); renderRead(); toast('Starred: ' + ids.length, { ic: 'star', type: 'ok' }); })
        .catch(e => { console.error('[NexusMail] bulk star:', e); toast('Could not star the messages', { ic: 'ban', type: 'err' }); });
    }
    else if (ba === 'spam') {
      moveMany(Array.from(ui.sel), 'spam')
        .then(() => { ui.sel.clear(); renderAll(); toast('Messages moved to spam', { ic: 'spam', type: 'ok' }); })
        .catch(e => { console.error('[NexusMail] bulk spam:', e); toast('Could not move the messages', { ic: 'ban', type: 'err' }); });
    }
    else if (ba === 'del') doDelete(Array.from(ui.sel));
  });

  $('#list-head').addEventListener('change', e => {
    if (e.target.id !== 'lh-ckall') return;
    if (e.target.checked) viewIds.forEach(id => ui.sel.add(id));
    else ui.sel.clear();
    renderListHead(); renderList();
  });

  /* автоподгрузка следующей страницы при прокрутке к низу */
  let scrollLock = false;
  box.addEventListener('scroll', () => {
    if (scrollLock || pageState.loading || !_listPaged()) return;
    if (box.scrollTop + box.clientHeight < box.scrollHeight - 140) return;
    if (pageState.page >= pageState.totalPages) return;
    scrollLock = true;
    loadList(false).finally(() => { scrollLock = false; });
  });
}

async function openMsg(id) {
  let msg = msgById(id);
  if (!msg) return;
  ui.open = id;

  renderTree(); renderListHead(); renderList(); renderStatus();

  // Тело ещё не загружено — показываем скелетон и запрашиваем
  if (msg._serverId && msg.body == null) {
    const box = $('#read');
    if (box) {
      box.innerHTML = '<div class="rd-loading" style="padding:24px 20px">'
        + '<div style="height:18px;width:60%;background:var(--nm-hover,#2a2f3d);border-radius:4px;margin-bottom:12px;animation:nm-pulse 1.2s ease infinite"></div>'
        + '<div style="height:12px;width:40%;background:var(--nm-hover,#2a2f3d);border-radius:4px;margin-bottom:20px;animation:nm-pulse 1.2s ease infinite"></div>'
        + '<div style="height:10px;width:90%;background:var(--nm-hover,#2a2f3d);border-radius:4px;margin-bottom:8px;animation:nm-pulse 1.2s ease infinite"></div>'
        + '<div style="height:10px;width:75%;background:var(--nm-hover,#2a2f3d);border-radius:4px;margin-bottom:8px;animation:nm-pulse 1.2s ease infinite"></div>'
        + '<div style="height:10px;width:82%;background:var(--nm-hover,#2a2f3d);border-radius:4px;animation:nm-pulse 1.2s ease infinite"></div>'
        + '</div>';
    }
    try {
      const r = await AgentMail.post({
        metod:      'get_message',
        id:         msg._serverId,
        account_id: msg._accountId || (accById(msg.acc) ? parseInt(accById(msg.acc).id) : 0),
      });
      if (r?.data?.success) {
        const full = r.data.message;
        // Пока тело грузилось, событие mail_changed могло перезагрузить список и
        // заменить объект письма в DB.messages — пишем тело в актуальный объект,
        // иначе renderRead() возьмёт свежий (без тела) и покажет пустоту.
        msg = msgById(id) || msg;
        msg.body = full.body_html || full.body_text || '';
        msg.html = !!full.body_html && !full._body_error;
        msg.att  = (full.attachments || []).map(a => ({
          id:  parseInt(a.id) || 0,
          n:   a.original_name || a.filename || '',
          s:   Math.round((a.size || 0) / 1024),
          cid: a.content_id || '',
          inline: !!a.is_inline
        }));
        // is_inline проставляет worker (PROTOCOL §5); на всякий случай дублируем проверкой cid: в теле
        const bodyLc = String(msg.body || '').toLowerCase();
        msg.att.forEach(a => {
          if (a.inline) return;
          const c = a.cid.toLowerCase();
          a.inline = !!c && (bodyLc.indexOf('cid:' + c) !== -1 || bodyLc.indexOf('cid:' + encodeURIComponent(c).toLowerCase()) !== -1);
        });
        // Cc и Reply-To доступны только из полного письма (список их не отдаёт).
        // Нужны для «Reply all» (cc) и «Reply» (Reply-To вместо From).
        msg.cc       = (full.cc_emails || []).map(r => ({ n: r.name || '', e: r.email || '' }));
        msg._replyTo = full.reply_to || null;
        msg._bodyError = !!full._body_error;
        if (msg._bodyError) msg.body = null;   // не кэшируем «пустое» тело: при следующем открытии запросим снова
        // Тело приходит ТОЛЬКО из get_message; список его не отдаёт, а событие mail_changed
        // пересобирает объекты писем через _normalizeMsg (body=null). Держим тело отдельно
        // в _bodyCache и подставляем в _normalizeMsg — иначе предпросмотр пустеет до 2-го клика.
        if (!msg._bodyError) {
          _bodyCache.set(parseInt(id), {
            body: msg.body, html: msg.html, att: msg.att,
            cc: msg.cc, replyTo: msg._replyTo, bodyError: false,
          });
        }
        // Сервер уже пометил прочитанным и вернул актуальный счётчик
        if (!msg.read) {
          msg.read = true;
          _applyFolderUnread(msg, full._folder_unread);
        }
      }
    } catch (e) {
      console.error('[NexusMail] openMsg:', e);
    }
    renderRead();
    renderTree();
    return;
  }

  renderRead();

  // Тело уже есть — отмечаем прочитанным если нужно
  if (!msg.read && msg.folder !== 'drafts' && msg._serverId) {
    msg.read = true;
    AgentMail.post({
      metod:      'mark_read',
      id:         msg._serverId,
      account_id: msg._accountId || 0,
      is_read:    1,
    }).then(r => {
      if (r?.data?.unread_count != null) {
        _applyFolderUnread(msg, r.data.unread_count);
        renderTree();
      }
    }).catch(() => {});
    renderTree(); renderListHead(); renderList();
  }
}

/* Открыть черновик в редакторе. В списке IMAP-папки тела писем нет, поэтому сначала подгружаем его.
   Если тело загрузить не удалось — редактор НЕ открываем: иначе «Save draft» затёр бы черновик пустым текстом. */
async function editDraft(msg) {
  if (!msg) return;
  if (msg.body == null && msg._serverId) {
    try {
      const acc = accById(msg.acc);
      const r = await AgentMail.post({
        metod:      'get_message',
        id:         msg._serverId,
        account_id: msg._accountId || (acc ? parseInt(acc.id) : 0),
      });
      const full = r?.data?.message;
      if (!r?.data?.success || !full || full._body_error) throw new Error(r?.data?.error || 'body unavailable');
      msg.body = full.body_html || full.body_text || '';
      msg.html = !!full.body_html;
    } catch (e) {
      console.error('[NexusMail] editDraft:', e);
      toast('Could not load the draft from the mail server. Try again in a moment.', { ic: 'ban', type: 'err' });
      return;
    }
  }
  openCompose({ draft: msg });
}

/* ═══ РЕНДЕР: панель чтения ══════════════════════════════════ */
function quoteBody(msg) {
  const txt = stripHtml(msg.body || '').replace(/\s+\n/g, '\n').trim();
  return '\n\n— ' + fmtFull(msg.ts) + ', ' + displayOf(msg.from) + ' wrote:\n'
    + txt.split('\n').map(l => '> ' + l).join('\n');
}

function renderRead() {
  const box = $('#read');
  const msg = ui.open ? msgById(ui.open) : null;

  if (!msg) {
    box.innerHTML = '<div class="rd-empty"><span class="rde-ic">' + icon('mail', 22) + '</span>'
      + '<span class="rde-t">No message selected</span>'
      + '<span class="rde-s">Select a message from the list on the left or start a new one with C</span></div>';
    return;
  }

  const acc = accById(msg.acc);
  const folderName = (SYS_MAP[msg.folder] || {}).name || '';
  const isDraft = msg.folder === 'drafts';

  let chips = '<span class="chip">' + icon((SYS_MAP[msg.folder] || {}).ic || 'inbox', 9) + esc(folderName) + '</span>'
    + '<span class="chip">' + esc(acc ? acc.email : '') + '</span>';
  if (msg.prio === 'high') chips += '<span class="chip chip-danger" data-danger="1">' + icon('flag', 9) + 'Important</span>';

  /* инструменты */
  let tools = '';
  if (isDraft) {
    tools += '<button class="lbtn" data-ract="edit" title="Edit draft">' + icon('pen', 13) + '</button>';
    tools += '<button class="lbtn danger" data-ract="del" title="Delete draft">' + icon('trash', 13) + '</button>';
  } else {
    tools += '<button class="lbtn" data-ract="reply" title="Reply">' + icon('reply', 13) + '</button>'
      + '<button class="lbtn" data-ract="replyAll" title="Reply all">' + icon('replyAll', 13) + '</button>'
      + '<button class="lbtn" data-ract="fwd" title="Forward">' + icon('fwd', 13) + '</button>'
      + '<button class="lbtn' + (msg.star ? ' on' : '') + '" data-ract="star" title="' + (msg.star ? 'Unstar' : 'Star') + '">' + icon('star', 13) + '</button>'
      + '<button class="lbtn" data-ract="read" title="' + (msg.read ? 'Mark as unread' : 'Mark as read') + '">' + icon(msg.read ? 'mail' : 'mailOpen', 13) + '</button>'
      + '<span class="popwrap"><button class="lbtn" data-ract="move" title="Move to folder">' + icon('folderIn', 13) + '</button>'
      +   '<span class="pop hidden" id="pop-move"><span class="pop-cap">MOVE TO</span>'
      +   (msg.folder === 'trash'
            ? '<button class="pop-it" data-mv="restore">' + icon('restore', 11) + 'Restore</button>'
            : (msg.folder !== 'inbox' ? '<button class="pop-it" data-mv="inbox">' + icon('inbox', 11) + 'Inbox</button>' : ''))
      +   (msg.folder !== 'spam' && msg.folder !== 'trash' ? '<button class="pop-it" data-mv="spam">' + icon('spam', 11) + 'Spam</button>' : '')
      +   (msg.folder !== 'trash' ? '<button class="pop-it danger" data-mv="trash">' + icon('trash', 11) + 'Trash</button>' : '<button class="pop-it danger" data-mv="purge">Delete permanently</button>')
      +   '</span></span>'
      + (msg.folder !== 'spam' && msg.folder !== 'trash' ? '<button class="lbtn" data-ract="spam" title="This is spam">' + icon('spam', 13) + '</button>' : '')
      + '<button class="lbtn danger" data-ract="del" title="' + (msg.folder === 'trash' ? 'Delete permanently' : 'Move to Trash') + '">' + icon('trash', 13) + '</button>';
  }

  const toLine = msg.to.map(p => p.e === (acc ? acc.email : '') ? 'me' : displayOf(p)).join(', ')
    + (msg.cc && msg.cc.length ? ', cc: ' + msg.cc.map(displayOf).join(', ') : '');

  const files = msg.att.filter(a => !a.inline);
  const atts = files.length
    ? '<div class="rd-atts">' + files.map(a =>
        '<span class="att" data-att="' + esc(a.n) + '" data-attid="' + (parseInt(a.id) || '') + '"><span class="att-ic ' + extOf(a.n) + '">' + icon('file', 13) + '</span>'
        + '<span><span class="att-n">' + esc(a.n) + '</span><br><span class="att-s">' + fmtSize(a.s) + '</span></span>'
        + '<span class="att-dl">' + icon('dl', 12) + '</span></span>').join('') + '</div>'
    : '';

  // HTML письма никогда не вставляется в DOM приложения напрямую — только в sandbox-iframe (mountMailFrame)
  const bodyHTML = msg._bodyError
    ? '<div class="rd-errbox">'
      + '<span class="rd-err-ic">' + icon('ban', 20) + '</span>'
      + '<p class="rd-err">Message text is not available offline</p>'
      + '<button type="button" class="qr-btn" data-ract="retry-body">' + icon('restore', 12) + 'Retry</button>'
      + '</div>'
    : msg.html
    ? '<iframe id="rd-frame" class="rd-frame" title="Message body" referrerpolicy="no-referrer" '
      + 'sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"></iframe>'
    : '<p>' + esc(msg.body || '').replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';

  box.innerHTML =
    '<div class="rd-head"><div class="rd-top">'
    + '<div class="rd-subjwrap"><div class="rd-subj">' + esc(msg.subj || '(no subject)') + '</div>'
    + '<div class="rd-chips">' + chips + '</div></div>'
    + '<div class="rd-tools">' + tools + '</div>'
    + '</div></div>'
    + '<div class="rd-meta">'
    + '<div class="rmain"><div class="rm-from">' + esc(displayOf(msg.from)) + ' <span class="rm-addr">&lt;' + esc(msg.from.e) + '&gt;</span></div>'
    + '<div class="rm-to">to: ' + esc(toLine || '—') + '</div></div>'
    + '<span class="rm-date">' + fmtFull(msg.ts) + '</span>'
    + '</div>'
    + '<div class="rd-scroll"><div class="rd-body' + (msg.html && !msg._bodyError ? ' rd-body-html' : '') + '">' + bodyHTML + '</div>' + atts + '</div>'
    + (isDraft
        ? '<div class="rd-foot"><button class="qr-btn" data-ract="edit">' + icon('pen', 12) + 'Continue editing</button></div>'
        : '<div class="rd-foot"><button class="qr-btn" data-ract="reply">' + icon('reply', 12) + 'Reply</button>'
          + '<button class="qr-btn" data-ract="fwd">' + icon('fwd', 12) + 'Forward</button></div>');

  if (msg.html && !msg._bodyError) mountMailFrame(msg, box);

  /* цвет чипа «Important» */
  $$('.rd-chips .chip', box).forEach(c => {
    if (c.dataset.danger) c.style.color = 'var(--danger)';
  });
}

function bindRead() {
  $('#read').addEventListener('click', e => {
    const att = e.target.closest('.att');
    if (att) {
      const attId = parseInt(att.dataset.attid);
      if (!attId) {
        toast('This attachment is not available for download', { ic: 'ban', type: 'err' });
        return;
      }
      // Открываем папку с вложением на машине агента (WS open_folder):
      // программное скачивание из webview ненадёжно, а файл уже лежит локально.
      AgentMail.download(attId, att.dataset.att || '')
        .then(ok => { if (!ok) toast('Could not open the attachment folder', { ic: 'ban', type: 'err' }); });
      return;
    }

    const mv = e.target.closest('[data-mv]');
    if (mv) {
      const msg = msgById(ui.open);
      if (!msg) return;
      const to = mv.dataset.mv;
      hidePops();
      if (to === 'purge' || to === 'trash') { doDelete([msg.id]); return; }
      moveMessage(msg, to);   // restore | inbox | spam
      return;
    }

    const b = e.target.closest('[data-ract]');
    if (!b) return;
    const msg = msgById(ui.open);
    if (!msg) return;
    const act = b.dataset.ract;
    if (act === 'reply') openCompose({ replyTo: msg });
    else if (act === 'replyAll') openCompose({ replyTo: msg, all: true });
    else if (act === 'fwd') openCompose({ fwd: msg });
    else if (act === 'edit') editDraft(msg);
    else if (act === 'star') toggleStar(msg);
    else if (act === 'read') toggleRead(msg);
    else if (act === 'spam') moveMessage(msg, 'spam');
    else if (act === 'del') doDelete([msg.id]);
    else if (act === 'retry-body') {
      // Сбрасываем кэш тела и запрашиваем его заново через get_message
      _bodyCache.delete(parseInt(msg.id, 10));
      msg._bodyError = false;
      msg.body = null;
      msg.html = false;
      openMsg(msg.id);
    }
    else if (act === 'move') { const p = $('#pop-move'); if (p) p.classList.toggle('hidden'); }
  });

  document.addEventListener('click', e => { if (!e.target.closest('.popwrap')) hidePops(); });
}
function hidePops() { $$('.pop').forEach(p => p.classList.add('hidden')); }

/* ═══ Действия с письмами / откат ════════════════════════════ */

/* id папки заданного типа в аккаунте письма (0, если папки нет) */
function _folderIdByType(msg, type) {
  const acc = accById(msg.acc);
  const f = acc && acc._folders && acc._folders.find(x => x.type === type);
  return f ? parseInt(f.id) : 0;
}

/* Звезда: состояние берём из ответа сервера (is_starred) */
function toggleStar(msg) {
  if (!msg._serverId) return;
  AgentMail.post({ metod: 'toggle_star', id: msg._serverId, account_id: msg._accountId || 0 })
    .then(r => {
      if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('toggle_star failed');
      if (typeof r.data.is_starred !== 'undefined') msg.star = !!parseInt(r.data.is_starred);
      renderList(); renderRead();
    })
    .catch(e => { console.error('[NexusMail] toggle_star:', e); toast('Could not update the message', { ic: 'ban', type: 'err' }); });
}

/* Прочитано/непрочитано: mark_read; счётчик берём из ответа */
function toggleRead(msg) {
  if (!msg._serverId) return;
  const next = !msg.read;
  AgentMail.post({ metod: 'mark_read', id: msg._serverId, account_id: msg._accountId || 0, is_read: next ? 1 : 0 })
    .then(r => {
      if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('mark_read failed');
      msg.read = next;
      if (r.data.unread_count != null) _applyFolderUnread(msg, r.data.unread_count);
      renderTree(); renderListHead(); renderList(); renderRead();
    })
    .catch(e => { console.error('[NexusMail] mark_read:', e); toast('Could not update the message', { ic: 'ban', type: 'err' }); });
}

/* Пометить прочитанными набор писем: mark_all_read для серверной папки,
   иначе mark_read по каждому. Возвращает Promise, отклоняется при первой ошибке. */
function markReadMany(ids) {
  const targets = ids.map(id => msgById(id)).filter(m => m && m._serverId && !m.read);
  if (!targets.length) return Promise.resolve();
  const v = ui.view;
  if (v.t === 'sys' && v.folderId && targets.every(m => parseInt(m._folderId) === parseInt(v.folderId))) {
    return AgentMail.post({ metod: 'mark_all_read', folder_id: parseInt(v.folderId), account_id: parseInt(v.acc) })
      .then(r => {
        if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('mark_all_read failed');
        const acc = accById(v.acc);
        const folder = acc && acc._folders && acc._folders.find(f => parseInt(f.id) === parseInt(v.folderId));
        if (folder) folder.unread_count = 0;
        targets.forEach(m => { m.read = true; });
      });
  }
  return Promise.all(targets.map(m => AgentMail.post({ metod: 'mark_read', id: m._serverId, account_id: m._accountId || 0, is_read: 1 })
    .then(r => {
      if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('mark_read failed');
      m.read = true;
      if (r.data.unread_count != null) _applyFolderUnread(m, r.data.unread_count);
    })));
}

/* Поставить звезду набору писем: toggle_star для каждого выбранного */
function starMany(ids) {
  const targets = ids.map(id => msgById(id)).filter(m => m && m._serverId && !m.star);
  return Promise.all(targets.map(m => AgentMail.post({ metod: 'toggle_star', id: m._serverId, account_id: m._accountId || 0 })
    .then(r => {
      if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('toggle_star failed');
      m.star = typeof r.data.is_starred !== 'undefined' ? !!parseInt(r.data.is_starred) : true;
    })));
}

/* Переместить письма в системную папку (inbox/spam/archive). Папка должна существовать. */
function moveMany(ids, destType) {
  const targets = ids.map(id => msgById(id)).filter(m => m && m._serverId);
  return Promise.all(targets.map(m => {
    const destId = _folderIdByType(m, destType);
    if (!destId) return Promise.resolve();
    return AgentMail.post({ metod: 'move_message', id: m._serverId, account_id: m._accountId || 0, dest_folder_id: destId })
      .then(r => {
        if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('move_message failed');
        m.prev = m.folder;
        m.folder = destType;
        m._folderId = destId;
      });
  }));
}

/* Перемещение одного письма из панели чтения: restore (Trash→Inbox) либо move_message */
function moveMessage(msg, to) {
  if (!msg._serverId) return;
  if (to === 'restore') {
    AgentMail.post({ metod: 'restore_message', id: msg._serverId, account_id: msg._accountId || 0 })
      .then(r => {
        if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('restore_message failed');
        msg.prev = null;
        msg.folder = 'inbox';
        if (r.data.inbox_folder_id) msg._folderId = parseInt(r.data.inbox_folder_id);
        renderAll();
        toast('Message restored', { ic: 'restore', type: 'ok' });
      })
      .catch(e => { console.error('[NexusMail] restore_message:', e); toast('Could not restore the message', { ic: 'ban', type: 'err' }); });
    return;
  }
  const destId = _folderIdByType(msg, to);
  if (!destId) { toast('Folder not found', { ic: 'ban', type: 'err' }); return; }
  AgentMail.post({ metod: 'move_message', id: msg._serverId, account_id: msg._accountId || 0, dest_folder_id: destId })
    .then(r => {
      if (!(r && r.data && r.data.success)) throw (r && r.data) || new Error('move_message failed');
      msg.prev = msg.folder;
      msg.folder = to;
      msg._folderId = destId;
      renderAll();
      toast('Message moved: ' + ((SYS_MAP[to] || {}).name || to), { ic: 'check', type: 'ok' });
    })
    .catch(e => { console.error('[NexusMail] move_message:', e); toast('Could not move the message', { ic: 'ban', type: 'err' }); });
}

function doDelete(ids) {
  if (!ids.length) return;

  // Оптимистично убираем из UI сразу
  const removed = [];
  const movedToTrash = [];

  ids.forEach(id => {
    const m = msgById(id);
    if (!m) return;
    if (m._isDraft || m.folder === 'trash') {
      removed.push(m);
    } else {
      movedToTrash.push(m);
      m.prev = m.folder;
      m.folder = 'trash';
      m._folderId = null;
    }
  });

  removed.forEach(m => DB.messages.splice(DB.messages.indexOf(m), 1));
  // Окончательно удалённые письма чистим и из кэша тел (иначе id переиспользуется и тело «залипнет»)
  removed.forEach(m => _bodyCache.delete(parseInt(m.id, 10)));
  ids.forEach(id => { ui.sel.delete(id); });
  if (ids.indexOf(ui.open) !== -1) ui.open = null;

  // Обновляем счётчики в _folders оптимистично
  movedToTrash.forEach(m => {
    const acc = accById(m.acc);
    if (!acc || !acc._folders) return;
    const srcFolder = acc._folders.find(f => f.type === m.prev);
    if (srcFolder) {
      srcFolder.total_count = Math.max(0, (parseInt(srcFolder.total_count) || 0) - 1);
      if (!m.read) srcFolder.unread_count = Math.max(0, (parseInt(srcFolder.unread_count) || 0) - 1);
    }
    const trashFolder = acc._folders.find(f => f.type === 'trash');
    if (trashFolder) trashFolder.total_count = (parseInt(trashFolder.total_count) || 0) + 1;
  });

  renderAll();

  // Синхронизируем с сервером
  const apiCalls = ids.map(id => {
    const isPermanent = removed.some(m => m.id === id);
    const m = msgById(id) || removed.find(m => m.id === id);
    if (!m || !m._serverId) return Promise.resolve();
    if (m._isDraft) {
      return AgentMail.post({ metod: 'delete_draft', id: m._serverId, account_id: m._accountId || 0 })
        .then(() => {
          const acc = accById(m.acc);
          if (acc && acc._folders) {
            const df = acc._folders.find(f => f.type === 'drafts');
            if (df) df.total_count = Math.max(0, (parseInt(df.total_count) || 0) - 1);
          }
        });
    }
    return AgentMail.post({
      metod:      'delete_message',
      id:         m._serverId,
      account_id: m._accountId || 0,
      permanent:  isPermanent ? 1 : 0,
    });
  });

  Promise.all(apiCalls).then(() => {
    // После подтверждения сервера — перезагружаем счётчики папок
    loadFolders().then(() => renderTree());
  }).catch(e => console.error('[NexusMail] doDelete API:', e));

  if (removed.length) {
    toast('Deleted: ' + removed.length + ' ' + plural(removed.length, 'message', 'messages', 'messages'), { ic: 'trash' });
  } else {
    toast('Moved to Trash: ' + ids.length, {
      ic: 'trash',
      action: { label: 'Undo', fn: () => {
        ids.forEach(id => {
          const m = msgById(id);
          if (!m || m.folder !== 'trash') return;
          const acc = accById(m.acc);
          if (acc && acc._folders) {
            const tf = acc._folders.find(f => f.type === 'trash');
            if (tf) tf.total_count = Math.max(0, (parseInt(tf.total_count) || 0) - 1);
            const sf = acc._folders.find(f => f.type === m.prev);
            if (sf) sf.total_count = (parseInt(sf.total_count) || 0) + 1;
          }
          m.folder = m.prev || 'inbox';
          m.prev = null;
        });
        // Отменяем на сервере: восстанавливаем из корзины
        ids.forEach(id => {
          const m = msgById(id);
          if (m && m._serverId) {
            AgentMail.post({ metod: 'restore_message', id: m._serverId, account_id: m._accountId || 0 }).catch(() => {});
          }
        });
        renderAll();
      } }
    });
  }
}

function clearFolder() {
  const v = ui.view;
  if (v.t !== 'sys' || (v.f !== 'trash' && v.f !== 'spam')) return;
  const gone = msgsIn(v.acc, v.f);
  if (!gone.length) return;
  gone.forEach(m => DB.messages.splice(DB.messages.indexOf(m), 1));
  if (gone.some(m => m.id === ui.open)) ui.open = null;
  ui.sel.clear();
  save(); renderAll();

  // Безвозвратно удаляем на сервере
  gone.forEach(m => {
    if (!m._serverId) return;
    AgentMail.post({ metod: 'delete_message', id: m._serverId, account_id: m._accountId || 0, permanent: 1 })
      .catch(e => console.error('[NexusMail] clearFolder API:', e));
  });

  toast('Folder cleared: ' + gone.length + ' ' + plural(gone.length, 'message', 'messages', 'messages'), {
    ic: 'ban',
    action: { label: 'Undo', fn: () => { gone.forEach(m => DB.messages.push(m)); save(); renderAll(); } }
  });
}

/* ═══ Уведомления ════════════════════════════════════════════ */
function toast(text, opts) {
  opts = opts || {};
  const root = $('#toast-root');
  while (root.children.length > 3) root.firstChild.remove();
  const el = document.createElement('div');
  el.className = 'tst';
  const icCls = opts.type === 'ok' ? 'okc' : (opts.type === 'err' ? 'err' : '');
  el.innerHTML = '<span class="tst-ic ' + icCls + '">' + icon(opts.ic || 'check', 13) + '</span>'
    + '<span class="tst-tx">' + esc(text) + '</span>'
    + (opts.action ? '<button class="tst-act">' + esc(opts.action.label) + '</button>' : '');
  root.appendChild(el);
  let done = false;
  const kill = () => { if (done) return; done = true; el.classList.add('out'); setTimeout(() => el.remove(), 190); };
  if (opts.action) $('.tst-act', el).addEventListener('click', () => { opts.action.fn(); kill(); });
  setTimeout(kill, 4600);
}

/* ═══ Строка состояния ═══════════════════════════════════════ */
let lastSync = null;
function renderStatus() {
  const meta = viewMeta();
  const n = viewIds.length;
  const path = meta.acc ? meta.acc.name + ' · ' + meta.title : meta.title;
  $('#st-path').textContent = path + ' · ' + n + ' ' + plural(n, 'message', 'messages', 'messages');

  let kb = 0;
  DB.messages.forEach(m => {
    kb += (m.body || '').length / 2 / 1024 + 6;
    m.att.forEach(a => { kb += a.s; });
  });
  const mb = kb / 1024;
  const used = mb >= 1024 ? (mb / 1024).toFixed(1) + ' GB' : Math.round(mb) + ' MB';
  const pct = clamp((mb / 15360) * 100, 1, 100);
  const step = clamp(Math.round(pct / 5) * 5, 5, 100);
  $('#quota-fill').className = 'fill w' + step;
  $('#quota-txt').textContent = 'Storage: ' + used + ' of 15 GB · accounts: ' + DB.accounts.length;

  if (lastSync) $('#st-sync').textContent = 'Synced at ' + lastSync;
}

/* ═══ Модальные окна (каркас) ════════════════════════════════ */
let overlay = null;
function closeOverlay() { if (overlay) { overlay.remove(); overlay = null; } }
function makeOverlay(html) {
  closeOverlay();
  const w = document.createElement('div');
  w.innerHTML = html;
  overlay = w.firstElementChild;
  $('#overlay-root').appendChild(overlay);
  overlay.addEventListener('mousedown', e => { if (e.target === overlay) closeOverlay(); });
  return overlay;
}

function parseRcpts(s) {
  return String(s || '').split(/[;,]/).map(x => x.trim()).filter(Boolean).map(x => {
    const mm = x.match(/^(.*?)<\s*([^>]+?)\s*>$/);
    return mm ? { n: mm[1].trim(), e: mm[2].trim() } : { n: '', e: x };
  });
}

/* ═══ Редактор письма ════════════════════════════════════════ */
/* Лимиты вложений — те же, что вернёт агент (routes/mail.rs): текст совпадает дословно. */
const MAX_ATTACH_BYTES   = 25 * 1024 * 1024;
const ERR_ATTACH_TOO_BIG = 'Attachment is too large (max 25 MB)';
const ERR_ATTS_TOO_BIG   = 'Total size of attachments exceeds 25 MB';

const textToHtml = t => '<p>' + esc(t).replace(/\n{2,}/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';

function openCompose(o) {
  o = o || {};
  let fromId = (viewMeta().acc || DB.accounts[0]).id;
  let to = '', cc = '', subj = '', body = '', draftId = null, showCc = false;
  const atts = [];          // {upload_id, n, s, bytes, uploading, error}
  let attBytes = 0;         // суммарный размер вложений (для лимита 25 МБ)
  let keepUploads = false;  // при успешной отправке временные файлы не удаляем
  let sigText = '';         // текущая подпись, добавленная в тело

  if (o.draft) {
    const d = o.draft;
    fromId = d.acc;
    // draftId — числовой server ID для API (из _serverId для черновиков из БД)
    draftId = d._isDraft ? (d._serverId || null) : (d.id || null);
    to = d.to.map(p => p.n ? p.n + ' <' + p.e + '>' : p.e).join(', ');
    cc = (d.cc || []).map(p => p.n ? p.n + ' <' + p.e + '>' : p.e).join(', ');
    showCc = !!cc;
    subj = d.subj || '';
    // Для редактора используем plain text (textarea): stripHtml если тело HTML
    body = d.html ? stripHtml(d.body || '') : (d.body || '');
  } else if (o.replyTo) {
    const m = o.replyTo;
    fromId = m.acc;
    const self = (accById(m.acc) || {}).email;
    // Reply-To из заголовка письма приоритетнее From; формат "Name <email>" или просто email.
    const raw = String(m._replyTo || '').trim();
    const am = raw.match(/^\s*(.*?)\s*<([^>]+)>\s*$/);
    const primary = raw
      ? (am ? { n: am[1].replace(/^"|"$/g, '').trim(), e: am[2].trim() } : { n: '', e: raw })
      : m.from;
    const rcpts = [primary];
    if (o.all) m.to.forEach(p => { if (p.e !== self && p.e !== primary.e) rcpts.push(p); });
    to = rcpts.map(p => p.n ? p.n + ' <' + p.e + '>' : p.e).join(', ');
    if (o.all && m.cc && m.cc.length) {
      cc = m.cc.filter(p => p.e !== self && p.e !== primary.e).map(p => p.e).join(', ');
      showCc = !!cc;
    }
    subj = 'Re: ' + (m.subj || '').replace(/^Re:\s*/i, '');
    body = quoteBody(m);
  } else if (o.fwd) {
    const m = o.fwd;
    fromId = m.acc;
    subj = 'Fwd: ' + (m.subj || '').replace(/^Fwd:\s*/i, '');
    body = quoteBody(m);
  }

  const fromOpts = DB.accounts.map(a =>
    '<option value="' + a.id + '"' + (a.id === fromId ? ' selected' : '') + '>' + esc(a.name) + ' — ' + esc(a.email) + '</option>').join('');

  const ov = makeOverlay(
    '<div class="ovl"><div class="dlg1 dlg-compose">'
    + '<div class="dlg-head"><span class="dlg-title">' + icon(draftId ? 'pen' : 'mail', 13) + (draftId ? 'Draft' : 'New message') + '</span>'
    + '<button class="lbtn dlg-x" data-cact="close" title="Close (Esc)">' + icon('x', 13) + '</button></div>'
    + '<div class="dlg-body">'
    +   '<div class="f-row"><span class="f-lbl">From</span><span class="selwrap"><select id="cmp-from">' + fromOpts + '</select></span></div>'
    +   '<div class="f-row"><span class="f-lbl">To</span><input id="cmp-to" class="finp" placeholder="name@example.com, …" value="' + esc(to) + '" spellcheck="false">'
    +     '<button class="mini-link" data-cact="cc">Cc</button><button class="mini-link" data-cact="bcc">Bcc</button></div>'
    +   '<div class="f-row' + (showCc ? '' : ' hidden') + '" id="cmp-cc-row"><span class="f-lbl">Cc</span><input id="cmp-cc" class="finp" value="' + esc(cc) + '" spellcheck="false"></div>'
    +   '<div class="f-row hidden" id="cmp-bcc-row"><span class="f-lbl">Bcc</span><input id="cmp-bcc" class="finp" spellcheck="false"></div>'
    +   '<div class="f-row"><span class="f-lbl">Subject</span><input id="cmp-subj" class="finp" value="' + esc(subj) + '"></div>'
    +   '<textarea id="cmp-body" class="finp cmp-body" placeholder="Message text…">' + esc(body) + '</textarea>'
    +   '<input type="file" id="cmp-file" multiple class="hidden">'
    +   '<div class="att-chips" id="cmp-atts"></div>'
    + '</div>'
    + '<div class="dlg-foot">'
    +   '<button class="btn btn-acc" data-cact="send">' + icon('send', 12) + 'Send</button>'
    +   '<button class="btn btn-ghost" data-cact="draft">' + icon('pen', 12) + 'Save draft</button>'
    +   '<button class="btn btn-ghost" data-cact="attach">' + icon('clip', 12) + 'Attach</button>'
    +   '<span class="sp"></span>'
    +   (draftId ? '<button class="btn btn-danger" data-cact="del">' + icon('trash', 12) + 'Delete draft</button>' : '')
    +   '<kbd>Ctrl+Enter</kbd>'
    + '</div></div></div>');

  /* Подпись ящика — добавляется к новому письму и меняется вместе с «From» */
  function setSig(sig) {
    const ta = $('#cmp-body', ov);
    let v = ta.value;
    if (sigText && v.slice(-sigText.length) === sigText) v = v.slice(0, v.length - sigText.length);
    const s = String(sig || '').trim();
    sigText = s ? (v.trim() ? '\n\n' + s : s) : '';
    ta.value = v + sigText;
  }

  const renderAtts = () => {
    $('#cmp-atts', ov).innerHTML = atts.map((a, i) =>
      '<span class="atchip' + (a.uploading ? ' up' : '') + (a.error ? ' err' : '') + '">'
      + '<span class="ic ' + extOf(a.n) + '">' + icon('file', 11) + '</span>' + esc(a.n)
      + '<span class="atchip-s">' + (a.uploading ? 'Uploading…' : (a.error ? esc(a.error) : fmtSize(a.s))) + '</span>'
      + '<button class="atchip-x" data-i="' + i + '" title="Remove">' + icon('x', 9) + '</button></span>').join('');
  };
  renderAtts();

  /* Загрузка файлов во временное хранилище агента (каждый сразу получает upload_id) */
  async function addFiles(files) {
    for (const f of Array.from(files || [])) {
      if (f.size > MAX_ATTACH_BYTES) { toast(ERR_ATTACH_TOO_BIG, { ic: 'ban', type: 'err' }); continue; }
      if (attBytes + f.size > MAX_ATTACH_BYTES) { toast(ERR_ATTS_TOO_BIG, { ic: 'ban', type: 'err' }); continue; }
      attBytes += f.size;
      const chip = { n: f.name || 'attachment', s: Math.max(1, Math.round(f.size / 1024)), bytes: f.size, uploading: true };
      atts.push(chip); renderAtts();
      const r = await AgentMail.upload(f);
      chip.uploading = false;
      if (r && r.success && r.upload_id) {
        chip.upload_id = r.upload_id;
        chip.n = r.filename || chip.n;
        chip.s = Math.max(1, Math.round((r.size || f.size) / 1024));
      } else {
        chip.error = (r && r.error) || 'Attachment could not be stored';
        attBytes -= f.size;
      }
      renderAtts();
    }
  }

  /* Удаление вложения до отправки — временный файл стирается на агенте */
  function removeAtt(i) {
    const a = atts[i];
    if (!a) return;
    if (a.upload_id) AgentMail.post({ metod: 'upload_discard', upload_id: a.upload_id }).catch(() => {});
    attBytes -= a.bytes || 0;
    atts.splice(i, 1);
    renderAtts();
  }

  const takeSnapshot = () => [
    $('#cmp-from', ov).value, $('#cmp-to', ov).value, $('#cmp-cc', ov).value,
    $('#cmp-bcc', ov).value, $('#cmp-subj', ov).value, $('#cmp-body', ov).value,
  ].join('\u0001');
  let snapshot = takeSnapshot();
  let autosaveTimer = null;
  function clearAutosave() { if (autosaveTimer) { clearInterval(autosaveTimer); autosaveTimer = null; } }

  /* Закрытие окна: не отправленные вложения удаляем на агенте */
  function closeCompose() {
    clearAutosave();
    if (!keepUploads) {
      atts.forEach(a => { if (a.upload_id) AgentMail.post({ metod: 'upload_discard', upload_id: a.upload_id }).catch(() => {}); });
    }
    closeOverlay();
  }

  /* Сохранение черновика; silent=true — автосохранение без закрытия окна */
  function persistDraft(silent) {
    const acc = accById($('#cmp-from', ov).value) || accById(fromId);
    const rcpts = parseRcpts($('#cmp-to', ov).value);
    const ccRcpts = parseRcpts($('#cmp-cc', ov).value);
    const subject = $('#cmp-subj', ov).value.trim();
    const text = $('#cmp-body', ov).value;
    if (!rcpts.length && !subject && !text.trim()) { if (!silent) closeCompose(); return; }

    return AgentMail.post({
      metod:       'save_draft',
      id:          draftId || 0,
      account_id:  parseInt(acc.id),
      to:          rcpts.map(p => ({ email: p.e, name: p.n || '' })),
      cc:          ccRcpts.map(p => ({ email: p.e, name: p.n || '' })),
      subject:     subject,
      body_html:   textToHtml(text),
      reply_to_id: o.replyTo && o.replyTo._serverId ? o.replyTo._serverId : 0,
    }).then(r => {
      if (!r?.data?.success) {
        if (!silent) toast('Save error: ' + (r?.data?.error || 'unknown error'), { ic: 'ban', type: 'err' });
        return;
      }
      draftId = r.data.draft_id || draftId;
      snapshot = takeSnapshot();
      if (!silent) {
        closeCompose();
        toast('Draft saved', { ic: 'pen', type: 'ok' });
        // Перезагружаем папки (счётчик Drafts) и если сейчас открыта Drafts — список
        loadFolders().then(() => {
          renderTree();
          if (ui.view.t === 'sys' && ui.view.f === 'drafts') loadCurrentFolder();
        });
      }
    }).catch(e => {
      console.error('[NexusMail] persistDraft:', e);
      if (!silent) toast('Draft save error', { ic: 'ban', type: 'err' });
    });
  }

  function sendMail() {
    const acc = accById($('#cmp-from', ov).value) || accById(fromId);
    const rcpts = parseRcpts($('#cmp-to', ov).value);
    if (!rcpts.length) { toast('Specify a recipient', { ic: 'mail', type: 'err' }); $('#cmp-to', ov).focus(); return; }
    if (rcpts.some(p => p.e.indexOf('@') === -1)) { toast('Check the recipient address', { ic: 'mail', type: 'err' }); return; }
    if (atts.some(a => a.uploading)) { toast('Wait for the attachments to finish uploading', { ic: 'clip', type: 'err' }); return; }
    if (atts.some(a => a.error)) { toast('Remove the failed attachments before sending', { ic: 'ban', type: 'err' }); return; }

    const ccRcpts  = parseRcpts($('#cmp-cc', ov).value);
    const bccRcpts = parseRcpts($('#cmp-bcc', ov).value);
    const subjVal  = $('#cmp-subj', ov).value.trim() || '(no subject)';
    const attachments = atts.filter(a => a.upload_id).map(a => ({ upload_id: a.upload_id }));

    // Блокируем кнопку на время постановки в очередь
    const sendBtn = ov.querySelector('[data-cact="send"]');
    if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = 'Sending…'; }

    AgentMail.post({
      metod:       'send_message',
      account_id:  parseInt(acc.id),
      to:          rcpts.map(p => ({ email: p.e, name: p.n || '' })),
      cc:          ccRcpts.map(p => ({ email: p.e, name: p.n || '' })),
      bcc:         bccRcpts.map(p => ({ email: p.e, name: p.n || '' })),
      subject:     subjVal,
      body_html:   textToHtml($('#cmp-body', ov).value),
      reply_to_id: o.replyTo && o.replyTo._serverId ? o.replyTo._serverId : 0,
      draft_id:    draftId || 0,
      attachments: attachments,
    }).then(r => {
      if (!r?.data?.success) {
        toast('Send error: ' + (r?.data?.error || 'unknown error'), { ic: 'ban', type: 'err' });
        if (sendBtn) { sendBtn.disabled = false; sendBtn.innerHTML = icon('send', 12) + 'Send'; }
        return;
      }
      // Письмо в локальной очереди агента: итог придёт событием send_status
      keepUploads = true;
      closeCompose();
      toast('Sending message…', { ic: 'send', type: 'ok' });
      loadFolders().then(() => renderTree());
    }).catch(e => {
      console.error('[NexusMail] sendMail:', e);
      toast('Send error', { ic: 'ban', type: 'err' });
      if (sendBtn) { sendBtn.disabled = false; sendBtn.innerHTML = icon('send', 12) + 'Send'; }
    });
  }

  ov.addEventListener('click', e => {
    const chipX = e.target.closest('.atchip-x');
    if (chipX) { removeAtt(+chipX.dataset.i); return; }
    const b = e.target.closest('[data-cact]');
    if (!b) return;
    const act = b.dataset.cact;
    if (act === 'close') closeCompose();
    else if (act === 'cc') $('#cmp-cc-row', ov).classList.toggle('hidden');
    else if (act === 'bcc') $('#cmp-bcc-row', ov).classList.toggle('hidden');
    else if (act === 'attach') $('#cmp-file', ov).click();
    else if (act === 'del') { closeCompose(); doDelete([draftId]); }
    else if (act === 'draft') persistDraft(false);
    else if (act === 'send') sendMail();
  });
  $('#cmp-file', ov).addEventListener('change', e => { addFiles(e.target.files); e.target.value = ''; });
  $('#cmp-from', ov).addEventListener('change', () => {
    if (o.draft || o.replyTo || o.fwd) return;
    setSig((accById($('#cmp-from', ov).value) || {}).sig);
  });

  /* Drag & drop файлов на окно письма */
  const dlg = $('.dlg-compose', ov) || ov;
  let dragDepth = 0;
  dlg.addEventListener('dragenter', e => { e.preventDefault(); dragDepth++; dlg.classList.add('drag'); });
  dlg.addEventListener('dragover', e => { e.preventDefault(); });
  dlg.addEventListener('dragleave', e => { e.preventDefault(); dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dlg.classList.remove('drag'); });
  dlg.addEventListener('drop', e => {
    e.preventDefault(); dragDepth = 0; dlg.classList.remove('drag');
    if (e.dataTransfer && e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });

  ov.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); sendMail(); }
    else if (e.key === 'Escape' && !e.target.closest('input, textarea, select')) { e.preventDefault(); closeCompose(); }
  });

  // Новое письмо получает подпись выбранного ящика
  if (!o.draft && !o.replyTo && !o.fwd) setSig((accById(fromId) || {}).sig);

  // Автосохранение раз в 30 с при изменениях
  autosaveTimer = setInterval(() => {
    const s = takeSnapshot();
    if (s === snapshot) return;
    snapshot = s;
    persistDraft(true);
  }, 30000);
}

/* ═══ Синхронизация (приём новой почты) ══════════════════════ */
let syncing = false;
async function syncNow(accountId) {
  if (syncing) return;
  syncing = true;
  $('#sync-ic').classList.add('spin');
  $('#st-dot').classList.add('busy');
  $('#st-sync').textContent = 'Syncing…';

  try {
    // Синхронизируем все ящики или конкретный
    const accs = accountId
      ? DB.accounts.filter(a => a.id === String(accountId))
      : DB.accounts;

    let newTotal = 0;
    let firstErr = null;
    for (const acc of accs) {
      const r = await AgentMail.post({ metod: 'sync_now', account_id: parseInt(acc.id, 10) });
      if (r?.data?.success) newTotal += parseInt(r.data.new, 10) || 0;
      else if (!firstErr) firstErr = r?.data?.error || 'Sync failed';
    }

    // Перезагружаем папки (счётчики) и текущую папку
    await loadFolders();
    await loadCurrentFolder();

    if (firstErr && newTotal === 0) {
      toast(firstErr, { ic: 'ban' });
    } else {
      const d = new Date();
      lastSync = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      toast('Sync complete', { ic: 'check', type: 'ok' });
    }
  } catch (e) {
    toast('Sync error', { ic: 'ban' });
  } finally {
    $('#sync-ic').classList.remove('spin');
    $('#st-dot').classList.remove('busy');
    syncing = false;
    renderStatus();
  }
}

/* Загружает дерево ящиков/папок с сервера и обновляет DB */
async function loadFolders() {
  try {
    const r = await AgentMail.post({ metod: 'get_folders' });
    if (!r?.data?.success) return;
    // Нормализуем структуру под формат болванки
    DB.accounts = (r.data.accounts || []).map(acc => ({
      id:        String(acc.id),   // всегда строка — acc.id используется как ключ в сравнениях через String()
      name:      acc.display_name || acc.email,
      email:     acc.email,
      color:     parseInt(acc.color) || 0,
      collapsed: false,
      sig:       acc.signature || '',
      protocol:    acc.protocol || 'imap',
      offline_mode: !!acc.offline_mode,
      show_inline_images: !!acc.show_inline_images,
      _folders:  (acc.folders || []).map(f => ({
        ...f,
        id:           parseInt(f.id),
        unread_count: parseInt(f.unread_count) || 0,
        total_count:  parseInt(f.total_count)  || 0,
      })),
      // Умные папки = правила ящика (движок воркера). Правило по умолчанию (Inbox) тоже здесь.
      _rules:    (acc.smart_folders || []).map(r => ({
        ...r,
        id:             parseInt(r.id),
        color:          parseInt(r.color) || 0,
        save_attachments: !!r.save_attachments,
        attachments_max_bytes: parseInt(r.attachments_max_bytes) || 0,
        is_default:     !!r.is_default,
      })),
    }));
    renderTree();
    renderStatus();
  } catch (e) {
    console.error('[NexusMail] loadFolders:', e);
  }
}

/* Узнаёт, у каких ящиков включён dispatcher (для кнопки-бейджа у ящика) и сколько
   писем ждёт в очереди. get_folders этих полей не отдаёт — берём из get_accounts
   (поля dispatcher и pending), чтобы бейдж показывал число сразу при подключении,
   а не только после события dispatcher_pending. */
async function loadDispatcherFlags() {
  try {
    const r = await AgentMail.post({ metod: 'get_accounts' });
    if (!r?.data?.success) return;
    (r.data.accounts || []).forEach(a => {
      setDispEnabled(a.id, !!a.dispatcher);
      setDispPending(a.id, a.pending);
    });
    renderTree();
  } catch (e) {
    console.error('[NexusMail] loadDispatcherFlags:', e);
  }
}

/* ── Серверный список: пагинация и поиск ─────────────────────── */
/* Текущий список отдаёт сервер (папка/умная папка либо поиск). 'all' без поиска — локальные данные. */
function _folderScoped() { return (ui.view.t === 'sys' && !!ui.view.folderId) || ui.view.t === 'filter'; }
function _listPaged() { return !!ui.q || _folderScoped(); }
function _hasMore()   { return _listPaged() && pageState.page < pageState.totalPages; }

/* Ключ серверного представления: применяется для пагинации и сброса */
function _viewKey() {
  const v = ui.view;
  if (ui.q) return 'q:' + ui.scope + ':' + ui.q;
  if (v.t === 'filter') return 'rule:' + v.acc + ':' + v.ruleId;
  return 'sys:' + v.acc + ':' + v.folderId;
}

/* Параметры get_messages для текущего представления: rule_id для умной папки, иначе folder_id */
function _listParams(v) {
  const p = { account_id: v.acc };
  if (v.t === 'filter') p.rule_id = v.ruleId;
  else p.folder_id = v.folderId;
  return p;
}

/* Убирает из DB.messages письма предыдущего списка */
function _removeViewMessages() {
  const v = ui.view;
  if (_searchIds.size) DB.messages = DB.messages.filter(m => !_searchIds.has(m.id));
  if (ui.q) return;
  if (v.t === 'sys' && v.folderId) {
    DB.messages = DB.messages.filter(m => {
      if (parseInt(m.acc) !== parseInt(v.acc)) return true;
      if (parseInt(m._folderId) === parseInt(v.folderId)) return false; // серверная папка
      if (!m._folderId && m.folder === v.f) return false;               // локально перемещённые
      return true;
    });
  } else if (v.t === 'filter' && _ruleIds.size) {
    DB.messages = DB.messages.filter(m => !_ruleIds.has(m.id));
  }
}

/* Сливает страницу писем в DB.messages (без дублей) и копит id поиска / умной папки */
function _mergeServerMessages(data, searching) {
  (data.messages || []).forEach(raw => {
    const m = _normalizeMsg(raw, null);
    const i = DB.messages.findIndex(x => parseInt(x.id) === parseInt(m.id));
    if (i >= 0) DB.messages[i] = m; else DB.messages.push(m);
    if (searching) _searchIds.add(m.id);
    else if (ui.view.t === 'filter') _ruleIds.add(m.id);
  });
}

/**
 * Грузит серверный список. reset=true — с первой страницы, иначе — следующая.
 * folder-режим: get_messages{account_id, folder_id, search?}
 * умная папка:  get_messages{account_id, rule_id, search?}
 * поиск по всем ящикам: search_messages{query}
 */
async function loadList(reset) {
  const v = ui.view;
  const searching = !!ui.q;

  // локальные представления без поиска грузятся не с сервера
  if (!searching && v.t !== 'sys' && v.t !== 'filter') { if (reset) renderAll(); return; }

  // поиск в папке/умной папке возможен только когда открыто такое представление
  if (searching && ui.scope === 'folder' && !_folderScoped()) ui.scope = 'all';

  if (reset) {
    _removeViewMessages();
    _searchIds = new Set();
    _ruleIds   = new Set();
    pageState.page = 1;
    pageState.total = 0;
    pageState.totalPages = 1;
    pageState.key = _viewKey();
  } else {
    if (pageState.loading) return;
    if (pageState.page >= pageState.totalPages) return;
    pageState.page += 1;
  }

  pageState.loading = true;
  renderList();          // показать спиннер/счётчик в футере

  try {
    const params = { page: pageState.page, per_page: pageState.perPage };
    if (searching && ui.scope === 'all') {
      params.metod = 'search_messages';
      params.query = ui.q;
    } else {
      params.metod = 'get_messages';
      Object.assign(params, _listParams(v));
      if (searching) params.search = ui.q;
    }

    const r = await AgentMail.post(params);
    if (!r?.data?.success) { if (!reset) pageState.page = Math.max(1, pageState.page - 1); return; }

    _mergeServerMessages(r.data, searching);
    pageState.total      = parseInt(r.data.total)      || pageState.total;
    pageState.totalPages = parseInt(r.data.total_pages) || 1;
    pageState.perPage    = parseInt(r.data.per_page)   || pageState.perPage;

    renderListHead();
    renderList();
    renderStatus();
  } catch (e) {
    console.error('[NexusMail] loadList:', e);
    if (!reset) pageState.page = Math.max(1, pageState.page - 1);
  } finally {
    pageState.loading = false;
    renderList();
  }
}

/* Перезагрузка списка текущего представления (совместимость с прежним вызовом) */
function loadCurrentFolder() { return loadList(true); }

/* Переключение области поиска: This folder / All mailboxes */
function setScope(scope) {
  if (ui.scope === scope) return;
  ui.scope = scope;
  ui.sel.clear();
  loadList(true);
}

/* Нормализует серверный объект письма под формат болванки */
function _normalizeMsg(m, acc) {
  const accountId = (acc && acc.id != null) ? acc.id : m.account_id;
  const account   = acc || accById(accountId);
  const toList = Array.isArray(m.to_emails) ? m.to_emails : [];
  // Тип папки: сначала из ответа (search_messages), затем из acc._folders
  const folderObj = account && account._folders && account._folders.find(f => parseInt(f.id) === parseInt(m.folder_id));
  const folderType = m.folder_type || m._folder_type || (folderObj && folderObj.type) || 'inbox';
  const folderName = m.folder_name || m._folder_name || (folderObj && (folderObj.display_name || folderObj.name)) || '';
  const isDraft = folderType === 'drafts';

  // Тело письма (и вложения/Cc) приходит только из get_message и хранится в _bodyCache.
  // Без подстановки из кэша mail_changed пересобрал бы объект с пустым телом.
  const cached = _bodyCache.get(parseInt(m.id));

  return {
    id:         parseInt(m.id),
    _serverId:  parseInt(m.id),
    _folderId:  parseInt(m.folder_id),
    _accountId: parseInt(m.account_id),
    _isDraft:   isDraft,
    acc:        account ? String(account.id) : (m.account_id != null ? String(m.account_id) : null),
    folder:     folderType,
    folderName: folderName,
    from:       { n: m.from_name || '', e: m.from_email || '' },
    to:         toList.map(r => ({ n: r.name || '', e: r.email || '' })),
    cc:         cached ? cached.cc : [],
    subj:       m.subject || '',
    body:       cached ? cached.body
                  : (m.body_html != null
                      ? m.body_html
                      : (m.body_html_preview != null
                          ? m.body_html_preview
                          : (m.body_text != null ? m.body_text : null))),
    html:       cached ? cached.html : (m.body_html != null || m.body_html_preview != null),
    ts:         m.received_at ? new Date(m.received_at).getTime() : Date.now(),
    read:       !!parseInt(m.is_read),
    star:       !!parseInt(m.is_starred),
    att:        cached ? cached.att : [],
    prio:       'norm',
    prev:       null,
    _replyTo:    cached ? cached.replyTo : undefined,
    _bodyError:  cached ? cached.bodyError : false,
    // Per-mailbox opt-out (ADR-08 §6): when the mailbox trusts remote images, the body renders with
    // allowImages=true and no privacy bar. Default is false — the bar stays.
    _showImages: !!(account && account.show_inline_images),
  };
}

/* ═══ Поиск ══════════════════════════════════════════════════ */
/* Поиск выполняется сервером (get_messages{search} / search_messages), debounce 300 мс */
function _applySearch() {
  ui.sel.clear();
  ui.open = null;
  if (ui.q) {
    // если открыто не системное/не умная папка — искать можно только по всем ящикам
    if (ui.scope === 'folder' && !_folderScoped()) ui.scope = 'all';
    loadList(true);
  } else {
    _removeViewMessages();
    _searchIds = new Set();
    if (_folderScoped()) loadList(true);
    else renderAll();
  }
}

function bindSearch() {
  const inp = $('#search');
  let t = null;
  inp.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      const q = inp.value.trim();
      if (q === ui.q) return;
      ui.q = q;
      _applySearch();
    }, 300);
  });
  inp.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      inp.value = ''; ui.q = ''; inp.blur(); _applySearch();
    }
  });
}

/* ═══ Тема оформления ════════════════════════════════════════ */
function applyTheme(t) {
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem(LS_THEME, t); } catch (e) {}
  // $('#btn-theme').innerHTML = icon(t === 'dark' ? 'sun' : 'moon', 14);
  // $('#btn-theme').title = t === 'dark' ? 'Переключить на светлую тему' : 'Переключить на тёмную тему';
}

/* ═══ Горячие клавиши ════════════════════════════════════════ */
function bindKeys() {
  document.addEventListener('keydown', e => {
    const typing = e.target.closest('input, textarea, select');
    if (e.key === 'Escape') {
      if (overlay) { closeOverlay(); return; }
      if (typing) { typing.blur(); return; }
      hidePops();
      if (ui.sel.size) { ui.sel.clear(); renderListHead(); renderList(); }
      return;
    }
    if (overlay || typing) return;

    const k = e.key.toLowerCase();
    if (k === '/') { e.preventDefault(); $('#search').focus(); return; }
    if (k === 'c' || k === 'с') { openCompose(); return; }
    if (k === 'delete' || k === 'backspace') { if (ui.open) doDelete([ui.open]); return; }
    if (k === 's') {
      const m = msgById(ui.open);
      if (m) toggleStar(m);
      return;
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!viewIds.length) return;
      e.preventDefault();
      let i = viewIds.indexOf(ui.open);
      i = i === -1 ? 0 : clamp(i + (e.key === 'ArrowDown' ? 1 : -1), 0, viewIds.length - 1);
      const id = viewIds[i];
      if (msgById(id).folder === 'drafts') return;
      openMsg(id);
      const row = $('.msg.open');
      if (row) row.scrollIntoView({ block: 'nearest' });
    }
  });
}

/* ═══ Реальное время: SSE от desktop-агента ════════════════════
   Агент отдаёт поток /mail/events?token=... . Подписки на именованные
   события; при обрыве — реконнект каждые 2 с. Опрос папок раз в 30 с
   убран: дерево и список обновляются по событиям.

   Поток открываем ТОЛЬКО когда агент онлайн (presence с серверного WS,
   agent_status_changed). Иначе реконнекты к 127.0.0.1 спамят консоль
   ERR_CONNECTION_REFUSED у пользователей без запущенного агента. */
let _mailES      = null;   // текущий EventSource
let _mailESretry = null;   // таймер реконнекта
let _presenceBound = false;

const MAIL_EVENT_NAMES = [
  'mail_changed',        // изменился ящик/папка
  'account_state',       // статус ящика: connected / reconnecting / error
  'dispatcher_pending',  // очередь исходящих (модалка диспетчера, шаг 7)
  'dispatcher_progress', // прогресс обработки (шаг 7)
  'send_status',         // статус отправки письма
  'replies_uploaded',    // ответы выгружены на сервер
  'resync',              // требуется полная перезагрузка
];

// Обработчики именованных событий. Заполняются по мере реализации шагов P3.
const MAIL_EVENTS = {};

/** Запускает поток событий агента (с авто-переподключением). */
function startMailEvents() {
  stopMailEvents();
  connectMailEvents();
}

/** Закрывает поток событий и отменяет реконнект. */
function stopMailEvents() {
  if (_mailESretry) { clearTimeout(_mailESretry); _mailESretry = null; }
  if (_mailES) { try { _mailES.close(); } catch (e) {} _mailES = null; }
}

function connectMailEvents() {
  // Гейт присутствия: офлайн — не открываем поток и не переподключаемся.
  if (!AgentMail.isOnline() || !AgentMail.getAgent()) { stopMailEvents(); return; }
  const es = AgentMail.eventSource();
  if (!es) { scheduleMailReconnect(); return; }
  _mailES = es;

  es.onerror = () => {
    // При ошибке EventSource не всегда переоткрывается сам — перезапускаем вручную
    try { es.close(); } catch (e) {}
    if (_mailES === es) { _mailES = null; scheduleMailReconnect(); }
  };

  MAIL_EVENT_NAMES.forEach(name => {
    es.addEventListener(name, ev => dispatchMailEvent(name, ev));
  });
}

function scheduleMailReconnect() {
  if (_mailESretry || !AgentMail.isOnline() || !AgentMail.getAgent()) return;
  _mailESretry = setTimeout(() => { _mailESretry = null; connectMailEvents(); }, 2000);
}

/** Подписка на присутствие агента (prod_event agent_status_changed → EventBus). */
function bindAgentPresence() {
  if (_presenceBound || !window.EventBus) return;
  _presenceBound = true;
  EventBus.on('agent_status_changed', onAgentStatusChanged);
}

function unbindAgentPresence() {
  if (!_presenceBound) return;
  _presenceBound = false;
  if (window.EventBus) EventBus.off('agent_status_changed', onAgentStatusChanged);
}

/** Онлайн → открываем SSE и обновляем данные; офлайн → глушим поток. */
async function onAgentStatusChanged(data) {
  if (!data || data.agent_id == null) return;
  const agent = AgentMail.getAgent();
  if (agent && String(agent.agent_id) !== String(data.agent_id)) return;
  if (data.status !== 'online') { AgentMail.setOnline(false); stopMailEvents(); return; }
  // Агент мог подключиться впервые или сменить порт/токен — перечитываем карточку.
  await AgentMail.loadAgent(true);
  AgentMail.setOnline(true);
  startMailEvents();
  try { await loadFolders(); renderTree(); } catch (e) {}
}

function dispatchMailEvent(name, ev) {
  const handler = MAIL_EVENTS[name];
  if (!handler) return;
  let data = null;
  try { data = ev && ev.data ? JSON.parse(ev.data) : null; } catch (e) { data = null; }
  try {
    const r = handler(data);
    if (r && typeof r.catch === 'function') r.catch(e => console.error('[NexusMail] event', name, e));
  } catch (e) {
    console.error('[NexusMail] event', name, e);
  }
}

// — mail_changed: обновляем дерево и список открытой папки —
MAIL_EVENTS.mail_changed = async (data) => {
  await loadFolders();
  const v = ui.view;
  const accOk = !data || data.account_id == null || parseInt(data.account_id) === parseInt(v.acc);
  if (_folderScoped() && accOk) await loadCurrentFolder();
};

// — account_state: статус ящика (connected / reconnecting / error) —
MAIL_EVENTS.account_state = (data) => {
  if (!data) return;
  const acc = accById(data.account_id);
  if (acc) acc.state = data.state;
  const v = ui.view;
  if (v.t === 'sys' && acc && String(acc.id) === String(v.acc)) {
    const dot = $('#st-dot');
    if (dot) dot.classList.toggle('busy', data.state === 'reconnecting');
  }
  renderStatus();
};

// — dispatcher_pending: число ожидающих писем диспетчера (бейдж у ящика) —
MAIL_EVENTS.dispatcher_pending = (data) => {
  if (!data || data.account_id == null) return;
  setDispEnabled(data.account_id, true);
  setDispPending(data.account_id, data.count);
  renderTree();
};

// — dispatcher_progress: прогресс обработки (ведёт модалка диспетчера) —
MAIL_EVENTS.dispatcher_progress = (data) => {
  if (window.MailDispatcher && window.MailDispatcher.onProgress) window.MailDispatcher.onProgress(data);
};

// — resync: полная перезагрузка дерева и текущей папки —
MAIL_EVENTS.resync = async () => {
  await loadFolders();
  await loadDispatcherFlags();
  if (_folderScoped()) await loadCurrentFolder();
};

// — send_status: результат отправки письма агентом —
MAIL_EVENTS.send_status = async (data) => {
  await loadFolders();
  const v = ui.view;
  if (v.t === 'sys' && v.f === 'sent') await loadCurrentFolder();
  if (data && data.status === 'sent') {
    toast('Message sent', { ic: 'send', type: 'ok' });
  } else if (data && data.status === 'failed') {
    const msg = data.partial_delivery
      ? 'Message was only partially delivered. Check Sent before retrying.'
      : (data.error || 'Desktop agent could not send the message.');
    toast(msg, { ic: 'ban', type: 'err' });
  }
};

/* ═══ Запуск ═════════════════════════════════════════════════ */
async function init() {
  /* Статичные иконки каркаса */
  // $('#logo').innerHTML = icon('mail', 13);
  $('#search-ic').innerHTML = icon('search', 13);
  $('#sync-ic').innerHTML = icon('refresh', 13);
  $('#compose-ic').innerHTML = icon('pen', 12);
  $('#addacc-ic').innerHTML = icon('userPlus', 12);
  $('#st-hints').innerHTML =
    '<span class="hk"><kbd>C</kbd> compose</span>'
    + '<span class="hk"><kbd>/</kbd> search</span>'
    + '<span class="hk"><kbd>&uarr;&darr;</kbd> navigate</span>'
    + '<span class="hk"><kbd>Del</kbd> delete</span>';

  let theme = 'dark';
  try { theme = localStorage.getItem(LS_THEME) || 'dark'; } catch (e) {}
  applyTheme(theme);

  // $('#btn-theme').addEventListener('click', () =>
  //   applyTheme(document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark'));
  $('#btn-sync').addEventListener('click', () => syncNow());
  $('#btn-compose').addEventListener('click', () => openCompose());
  $('#btn-add-acc').addEventListener('click', () => {
    // Модальное окно ящиков агента (MailAccounts.js)
    if (window.MailAccounts && typeof MailAccounts.open === 'function') {
      MailAccounts.open();
    } else {
      toast('Mailbox setup is unavailable', { ic: 'userPlus' });
    }
  });

  bindTree(); bindList(); bindRead(); bindSearch(); bindKeys();

  /* Загружаем дерево ящиков с сервера */
  $('#st-sync').textContent = 'Loading…';
  await loadFolders();
  await loadDispatcherFlags();

  if (DB.accounts.length) {
    /* Открываем Inbox первого ящика */
    const firstAcc = DB.accounts[0];
    const inboxFolder = (firstAcc._folders || []).find(f => f.type === 'inbox');
    if (inboxFolder) {
      setView({ t: 'sys', acc: firstAcc.id, f: 'inbox', folderId: inboxFolder.id });
      await loadCurrentFolder();
    }
    $('#st-sync').textContent = 'All accounts are ready';

    // Если папок меньше ожидаемых (sync ещё обнаруживает) — перезагрузить через 5 сек
    const totalFolders = DB.accounts.reduce((n, a) => n + (a._folders || []).length, 0);
    if (AgentMail.isOnline() && totalFolders < DB.accounts.length * 4) {
      setTimeout(() => loadFolders().then(() => renderTree()), 5000);
    }
  } else {
    $('#st-sync').textContent = 'No connected accounts';
    renderAll();
    toast('Connect a mailbox in Settings', { ic: 'userPlus' });
  }

  // Реальное время: обновления приходят по SSE от агента (без опроса по таймеру).
  // Поток открываем только при онлайне агента — presence с серверного WS.
  await AgentMail.loadAgent();
  bindAgentPresence();
  if (AgentMail.isOnline()) startMailEvents();
}

// Точка входа: вызывается из NexusMailTab при монтировании
window.NexusMailInit = init;

// Обратная совместимость со standalone-режимом (index.html болванки)
if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    // Запускаем только если НЕ встроены в Portfolio (нет App.API)
    if (!window.App?.API) init();
  });
}

/* ═══════════════════════════════════════════════════════════════
   NexusMailTab — обёртка для встраивания в EditorTabs Portfolio.

   Монтирует HTML-каркас NexusMail в переданный контейнер,
   скоупирует $ / $$ на этот корень, синхронизирует тему.

   Регистрируется в PortfolioUI через pf_core_link (set=2) и
   открывается кнопкой «Почта» в левом сайдбаре.
   ═══════════════════════════════════════════════════════════════ */
class NexusMailTab {
  constructor(container, theme = 'dark') {
    this.container = container;
    this.theme     = theme;
    this._root     = null;  // #nm-app внутри container
  }

  async init() {
    // HTML-скелет из index.html болванки, адаптированный для встраивания
    this.container.innerHTML = `
<div id="nm-app" data-theme="${this.theme}" style="height:100%;overflow:hidden;">

  <header id="topbar">
    <div class="tb-left">
      <button class="tbtn compose-btn-top" id="btn-compose" type="button" title="Compose message (C)">
        <span class="tb-ic" id="compose-ic"></span><span class="tbtn-tx">Compose</span>
      </button>
      <button class="tbtn" id="btn-sync" type="button" title="Sync mail">
        <span class="tb-ic" id="sync-ic"></span><span class="tbtn-tx">Sync</span>
      </button>
    </div>
    <label class="search" id="searchbox" for="search">
      <span class="search-ic" id="search-ic"></span>
      <input id="search" type="text" placeholder="Search all accounts…" autocomplete="off" spellcheck="false"/>
      <kbd>/</kbd>
    </label>
    <div class="tb-right">
      <!-- Место для системных кнопок если понадобятся -->
    </div>
  </header>

  <div id="main">
    <aside id="sidebar">
      <nav id="tree" class="tree" aria-label="Accounts and folders"></nav>
      <div class="side-foot">
        <div class="quota">
          <div class="quota-bar"><i class="fill" id="quota-fill"></i></div>
          <div class="quota-txt" id="quota-txt">Storage</div>
        </div>
        <button class="side-foot-btn" id="btn-add-acc" type="button" title="Connect another account">
          <span class="sf-ic" id="addacc-ic"></span><span>Add account</span>
        </button>
      </div>
    </aside>
    <section id="listpane">
      <div id="list-head"></div>
      <div id="maillist" class="maillist" role="list"></div>
    </section>
    <section id="readpane">
      <div id="read" class="read"></div>
    </section>
  </div>

  <footer id="statusbar">
    <div class="st-left"><span class="st-dot" id="st-dot"></span><span id="st-sync">Ready</span></div>
    <div class="st-mid" id="st-path"></div>
    <div class="st-right" id="st-hints"></div>
  </footer>

  <div id="overlay-root"></div>
  <div id="toast-root" aria-live="polite"></div>
</div>`;

    this._root = this.container.querySelector('#nm-app');

    // Принудительно задаём высоту контейнеру — EditorTabs не всегда делает это сам
    this.container.style.cssText = 'width:100%;height:100%;overflow:hidden;display:flex;flex-direction:column;';

    // Устанавливаем _nmRoot до вызова init() — $ и $$ будут искать внутри него
    _nmRoot = this._root;

    // Запускаем инициализацию болванки
    try {
      await init();
    } catch (e) {
      console.error('[NexusMailTab] init error:', e);
    }
  }

  setTheme(theme) {
    this.theme = theme;
    if (this._root) {
      this._root.setAttribute('data-theme', theme);
    }
  }

  /**
   * Вызывается из PortfolioUI._onWsMessage при mail-событиях.
   */
  onNewMessage(data) {
    if (!this._root) return;
    const event = data?._event || data?.event;

    if (event === 'mail:send_status') {
      loadFolders().then(() => renderTree());
      if (ui.view.t === 'sys' && ui.view.f === 'sent') loadCurrentFolder();
      if (data?.status === 'sent') {
        toast('Message sent by desktop agent', { ic: 'send', type: 'ok' });
      } else if (data?.status === 'failed') {
        const message = data?.partial_delivery
          ? 'Message was only partially delivered. Check Sent before retrying.'
          : (data?.error || 'Desktop agent could not send the message.');
        toast(message, { ic: 'ban', type: 'err' });
      }
      return;
    }

    if (event === 'mail:folder_syncing') {
      // Показываем спиннер на папке
      const folderId = data?.folder_id;
      if (folderId) {
        _syncingFolders[folderId] = true;
        renderTree();
      }
      return;
    }

    if (event === 'mail:folder_synced') {
      // Прячем спиннер, обновляем счётчики
      const folderId = data?.folder_id;
      if (folderId) {
        delete _syncingFolders[folderId];
      }
      loadFolders().then(() => renderTree());
      // Если сейчас открыта эта папка — обновляем список
      if (folderId && ui.view.t === 'sys' && parseInt(ui.view.folderId) === parseInt(folderId)) {
        loadCurrentFolder();
      }
      return;
    }

    // mail:new_message — обновляем дерево и список
    loadFolders().then(() => renderTree());
    const v = ui.view;
    if (v.t === 'sys' && v.folderId && data?.folder_id && parseInt(data.folder_id) === parseInt(v.folderId)) {
      loadCurrentFolder();
    } else if (v.t === 'all') {
      loadCurrentFolder();
    }
    const subject = data?.subject || 'New message';
    const from    = data?.from_name || data?.from_email || '';
    toast((from ? from + ': ' : '') + subject, { ic: 'mail', type: 'ok' });
  }

  destroy() {
    stopMailEvents();
    unbindAgentPresence();
    this.container.innerHTML = '';
  }
}

window.NexusMailTab = NexusMailTab;
