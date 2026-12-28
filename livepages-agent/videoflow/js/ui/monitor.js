/**
 * VideoFlow — Программный монитор (холст проекта).
 * STAGE 05 (PLAY-01): монитор получает кадры композиции от Playback
 * (js/playback/player.js рисует в канвас, п. 24.2: композиция Canvas 2D).
 * Переключение «Программа / Источник» (п. 24.1): просмотр источника только
 * читает проект и не создаёт операций (п. 4.2).
 */
import { el, clear } from '../ui/dom.js?v=vf20261226f';
import { frameDuration } from '../core/time.js?v=vf20261226f';

export function createMonitor(ctx) {
  const canvas = el('canvas', { class: 'vf-monitor-canvas' });
  const timecodeEl = el('div', { class: 'vf-monitor-timecode' });

  function makeModeBtn(label, mode) {
    const b = el('button', {
      type: 'button',
      class: 'vf-monitor-mode-btn',
      'data-mode': mode,
      'aria-pressed': 'false',
    }, label);
    b.addEventListener('click', () => ctx.api.setMonitorMode(mode));
    return b;
  }
  const programBtn = makeModeBtn('Программа', 'program');
  const sourceBtn = makeModeBtn('Источник', 'source');
  const fullscreenBtn = el('button', {
    type: 'button',
    class: 'vf-monitor-mode-btn',
    title: 'Полноэкранный просмотр (Esc — выход)',
  }, 'Полный экран');
  fullscreenBtn.addEventListener('click', () => {
    const target = stage;
    const req = (target && target.requestFullscreen) || (target && target.webkitRequestFullscreen);
    if (typeof req === 'function') {
      try {
        const p = req.call(target);
        if (p && typeof p.catch === 'function') {
          p.catch(() => ctx.bus.emit('status', 'Полноэкранный просмотр недоступен в этом окне'));
        }
        return;
      } catch {
        /* переход не удался — сообщим ниже */
      }
    }
    ctx.bus.emit('status', 'Полноэкранный просмотр недоступен в этом окне');
  });
  const frameBtn = el('button', {
    type: 'button',
    class: 'vf-monitor-mode-btn',
    title: 'Сохранение кадра: PNG-снимок текущего кадра монитора (FX-02)',
  }, 'Сохранить кадр');
  frameBtn.addEventListener('click', () => ctx.api.saveFrame());
  const modeBar = el('div', { class: 'vf-monitor-modes' }, [programBtn, sourceBtn, fullscreenBtn, frameBtn]);

  const blurOverlay = el('div', { class: 'vf-blur-rect', hidden: true });
  for (const h of ['nw', 'ne', 'se', 'sw']) {
    blurOverlay.appendChild(el('div', { class: `vf-blur-handle vf-blur-${h}`, dataset: { handle: h } }));
  }
  const stage = el('div', { class: 'vf-monitor-stage' }, [canvas, blurOverlay, modeBar]);

  /* ── Область размытия на мониторе (FX-04, п. 13.3) ── */

  function blurTarget() {
    const be = ctx.state.blurEdit;
    if (!be) return null;
    for (const track of ctx.state.project.tracks || []) {
      for (const clip of track.clips || []) {
        if (clip.id !== be.clipId) continue;
        const fx = (clip.effects || []).find((e) => e.id === be.effectId);
        return fx ? { be, fx } : null;
      }
    }
    return null;
  }

  function placeOverlay(rect) {
    if (!rect) {
      blurOverlay.hidden = true;
      return;
    }
    blurOverlay.hidden = false;
    blurOverlay.style.left = `${rect.x * 100}%`;
    blurOverlay.style.top = `${rect.y * 100}%`;
    blurOverlay.style.width = `${rect.width * 100}%`;
    blurOverlay.style.height = `${rect.height * 100}%`;
  }

  function updateBlurOverlay() {
    const t = blurTarget();
    placeOverlay(t && t.fx.params ? t.fx.params.rect : null);
  }

  /** Нормализованные координаты указателя по холсту: масштаб монитора учтён
   * через getBoundingClientRect (проверка координат при масштабировании). */
  function normPoint(e) {
    const r = canvas.getBoundingClientRect();
    const w = r.width || canvas.width;
    const h = r.height || canvas.height;
    return {
      x: Math.min(1, Math.max(0, (e.clientX - (r.width ? r.left : 0)) / w)),
      y: Math.min(1, Math.max(0, (e.clientY - (r.height ? r.top : 0)) / h)),
    };
  }

  const clampRect = (r) => {
    const x = Math.min(1, Math.max(0, r.x));
    const y = Math.min(1, Math.max(0, r.y));
    return {
      x,
      y,
      width: Math.min(0.999, Math.max(0.02, Math.min(r.width, 1 - x))),
      height: Math.min(0.999, Math.max(0.02, Math.min(r.height, 1 - y))),
    };
  };

  let blurDrag = null;
  stage.addEventListener('pointerdown', (e) => {
    const t = blurTarget();
    if (!t || e.button !== 0) return;
    if (e.target.closest && e.target.closest('.vf-monitor-modes')) return;
    e.preventDefault();
    const p = normPoint(e);
    const handle = e.target.dataset ? e.target.dataset.handle : null;
    const cur = t.fx.params && t.fx.params.rect ? { ...t.fx.params.rect } : null;
    let mode = 'create';
    if (handle) mode = handle;
    else if (cur && (e.target === blurOverlay || blurOverlay.contains(e.target))) mode = 'move';
    blurDrag = {
      mode,
      start: p,
      cur,
      rect: cur || { x: p.x, y: p.y, width: 0, height: 0 },
      clipId: t.be.clipId,
      effectId: t.be.effectId,
    };
    if (mode !== 'create') {
      placeOverlay(blurDrag.rect);
      ctx.api.previewBlurParams(blurDrag.clipId, blurDrag.effectId, { rect: blurDrag.rect });
    }
    const move = (ev) => {
      const d = blurDrag;
      if (!d) return;
      const q = normPoint(ev);
      let r2;
      if (d.mode === 'create') {
        r2 = {
          x: Math.min(d.start.x, q.x),
          y: Math.min(d.start.y, q.y),
          width: Math.abs(q.x - d.start.x),
          height: Math.abs(q.y - d.start.y),
        };
      } else if (d.mode === 'move') {
        r2 = {
          x: Math.min(1 - d.cur.width, Math.max(0, d.cur.x + (q.x - d.start.x))),
          y: Math.min(1 - d.cur.height, Math.max(0, d.cur.y + (q.y - d.start.y))),
          width: d.cur.width,
          height: d.cur.height,
        };
      } else {
        // Ресайз по углу: nw/ne/sw/se.
        const west = d.mode === 'nw' || d.mode === 'sw';
        const north = d.mode === 'nw' || d.mode === 'ne';
        const right = west ? d.cur.x + d.cur.width : Math.max(q.x, d.cur.x + 0.02);
        const bottom = north ? d.cur.y + d.cur.height : Math.max(q.y, d.cur.y + 0.02);
        const x2 = west ? Math.min(q.x, right - 0.02) : d.cur.x;
        const y2 = north ? Math.min(q.y, bottom - 0.02) : d.cur.y;
        r2 = {
          x: Math.min(1, Math.max(0, x2)),
          y: Math.min(1, Math.max(0, y2)),
          width: Math.min(1, right) - Math.min(1, Math.max(0, x2)),
          height: Math.min(1, bottom) - Math.min(1, Math.max(0, y2)),
        };
      }
      d.rect = r2;
      placeOverlay(r2);
      ctx.api.previewBlurParams(d.clipId, d.effectId, { rect: r2 }); // живой предпросмотр
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      const d = blurDrag;
      blurDrag = null;
      if (!d) return;
      if (d.mode === 'create' && (d.rect.width < 0.02 || d.rect.height < 0.02)) {
        ctx.api.previewBlurParams(d.clipId, d.effectId, null);
        updateBlurOverlay();
        return;
      }
      // Прямоугольник должен находиться внутри холста (п. 13.3).
      const r2 = clampRect(d.rect);
      ctx.api.updateBlurEffect(d.clipId, d.effectId, { params: { rect: r2 } });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  });
  const root = el('div', { class: 'vf-monitor' }, [stage, timecodeEl]);

  function layout() {
    const settings = ctx.state.project.settings || {};
    const canvasSettings = settings.canvas || {};
    const w = Number(canvasSettings.width) || 1920;
    const h = Number(canvasSettings.height) || 1080;
    // Растровый размер канваса = проектное разрешение; масштаб — CSS.
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    const ratio = h / w;
    stage.style.maxWidth = `calc((100vh - 170px) / ${ratio})`;
    stage.style.aspectRatio = `${w} / ${h}`;
  }

  function updateTimecode() {
    clear(timecodeEl).appendChild(document.createTextNode(format(ctx.state.playhead)));
  }

  function format(t) {
    // frameRate проекта — рациональное число {num, den} (FIX-4: было :NaN).
    const fd = frameDuration(ctx.state.project.settings?.frameRate);
    const fps = Math.max(1, Math.round(1 / fd));
    const total = Math.max(0, t || 0);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = Math.floor(total % 60);
    const frames = Math.min(fps - 1, Math.floor((total % 1) / fd + 1e-6));
    return [hours, minutes, seconds, frames].map((v) => String(v).padStart(2, '0')).join(':');
  }

  function updateMode() {
    const mode = ctx.api.getMonitorMode ? ctx.api.getMonitorMode() : 'program';
    for (const [btn, key] of [[programBtn, 'program'], [sourceBtn, 'source']]) {
      btn.setAttribute('aria-pressed', String(key === mode));
    }
  }

  layout();
  updateTimecode();
  updateMode();
  ctx.bus.on('project', () => {
    layout();
    updateTimecode();
    updateBlurOverlay();
  });
  ctx.bus.on('blurEdit', updateBlurOverlay);
  ctx.bus.on('playhead', updateTimecode);
  ctx.bus.on('monitorMode', updateMode);
  // Источник обновляется при выборе клипа/файла (FIX-4).
  ctx.bus.on('selection', () => ctx.api.refreshMonitor && ctx.api.refreshMonitor());
  ctx.bus.on('sourceRefresh', () => ctx.api.refreshMonitor && ctx.api.refreshMonitor());

  return {
    element: root,
    /** Канвас композиции для Playback (п. 24.2). */
    getCanvas: () => canvas,
    destroy() {
      root.remove();
    },
  };
}
