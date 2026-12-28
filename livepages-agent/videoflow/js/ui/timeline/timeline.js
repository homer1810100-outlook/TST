/**
 * VideoFlow — сборка таймлайна: инструменты, обзор, регионы, линейка, дорожки, плейхед.
 */

import { el, clear, t } from '../dom.js?v=vf20261226f';
import { icon } from '../icons.js?v=vf20261226f';
import { createGeometry } from './geometry.js?v=vf20261226f';
import { createRuler } from './ruler.js?v=vf20261226f';
import { createOverview } from './overview.js?v=vf20261226f';
import { createRenderer } from './renderer.js?v=vf20261226f';
import { createInteraction } from './interaction.js?v=vf20261226f';
import { trackHeaderMenu } from '../contextMenu.js?v=vf20261226f';
import { projectDuration, formatTimecode, clipTimelineEnd, EPS } from '../../core/time.js?v=vf20261226f';

export function createTimeline(ctx) {
  const geo = createGeometry();

  /* ─── Высота дорожек (TL-01): видовое состояние, не модель проекта ─── */
  const trackHeights = new Map();
  const TRACK_H_MIN = 30; // п. 23: минимальная высота дорожки 30 px
  const TRACK_H_MAX = 240;
  const defaultTrackH = (track) => (track.type === 'video' ? 72 : 60); // --vf-lane-*-h
  const getTrackHeight = (track) => trackHeights.get(track.id) ?? defaultTrackH(track);

  function applyTrackHeights() {
    for (const track of ctx.state.project.tracks || []) {
      const h = `${getTrackHeight(track)}px`;
      const header = trackHeadersEl.querySelector(`[data-track-id="${track.id}"]`);
      if (header) header.style.height = h;
      const lane = lanesEl.querySelector(`[data-track-id="${track.id}"]`);
      if (lane) lane.style.height = h;
    }
    redraw();
  }

  /* ─── Полоса инструментов таймлайна ─── */
  const toolButtons = {};
  function toolBtn(tool, iconName, title, shortcut, enabled = true) {
    const b = el('button', {
      class: `vf-btn vf-btn-icon${ctx.state.tool === tool ? ' vf-active' : ''}`,
      title: shortcut ? `${title} (${shortcut})` : title,
      disabled: !enabled,
    }, [icon(iconName, 14)]);
    if (enabled) {
      b.addEventListener('click', () => {
        ctx.api.setTool(tool);
      });
    }
    toolButtons[tool] = b;
    return b;
  }

  const snapBtn = el('button', {
    class: `vf-btn vf-btn-icon${ctx.state.snap ? ' vf-active' : ''}`,
    title: 'Snap (N) — прилипание к границам',
  }, [icon('snap', 14)]);
  snapBtn.addEventListener('click', () => ctx.api.toggleSnap());

  const rippleBtn = el('button', {
    class: 'vf-btn vf-btn-icon',
    title: 'Ripple: target — сдвиг только затронутых дорожек (нажмите для all)',
  }, [icon('ripple', 14)]);
  rippleBtn.addEventListener('click', () => ctx.api.toggleRippleMode());

  const splitBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Разрезать по плейхеду (S)' }, [icon('scissors', 14)]);
  splitBtn.addEventListener('click', () => ctx.api.splitAtPlayhead());
  const deleteBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Удалить со сдвигом (Delete)' }, [icon('deleteIcon', 14)]);
  deleteBtn.addEventListener('click', () => ctx.api.deleteSelection());
  const rippleDeleteBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Удалить с разрывом (Shift+Delete)' }, [icon('rippleDelete', 14)]);
  rippleDeleteBtn.addEventListener('click', () => ctx.api.deleteSelection('none'));
  const mergeBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Склеить' }, [icon('merge', 14)]);
  mergeBtn.addEventListener('click', () => ctx.api.mergeSelection());
  const transitionBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Выберите два соседних видеоклипа на одной дорожке', disabled: true }, [icon('transition', 14)]);
  function selectedTransitionPair() {
    const ids = ctx.state.selection.clipIds || [];
    if (ids.length !== 2) return null;
    for (const track of ctx.state.project.tracks || []) {
      if (track.type !== 'video') continue;
      const clips = (track.clips || []).filter((clip) => ids.includes(clip.id));
      if (clips.length !== 2 || clips.some((clip) => clip.kind !== 'video')) continue;
      clips.sort((a, b) => a.timelineStart - b.timelineStart);
      if (Math.abs(clipTimelineEnd(clips[0]) - clips[1].timelineStart) <= EPS) {
        return { left: clips[0], right: clips[1] };
      }
    }
    return null;
  }
  function syncTransitionButton() {
    const pair = selectedTransitionPair();
    transitionBtn.disabled = !pair;
    transitionBtn.title = t(pair ? 'Создать переход' : 'Выберите два соседних видеоклипа на одной дорожке', ctx.state.locale);
  }
  transitionBtn.addEventListener('click', () => {
    const pair = selectedTransitionPair();
    if (pair) ctx.api.createTransition(pair.left.id, pair.right.id);
  });

  const zoomValue = el('span', { class: 'vf-zoom-value', text: '60 px/с' });
  const zoomInBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Увеличить масштаб' }, [icon('zoomIn', 14)]);
  const zoomOutBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Уменьшить масштаб' }, [icon('zoomOut', 14)]);
  const fitBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Вписать проект целиком' }, [icon('fitProject', 14)]);
  const fitSelBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Вписать выделение' }, [icon('fitSelection', 14)]);

  const toolsBar = el('div', { class: 'vf-timeline-toolbar' }, [
    toolBtn('select', 'select', 'Выбор', 'V'),
    toolBtn('range', 'range', 'Диапазон', 'G'),
    toolBtn('knife', 'knife', 'Нож', 'B'),
    toolBtn('hand', 'hand', 'Рука', 'H'),
    el('div', { class: 'vf-sep' }),
    splitBtn,
    deleteBtn,
    rippleDeleteBtn,
    mergeBtn,
    transitionBtn,
    el('div', { class: 'vf-sep' }),
    snapBtn,
    rippleBtn,
    el('div', { class: 'vf-spacer' }),
    zoomValue,
    zoomOutBtn,
    zoomInBtn,
    fitBtn,
    fitSelBtn,
  ]);

  /* ─── Структура тела ─── */
  const overviewCanvas = el('canvas');
  const overviewEl = el('div', { class: 'vf-overview-strip' }, [overviewCanvas]);
  const regionsStripEl = el('div', { class: 'vf-regions-strip' });
  const rulerCanvas = el('canvas');
  const rulerEl = el('div', { class: 'vf-ruler' }, [rulerCanvas]);
  const lanesEl = el('div', { class: 'vf-lanes' });
  const lanesScrollEl = el('div', { class: 'vf-lanes-scroll' }, [lanesEl]);

  const playheadEl = el('div', { class: 'vf-playhead' });
  const cursorEl = el('div', { class: 'vf-cursor-line', style: { display: 'none' } });
  const snapGuideEl = el('div', { class: 'vf-snap-guide', style: { display: 'none' } });
  const rangeEl = el('div', { class: 'vf-range-overlay', style: { display: 'none' } });

  const viewportEl = el('div', { class: 'vf-timeline-viewport' }, [
    overviewEl,
    regionsStripEl,
    rulerEl,
    lanesScrollEl,
    playheadEl,
    cursorEl,
    snapGuideEl,
    rangeEl,
  ]);

  /* ─── Шапки дорожек ─── */
  const trackHeadersEl = el('div', { class: 'vf-track-headers' });
  const sideRegionsLabel = el('div', { class: 'vf-side-label vf-side-regions', text: 'Регионы' });
  const sideEl = el('div', { class: 'vf-timeline-side' }, [
    el('div', { class: 'vf-side-label vf-side-overview', text: 'Обзор' }),
    sideRegionsLabel,
    el('div', { class: 'vf-side-label vf-side-time', text: 'Время' }),
    trackHeadersEl,
  ]);

  const bodyEl = el('div', { class: 'vf-timeline-body' }, [sideEl, viewportEl]);
  const rootEl = el('div', { class: 'vf-timeline' }, [toolsBar, bodyEl]);

  /* ─── Подмодули ─── */
  const getState = () => ctx.state;
  const ruler = createRuler(rulerCanvas, geo, getState);
  const overview = createOverview(overviewCanvas, geo, getState);
  const renderer = createRenderer(ctx, geo, { lanesEl, regionsStripEl, lanesScrollEl, getTrackHeight });

  function redraw() {
    ruler.draw();
    overview.draw();
    renderer.updatePositions();
    // Высота полосы регионов растёт с числом рядов пересечений (TL-04).
    sideRegionsLabel.style.height = regionsStripEl.style.height || '18px';
    updateOverlays();
  }

  function fullRebuild() {
    renderTrackHeaders();
    renderer.renderAll();
    redraw();
    updateZoomLabel();
  }

  function renderTrackHeaders() {
    clear(trackHeadersEl);
    const project = ctx.state.project;
    const video = (project.tracks || []).filter((t) => t.type === 'video').sort((a, b) => (b.order || 0) - (a.order || 0));
    const audio = (project.tracks || []).filter((t) => t.type === 'audio').sort((a, b) => (a.order || 0) - (b.order || 0));
    for (const track of [...video, ...audio]) {
      const header = el('div', {
        class: `vf-track-header vf-track-${track.type}`,
        dataset: { trackId: track.id },
        style: { height: `${getTrackHeight(track)}px` },
      }, [
        el('div', { class: 'vf-track-name' }, [
          el('span', { text: track.name || 'Дорожка' }),
          el('span', { class: 'vf-track-type', text: track.type === 'video' ? 'видео' : 'аудио' }),
        ]),
        el('div', { class: 'vf-track-toggles' }, [
          el('button', {
            class: `vf-mini-btn${track.enabled === false ? '' : ' vf-on'}`,
            title: 'Включение/отключение дорожки',
            html: track.enabled === false
              ? '<svg width="12" height="12" viewBox="0 0 16 16"><path stroke="currentColor" fill="none" stroke-width="1.25" d="M3 3l10 10M6 4.5A6.4 6.4 0 0 1 8 4.2c3.9 0 6.2 3.8 6.2 3.8a11 11 0 0 1-2.1 2.4M4.3 5.8A11.3 11.3 0 0 0 1.8 8s2.3 4 6.2 4c.8 0 1.5-.1 2.1-.4"/></svg>'
              : '<svg width="12" height="12" viewBox="0 0 16 16"><path stroke="currentColor" fill="none" stroke-width="1.25" d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4S1.8 8 1.8 8z"/><circle stroke="currentColor" fill="none" stroke-width="1.25" cx="8" cy="8" r="1.8"/></svg>',
          }),
          el('button', {
            class: `vf-mini-btn${track.locked ? ' vf-on' : ''}`,
            title: track.locked ? 'Разблокировать дорожку' : 'Заблокировать дорожку',
            html: '<svg width="12" height="12" viewBox="0 0 16 16"><rect stroke="currentColor" fill="none" stroke-width="1.25" x="3.6" y="7" width="8.8" height="6.2"/><path stroke="currentColor" fill="none" stroke-width="1.25" d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7"/></svg>',
          }),
          track.type === 'audio'
            ? el('button', {
                class: `vf-mini-btn${track.muted ? '' : ' vf-on'}`,
                title: track.muted ? 'Включить звук дорожки (Mute)' : 'Mute дорожки',
                html: '<svg width="12" height="12" viewBox="0 0 16 16"><path stroke="currentColor" fill="none" stroke-width="1.25" d="M2.6 6h2.2L7.6 3.6v8.8L4.8 10H2.6zM10.2 6a2.8 2.8 0 0 1 0 4M12 4.4a5.2 5.2 0 0 1 0 7.2"/></svg>',
              })
            : null,
        ]),
      ]);
      // Переключатели дорожки (TL-03): включение и блокировка — один Undo.
      const headBtns = header.querySelectorAll('.vf-track-toggles .vf-mini-btn');
      headBtns[0].addEventListener('click', () => {
        const res = ctx.api.setTrack(track.id, { enabled: track.enabled === false });
        if (res && res.ok) ctx.bus.emit('status', track.enabled === false ? 'Дорожка включена' : 'Дорожка отключена');
      });
      headBtns[1].addEventListener('click', () => {
        const res = ctx.api.setTrack(track.id, { locked: !track.locked });
        if (res && res.ok) ctx.bus.emit('status', track.locked ? 'Дорожка разблокирована' : 'Дорожка заблокирована');
      });
      if (headBtns[2]) {
        // Mute дорожки (PLAY-04): громкость применяется через evaluate (п. 12.3).
        headBtns[2].addEventListener('click', () => {
          const res = ctx.api.setTrack(track.id, { muted: !track.muted });
          if (res && res.ok) ctx.bus.emit('status', track.muted ? 'Звук дорожки включён' : 'Дорожка замьючена');
        });
      }
      // Движок громкости дорожки (FIX-4): звук меняется на ходу (без операции),
      // фиксация значения — одна операция updateTrack при отпускании.
      if (track.type === 'audio') {
        const gainValue = typeof track.gain === 'number' ? track.gain : 1;
        const gainSlider = el('input', {
          class: 'vf-slider vf-track-gain',
          type: 'range',
          min: 0,
          max: 200,
          step: 1,
          value: String(Math.round(gainValue * 100)),
          title: `Громкость дорожки: ${Math.round(gainValue * 100)}% (0–200%, фиксация при отпускании)`,
        });
        gainSlider.addEventListener('input', () => {
          ctx.api.previewTrackGain(track.id, Number(gainSlider.value) / 100);
        });
        gainSlider.addEventListener('change', () => {
          const res = ctx.api.setTrackGain(track.id, Number(gainSlider.value) / 100);
          if (res && res.ok) {
            ctx.bus.emit('status', `Громкость дорожки «${track.name || track.id}»: ${gainSlider.value}%`);
          }
        });
        header.appendChild(gainSlider);
      }
      // Ручка изменения высоты дорожки (TL-01): перетаскивание, сброс — двойной клик.
      const resizeHandle = el('div', {
        class: 'vf-track-resize',
        title: 'Высота дорожки: перетащите (сброс — двойной клик)',
      });
      resizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        const startY = e.clientY;
        const h0 = getTrackHeight(track);
        const move = (ev) => {
          trackHeights.set(track.id, Math.min(TRACK_H_MAX, Math.max(TRACK_H_MIN, h0 + (ev.clientY - startY))));
          applyTrackHeights();
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          ctx.bus.emit('status', `Высота дорожки «${track.name || track.id}»: ${getTrackHeight(track)} px`);
          redraw();
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
      resizeHandle.addEventListener('dblclick', () => {
        trackHeights.delete(track.id);
        applyTrackHeights();
        ctx.bus.emit('status', 'Высота дорожки сброшена');
      });
      header.appendChild(resizeHandle);
      header.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'trackHeader', track });
      });
      trackHeadersEl.appendChild(header);
    }
    // Создание дорожек (TL-03, п. 8.1).
    const addRow = el('div', { class: 'vf-track-add-row' });
    for (const [type, label] of [['video', '+ видео'], ['audio', '+ аудио']]) {
      const b = el('button', { class: 'vf-mini-btn vf-track-add', title: `Добавить ${type === 'video' ? 'видео' : 'аудио'}дорожку`, text: label });
      b.addEventListener('click', () => {
        const res = ctx.api.addTrack(type);
        if (res && res.ok) ctx.bus.emit('status', 'Дорожка добавлена');
      });
      addRow.appendChild(b);
    }
    trackHeadersEl.appendChild(addRow);
  }

  /**
   * Вертикальная геометрия дорожек в порядке отображения (TL-03):
   * список { trackId, type, y, h } — используется жестом переноса между дорожками.
   */
  function trackLayout() {
    const project = ctx.state.project;
    const order = (t) => (t.order != null ? t.order : 0);
    const video = (project.tracks || []).filter((t) => t.type === 'video').sort((a, b) => order(b) - order(a));
    const audio = (project.tracks || []).filter((t) => t.type === 'audio').sort((a, b) => order(a) - order(b));
    const out = [];
    let y = 0;
    for (const track of [...video, ...audio]) {
      const h = getTrackHeight(track);
      out.push({ trackId: track.id, type: track.type, track, y, h });
      y += h;
    }
    return out;
  }

  /* ─── Накладки: плейхед, курсор, диапазон ─── */
  function updateOverlays() {
    const w = viewportEl.clientWidth;
    const x = geo.t2x(ctx.state.playhead);
    playheadEl.style.transform = `translateX(${Math.round(x)}px)`;
    playheadEl.style.display = x < -2 || x > w + 2 ? 'none' : 'block';

    const sel = ctx.state.selection;
    if (sel.range && sel.range.end > sel.range.start) {
      const x0 = geo.t2x(sel.range.start);
      const x1 = geo.t2x(sel.range.end);
      rangeEl.style.display = 'block';
      rangeEl.style.left = `${Math.round(x0)}px`;
      rangeEl.style.width = `${Math.max(1, Math.round(x1 - x0))}px`;
    } else {
      rangeEl.style.display = 'none';
    }
  }

  function updateZoomLabel() {
    const unit = ctx.state.locale === 'en' ? 'px/s' : 'px/с';
    zoomValue.textContent = `${geo.pxPerSec >= 10 ? Math.round(geo.pxPerSec) : geo.pxPerSec.toFixed(1)} ${unit}`;
  }

  /* ─── Навигация ─── */
  function zoomBy(factor) {
    geo.zoomAt(viewportEl.clientWidth / 2, factor, viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
    updateZoomLabel();
    redraw();
    ctx.bus.emit('zoom', geo.pxPerSec);
  }
  zoomInBtn.addEventListener('click', () => zoomBy(1.25));
  zoomOutBtn.addEventListener('click', () => zoomBy(1 / 1.25));
  fitBtn.addEventListener('click', () => {
    geo.fitProject(viewportEl.clientWidth, ctx.state.project);
    updateZoomLabel();
    redraw();
    ctx.bus.emit('zoom', geo.pxPerSec);
    ctx.bus.emit('status', 'Проект вписан целиком');
  });
  fitSelBtn.addEventListener('click', () => {
    const sel = ctx.state.selection;
    if (sel.range && sel.range.end > sel.range.start) {
      geo.fitRange(viewportEl.clientWidth, sel.range.start, sel.range.end, ctx.state.project);
    } else if (sel.clipIds.length) {
      let start = Infinity;
      let end = -Infinity;
      for (const track of ctx.state.project.tracks || []) {
        for (const clip of track.clips || []) {
          if (sel.clipIds.includes(clip.id)) {
            start = Math.min(start, clip.timelineStart);
            end = Math.max(end, clipTimelineEnd(clip));
          }
        }
      }
      if (start < end) geo.fitRange(viewportEl.clientWidth, start, end, ctx.state.project);
      else {
        ctx.bus.emit('status', 'Нечего вписывать: выделение пусто');
        return;
      }
    } else {
      ctx.bus.emit('status', 'Выделите клип или диапазон, чтобы вписать');
      return;
    }
    updateZoomLabel();
    redraw();
    ctx.bus.emit('zoom', geo.pxPerSec);
  });

  /* ─── Подписки ─── */
  ctx.bus.on('project', () => {
    fullRebuild();
    syncTransitionButton();
  });
  ctx.bus.on('selection', () => {
    renderer.updateSelectionClasses();
    updateOverlays();
    syncTransitionButton();
  });
  ctx.bus.on('locale', () => {
    syncTransitionButton();
    updateZoomLabel();
  });
  syncTransitionButton();
  ctx.bus.on('playhead', () => {
    // Автопрокрутка: плейхед не должен уезжать из видимой области (п. 19.5).
    const vw = viewportEl.clientWidth;
    const x = geo.t2x(ctx.state.playhead);
    if (x < 0 || x > vw) {
      geo.scrollToTime(ctx.state.playhead, vw);
      geo.clampScroll(vw, ctx.state.project, ctx.state.playhead);
      redraw();
      return;
    }
    updateOverlays();
  });
  ctx.bus.on('cursorTime', (t) => {
    const x = geo.t2x(t);
    if (x < 0 || x > viewportEl.clientWidth) {
      cursorEl.style.display = 'none';
      return;
    }
    cursorEl.style.display = 'block';
    cursorEl.style.transform = `translateX(${Math.round(x)}px)`;
    // Демонстрация Snap: направляющая у ближайшей границы клипа (порог 7 px).
    if (ctx.state.snap) {
      let best = null;
      let bestDx = 7;
      const snapPoints = [0, ctx.state.playhead];
      for (const track of ctx.state.project.tracks || []) {
        for (const clip of track.clips || []) {
          snapPoints.push(clip.timelineStart, clipTimelineEnd(clip));
        }
      }
      for (const region of ctx.state.project.regions || []) snapPoints.push(region.start, region.end);
      for (const sp of snapPoints) {
        const dx = Math.abs(geo.t2x(sp) - x);
        if (dx < bestDx) {
          bestDx = dx;
          best = sp;
        }
      }
      if (best != null) {
        snapGuideEl.style.display = 'block';
        snapGuideEl.style.transform = `translateX(${Math.round(geo.t2x(best))}px)`;
        return;
      }
    }
    snapGuideEl.style.display = 'none';
  });
  ctx.bus.on('theme', () => {
    // Кинолента, линейка и обзор рисуются в цветах темы — требуют перерисовки.
    redraw();
  });
  ctx.bus.on('zoom', () => {
    updateZoomLabel();
    redraw();
  });
  ctx.bus.on('scrollToTime', (t) => {
    geo.scrollToTime(t, viewportEl.clientWidth);
    redraw();
  });
  ctx.bus.on('fitRegion', (region) => {
    geo.fitRange(viewportEl.clientWidth, region.start, region.end, ctx.state.project);
    updateZoomLabel();
    redraw();
    ctx.bus.emit('status', `Регион «${region.name || '—'}» вписан в видимую область`);
  });
  ctx.bus.on('tool', () => {
    for (const [tool, btn] of Object.entries(toolButtons)) {
      btn.classList.toggle('vf-active', ctx.state.tool === tool);
    }
  });
  ctx.bus.on('snap', () => {
    snapBtn.classList.toggle('vf-active', ctx.state.snap);
    ctx.bus.emit('status', ctx.state.snap ? 'Snap включён' : 'Snap выключен');
  });

  ctx.bus.on('rippleMode', (mode) => {
    rippleBtn.classList.toggle('vf-active', mode === 'all');
    rippleBtn.title = mode === 'all'
      ? 'Ripple: all — сдвиг всего проекта (нажмите для target)'
      : 'Ripple: target — сдвиг только затронутых дорожек (нажмите для all)';
    ctx.bus.emit('status', `Ripple: ${mode === 'all' ? 'all — сдвиг всего проекта' : 'target — сдвиг затронутых дорожек'}`);
  });

  createInteraction(ctx, geo, {
    viewportEl,
    rulerEl,
    lanesScrollEl,
    lanesEl,
    overviewEl,
    trackLayout,
  }, redraw);

  // Синхронизация шапок дорожек с вертикальной прокруткой.
  lanesScrollEl.addEventListener('scroll', () => {
    trackHeadersEl.style.transform = `translateY(${-lanesScrollEl.scrollTop}px)`;
  });

  // Пересчёт при изменении размеров.
  const observer = new ResizeObserver(() => {
    geo.clampScroll(viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
    redraw();
  });
  observer.observe(viewportEl);

  fullRebuild();

  return {
    element: rootEl,
    redraw,
    fullRebuild,
    geo,
    destroy() {
      observer.disconnect();
    },
  };
}
