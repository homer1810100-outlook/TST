/**
 * VideoFlow — каркас интерфейса, разделители размеров и адаптация (п. 18).
 */

import { el } from './dom.js?v=vf20261226f';
import { icon } from './icons.js?v=vf20261226f';

export function createLayout(ctx) {
  const root = ctx.root;

  const toolbarSlot = el('div', { class: 'vf-toolbar-slot', style: { flex: 'none' } });

  const resizerLeft = el('div', { class: 'vf-resizer-v vf-resizer-left', title: 'Ширина медиатеки' });
  const resizerRight = el('div', { class: 'vf-resizer-v vf-resizer-right', title: 'Ширина инспектора' });
  const resizerTimeline = el('div', { class: 'vf-resizer-h', title: 'Высота таймлайна' });

  const leftSlot = el('div', { class: 'vf-panel-left-slot' });
  const rightSlot = el('div', { class: 'vf-panel-right-slot' });
  const centerSlot = el('div', { class: 'vf-center-slot' });
  const monitorSlot = el('div', { class: 'vf-monitor-wrap' });
  const transportSlot = el('div', { class: 'vf-transport-slot' });
  const timelineSlot = el('div', { class: 'vf-timeline-slot' });
  const statusSlot = el('div', { class: 'vf-statusbar-slot' });

  centerSlot.append(monitorSlot, transportSlot);

  const mainEl = el('div', { class: 'vf-main' }, [
    leftSlot,
    resizerLeft,
    centerSlot,
    resizerRight,
    rightSlot,
  ]);

  // Крайние вкладки: видны, когда панель свёрнута — щелчок разворачивает.
  const leftEdge = el('div', { class: 'vf-edge-tab vf-edge-left', title: 'Развернуть медиатеку' }, [icon('chevronRight', 12)]);
  const rightEdge = el('div', { class: 'vf-edge-tab vf-edge-right', title: 'Развернуть инспектор' }, [icon('chevronLeft', 12)]);

  root.append(toolbarSlot, mainEl, leftEdge, rightEdge, resizerTimeline, timelineSlot, statusSlot);

  /* ─── Разделители ─── */
  function dragResizer(resizer, onMove, direction) {
    resizer.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      resizer.classList.add('vf-dragging');
      resizer.setPointerCapture(e.pointerId);
      const move = (ev) => onMove(ev);
      const up = () => {
        resizer.classList.remove('vf-dragging');
        resizer.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        ctx.bus.emit('layoutChanged');
      };
      window.addEventListener('pointerup', up);
      resizer.addEventListener('pointermove', move);
    });
  }

  dragResizer(resizerLeft, (e) => {
    const rect = root.getBoundingClientRect();
    const w = Math.min(480, Math.max(140, e.clientX - rect.left));
    root.style.setProperty('--vf-mediabin-w', `${w}px`);
  });
  dragResizer(resizerRight, (e) => {
    const rect = root.getBoundingClientRect();
    const w = Math.min(480, Math.max(160, rect.right - e.clientX));
    root.style.setProperty('--vf-inspector-w', `${w}px`);
  });
  dragResizer(resizerTimeline, (e) => {
    const rect = root.getBoundingClientRect();
    const h = Math.min(rect.height - 160, Math.max(120, rect.bottom - 22 - e.clientY));
    root.style.setProperty('--vf-timeline-h', `${h}px`);
    ctx.bus.emit('layoutChanged');
  });

  /* ─── Адаптация к ширине (п. 18.1) ─── */
  let leftManuallyOpen = false;
  let rightManuallyOpen = false;

  function updateResponsiveClasses() {
    const w = root.clientWidth;
    root.classList.toggle('vf-compact', w < 1100);
    root.classList.toggle('vf-narrow-inspector', w < 900 && !rightManuallyOpen);
    root.classList.toggle('vf-narrow-mediabin', w < 760 && !leftManuallyOpen);
    ctx.bus.emit('layoutChanged');
  }

  function setLeftCollapsed(collapsed) {
    leftManuallyOpen = !collapsed;
    root.classList.toggle('vf-left-collapsed', collapsed);
    updateResponsiveClasses();
  }
  function setRightCollapsed(collapsed) {
    rightManuallyOpen = !collapsed;
    root.classList.toggle('vf-right-collapsed', collapsed);
    updateResponsiveClasses();
  }

  leftEdge.addEventListener('click', () => setLeftCollapsed(false));
  rightEdge.addEventListener('click', () => setRightCollapsed(false));

  const observer = new ResizeObserver(updateResponsiveClasses);
  observer.observe(root);

  return {
    toolbarSlot,
    leftSlot,
    rightSlot,
    monitorSlot,
    transportSlot,
    timelineSlot,
    statusSlot,
    setLeftCollapsed,
    setRightCollapsed,
    destroy() {
      observer.disconnect();
    },
  };
}
