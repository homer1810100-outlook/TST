/**
 * VideoFlow — строка состояния (п. 18, нижняя строка).
 * Длительность | Разрешение | FPS | Выделение | Статус агента + сообщения.
 */

import { el, clear } from './dom.js?v=vf20261226f';
import { translateText } from '../i18n/catalog.js?v=vf20261226f';
import { formatTimecode, projectDuration } from '../core/time.js?v=vf20261226f';

export function createStatusBar(ctx) {
  const msgEl = el('div', { class: 'vf-status-msg', text: 'Готово' });
  const selEl = el('div', { class: 'vf-status-cell', text: 'Выделение: нет' });
  const durEl = el('div', { class: 'vf-status-cell vf-status-time' });
  const resEl = el('div', { class: 'vf-status-cell' });
  const fpsEl = el('div', { class: 'vf-status-cell' });
  const agentEl = el('div', { class: 'vf-status-cell', text: 'Агент: не подключён (mock с STAGE 07)' });

  const element = el('div', { class: 'vf-statusbar' }, [msgEl, selEl, durEl, resEl, fpsEl, agentEl]);

  let msgTimer = 0;

  let currentMessage = 'Готово';

  function updateStatic() {
    const p = ctx.state.project;
    const s = p.settings || {};
    const locale = ctx.state.locale;
    durEl.textContent = `${translateText('Длит.:', locale)} ${formatTimecode(projectDuration(p), { forceHours: true })}`;
    resEl.textContent = `${s.canvas?.width || '?'}×${s.canvas?.height || '?'}`;
    fpsEl.textContent = `${s.frameRate?.num || '?'}/${s.frameRate?.den || 1} FPS`;
  }

  function updateSelection() {
    const sel = ctx.state.selection;
    const n = sel.clipIds.length + sel.regionIds.length + sel.transitionIds.length;
    if (sel.range) {
      const label = translateText('Выделение: диапазон', ctx.state.locale);
      selEl.textContent = `${label} ${formatTimecode(sel.range.start)}–${formatTimecode(sel.range.end)}`;
    } else if (n === 0) {
      selEl.textContent = translateText('Выделение: нет', ctx.state.locale);
    } else {
      const label = translateText('Выделение: объектов', ctx.state.locale);
      selEl.textContent = `${label} ${n}`;
    }
  }

  function message(text, sticky = false) {
    currentMessage = typeof text === 'string' ? text : '';
    msgEl.textContent = translateText(currentMessage, ctx.state.locale);
    if (msgTimer) clearTimeout(msgTimer);
    if (!sticky) {
      msgTimer = setTimeout(() => {
        currentMessage = 'Готово';
        msgEl.textContent = translateText(currentMessage, ctx.state.locale);
      }, 4000);
    }
  }

  ctx.bus.on('status', (text) => message(typeof text === 'string' ? text : text?.text || ''));
  ctx.bus.on('project', updateStatic);
  ctx.bus.on('selection', updateSelection);
  ctx.bus.on('playhead', updateStatic);
  ctx.bus.on('locale', () => {
    msgEl.textContent = translateText(currentMessage, ctx.state.locale);
    updateStatic();
    updateSelection();
  });

  updateStatic();
  updateSelection();

  return { element, message, updateStatic, updateSelection };
}
