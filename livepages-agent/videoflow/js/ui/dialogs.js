/**
 * VideoFlow — модальные диалоги (п. 21, разделы 26–27).
 * На STAGE 01 доступны образцы диалогов с явным обозначением;
 * рабочие диалоги параметров проекта и экспорта появятся в STAGE 07.
 */

import { el, clear } from './dom.js?v=vf20261226f';
import { icon } from './icons.js?v=vf20261226f';
import { formatTimecode, projectDuration } from '../core/time.js?v=vf20261226f';

let openDialog = null;

export function isDialogOpen() {
  return openDialog != null;
}

export function closeDialog() {
  if (openDialog) {
    openDialog.remove();
    openDialog = null;
    document.removeEventListener('keydown', onKey, true);
  }
}

function onKey(e) {
  if (e.key === 'Escape' && openDialog) {
    e.stopPropagation();
    e.preventDefault();
    closeDialog();
  }
}

/** Общий каркас модального диалога; экспортирован для пикера импорта (DEC-112). */
export function showDialog(root, title, bodyNodes, footNodes, opts = {}) {
  closeDialog();
  const overlay = el('div', { class: 'vf-modal-overlay' });
  overlay.addEventListener('pointerdown', (e) => {
    if (e.target === overlay) closeDialog();
  });

  const head = el('div', { class: 'vf-dialog-head' }, [
    el('span', { class: 'vf-dialog-title', text: title }),
  ]);
  if (!opts.working) head.appendChild(el('span', { class: 'vf-sample-badge', text: 'Образец диалога' }));
  const closeBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Закрыть (Esc)' }, [icon('close', 14)]);
  closeBtn.addEventListener('click', closeDialog);
  head.appendChild(closeBtn);

  const body = el('div', { class: 'vf-dialog-body' }, bodyNodes);
  const foot = el('div', { class: 'vf-dialog-foot' }, footNodes);
  const dialog = el('div', { class: 'vf-dialog', role: 'dialog' }, [head, body, foot]);
  overlay.appendChild(dialog);
  root.appendChild(overlay);

  openDialog = overlay;
  document.addEventListener('keydown', onKey, true);
  return overlay;
}

/** Образец: Параметры проекта (рабочая версия — STAGE 07). */
export function showProjectSettingsDialog(root, ctx) {
  const p = ctx.state.project;
  const s = p.settings || {};
  const canvas = s.canvas || {};
  const fps = s.frameRate || {};
  const rows = [
    ['Имя проекта', p.name || '—'],
    ['Холст', `${canvas.width || '?'}×${canvas.height || '?'}`],
    ['Частота кадров', fps.num ? `${fps.num}/${fps.den || 1}` : '—'],
    ['Частота дискретизации', s.sampleRate ? `${s.sampleRate} Hz` : '—'],
    ['Длительность', formatTimecode(projectDuration(p), { forceHours: true })],
  ];
  const body = rows.map(([label, value]) =>
    el('div', { class: 'vf-form-row' }, [
      el('span', { class: 'vf-form-label', text: label }),
      el('input', { class: 'vf-input', value: String(value), disabled: true }),
    ])
  );
  body.push(
    el('div', {
      class: 'vf-dialog-note',
      text: 'Редактирование параметров проекта будет доступно на этапе хранения и поставки (STAGE 07). Значения показаны для ознакомления.',
    })
  );
  const ok = el('button', { class: 'vf-btn', text: 'Закрыть' });
  ok.addEventListener('click', closeDialog);
  showDialog(root, 'Параметры проекта', body, [ok]);
}

/** Образец: Экспорт (рабочая версия — STAGE 07, экспорт через агента). */
export function showExportDialog(root, ctx) {
  const p = ctx.state.project;
  const preset = (p.export && p.export.preset) || 'mp4_h264_aac';
  const body = [
    el('div', { class: 'vf-form-row' }, [
      el('span', { class: 'vf-form-label', text: 'Пресет' }),
      el('input', { class: 'vf-input', value: 'MP4 · H.264 High · AAC 192 kbps', disabled: true }),
    ]),
    el('div', { class: 'vf-form-row' }, [
      el('span', { class: 'vf-form-label', text: 'Режим' }),
      el('input', { class: 'vf-input', value: 'Весь проект / диапазон / регион / регионы', disabled: true }),
    ]),
    el('div', { class: 'vf-form-row' }, [
      el('span', { class: 'vf-form-label', text: 'Разрешение' }),
      el('input', { class: 'vf-input', value: `${p.settings?.canvas?.width || 1920}×${p.settings?.canvas?.height || 1080}`, disabled: true }),
    ]),
    el('div', { class: 'vf-form-row' }, [
      el('span', { class: 'vf-form-label', text: 'Кодек проекта' }),
      el('input', { class: 'vf-input', value: preset, disabled: true }),
    ]),
    el('div', {
      class: 'vf-dialog-note',
      text: 'Экспорт выполняется локальным агентом и появится в STAGE 07 (mock-агент) и STAGE 08 (Rust/Tauri). Настоящий MP4 сейчас не создаётся.',
    }),
  ];
  const cancel = el('button', { class: 'vf-btn', text: 'Закрыть' });
  cancel.addEventListener('click', closeDialog);
  const start = el('button', { class: 'vf-btn vf-btn-primary', text: 'Запустить экспорт', disabled: true, title: 'Доступно после реализации агента (STAGE 07)' });
  showDialog(root, 'Экспорт', body, [cancel, start]);
}

/* ─── Рабочие диалоги (TL-04) ─── */

/** Рабочий диалог ввода текста (переименование региона, п. 21). */
export function showTextInputDialog(root, { title, label, value, onOk }) {
  const input = el('input', { class: 'vf-input', value: value != null ? String(value) : '' });
  const ok = el('button', { class: 'vf-btn vf-btn-primary', text: 'ОК' });
  const cancel = el('button', { class: 'vf-btn', text: 'Отмена' });
  showDialog(
    root,
    title || 'Ввод',
    [el('div', { class: 'vf-insp-row' }, [el('span', { class: 'vf-insp-label', text: label || 'Значение' }), input])],
    [cancel, ok],
    { working: true }
  );
  const submit = () => {
    closeDialog();
    if (typeof onOk === 'function') onOk(input.value);
  };
  ok.addEventListener('click', submit);
  cancel.addEventListener('click', closeDialog);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.stopPropagation();
      submit();
    }
  });
  input.focus();
}

/** Палитра цветов региона (п. 11.1). */
export const REGION_COLORS = ['#3B82F6', '#22C55E', '#EAB308', '#EF4444', '#A855F7', '#EC4899', '#14B8A6', '#F97316'];

/** Рабочий диалог выбора цвета (TL-04). */
export function showColorDialog(root, { title, value, onPick }) {
  const grid = el('div', { class: 'vf-color-grid' });
  for (const c of REGION_COLORS) {
    const b = el('button', {
      class: `vf-color-btn${c === value ? ' vf-active' : ''}`,
      title: c,
      style: { background: c },
    });
    b.addEventListener('click', () => {
      closeDialog();
      if (typeof onPick === 'function') onPick(c);
    });
    grid.appendChild(b);
  }
  showDialog(root, title || 'Цвет', [grid], [], { working: true });
}
