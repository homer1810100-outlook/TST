/**
 * VideoFlow — рендер дорожек и клипов таймлайна (п. 19.2–19.4).
 *
 * Все компоненты получают сведения о клипах и дорожках из данных модели проекта
 * (ограничение STAGE 01, п. 1.4). Тяжёлое содержимое (кинолента, волны) рисуется
 * только для видимых клипов (п. 3.5).
 *
 * Демонстрационные кадры и волны здесь НЕ генерируются: при отсутствии данных
 * показывается честное состояние недоступности (п. 25.3 — нельзя подменять
 * данные случайно сгенерированной волной в реальном проекте).
 */

import { el, clear } from '../dom.js?v=vf20261226f';
import { iconMarkup } from '../icons.js?v=vf20261226f';
import { clipTimelineDuration, clipTimelineEnd, envelopeValueAt, formatTimecode } from '../../core/time.js?v=vf20261226f';
import { clipFrameSlots, frameKey, frameSizeFor } from '../../media/frames.js?v=vf20261226f';
import { peaksForColumns } from '../../media/waves.js?v=vf20261226f';

/** Стабильный оттенок клипа по идентификатору ассета. */
function assetHue(assetId) {
  const s = String(assetId || 'x');
  let hash = 0;
  for (let i = 0; i < s.length; i++) hash = (hash * 31 + s.charCodeAt(i)) & 0xffff;
  return hash % 360;
}

function linkIdFor(project, clipId) {
  for (const link of project.links || []) {
    if ((link.clipIds || []).includes(clipId)) return link.id;
  }
  return null;
}

export function createRenderer(ctx, geo, viewportEls) {
  const { lanesEl, regionsStripEl, getTrackHeight } = viewportEls;
  const clipEls = new Map(); // clipId → { el, canvas, clip, track }
  let regionEls = [];

  /* ── Изменение границ региона перетаскиванием краёв (TL-04) ──
   * Превью — только DOM чипса; фиксация — одна операция updateRegion. */

  let regionResize = null;

  function regionSnapCandidates() {
    const pts = [0, ctx.state.playhead];
    for (const track of ctx.state.project.tracks || []) {
      for (const c of track.clips || []) pts.push(c.timelineStart, clipTimelineEnd(c));
    }
    for (const rg of ctx.state.project.regions || []) {
      if (!regionResize || rg.id !== regionResize.region.id) pts.push(rg.start, rg.end);
    }
    return pts;
  }

  function regionSnap(t) {
    const thresholdT = 7 / Math.max(geo.pxPerSec, 1e-9);
    let best = null;
    let bestDx = thresholdT;
    for (const sp of regionSnapCandidates()) {
      const dx = Math.abs(sp - t);
      if (dx < bestDx) {
        bestDx = dx;
        best = sp;
      }
    }
    return best;
  }

  /** Выделение региона (чипс/ПКМ): единая точка — модель + шина. */
  function selectRegion(region) {
    ctx.state.selection = { clipIds: [], regionIds: [region.id], transitionIds: [], range: ctx.state.selection.range };
    ctx.bus.emit('selection', ctx.state.selection);
  }

  function beginRegionResize(chip, region, edge, startX) {
    regionResize = { chip, region, edge, startX, moved: false };
    window.addEventListener('pointermove', onRegionResizeMove);
    window.addEventListener('pointerup', onRegionResizeUp);
    document.addEventListener('keydown', onRegionResizeKey, true);
  }

  function endRegionResize() {
    regionResize = null;
    window.removeEventListener('pointermove', onRegionResizeMove);
    window.removeEventListener('pointerup', onRegionResizeUp);
    document.removeEventListener('keydown', onRegionResizeKey, true);
  }

  function onRegionResizeKey(e) {
    if (e.key !== 'Escape' || !regionResize) return;
    e.stopPropagation();
    e.preventDefault();
    endRegionResize();
    updatePositions(); // модель не менялась — чипс возвращается в исходное положение
    ctx.bus.emit('status', 'Изменение границ отменено (Escape)');
  }

  function onRegionResizeMove(e) {
    if (!regionResize) return;
    const { chip, region, edge, startX } = regionResize;
    // Порог 5 px: микро-сдвиг обычного клика не должен превращаться в ресайз.
    if (Math.abs(e.clientX - startX) > 5) regionResize.moved = true;
    const dt = (e.clientX - startX) / geo.pxPerSec;
    let start = region.start;
    let end = region.end;
    if (edge === 'start') {
      start = Math.max(0, Math.min(end - 0.05, region.start + dt));
      const snap = regionSnap(start);
      if (snap != null && snap < end - 0.05 && snap >= 0) start = snap;
    } else {
      end = Math.max(start + 0.05, region.end + dt);
      const snap = regionSnap(end);
      if (snap != null && snap > start + 0.05) end = snap;
    }
    regionResize.preview = { start, end };
    chip.style.left = `${geo.t2x(start)}px`;
    chip.style.width = `${Math.max(4, (end - start) * geo.pxPerSec)}px`;
    chip.title = `${region.name || 'Регион'}: ${formatTimecode(start)}–${formatTimecode(end)}`;
  }

  function onRegionResizeUp() {
    if (!regionResize) return;
    const { chip, region, edge, moved, preview } = regionResize;
    endRegionResize();
    if (!moved || !preview) {
      updatePositions();
      return;
    }
    chip.dataset.resized = '1'; // подавить click-выделение после drag
    const patch = edge === 'start' ? { start: preview.start } : { end: preview.end };
    ctx.applyEdit('updateRegion', { regionId: region.id, patch });
    // Клик после drag подавлен — выделение передаём здесь, иначе оно
    // «залипает» на последнем созданном регионе (п. 11.2).
    selectRegion(region);
  }

  function trackOrder(track) {
    return track.order != null ? track.order : 0;
  }

  /** Порядок отображения: видеодорожки — высокий слой выше (V2 над V1), аудио — A1 выше A2. */
  function displayTracks(project) {
    const video = (project.tracks || [])
      .filter((t) => t.type === 'video')
      .sort((a, b) => trackOrder(b) - trackOrder(a));
    const audio = (project.tracks || [])
      .filter((t) => t.type === 'audio')
      .sort((a, b) => trackOrder(a) - trackOrder(b));
    return [...video, ...audio];
  }

  function renderAll() {
    const project = ctx.state.project;
    clear(lanesEl);
    clear(regionsStripEl);
    clipEls.clear();
    regionEls = [];
    lastSelSig = null; // новые узлы — классы выделения применяются заново

    const contentW = geo.contentWidth(viewportEls.lanesScrollEl.clientWidth, project, ctx.state.playhead);
    lanesEl.style.width = `${contentW}px`;

    for (const track of displayTracks(project)) {
      const lane = el('div', {
        class: `vf-lane vf-track-${track.type}${track.enabled === false ? ' vf-disabled' : ''}`,
        dataset: { trackId: track.id },
      });
      // Высота дорожки — видовое состояние (TL-01); по умолчанию CSS-переменная.
      if (getTrackHeight) lane.style.height = `${getTrackHeight(track)}px`;
      lane.style.width = `${contentW}px`;
      for (const clip of track.clips || []) {
        const clipEl = buildClipEl(track, clip);
        lane.appendChild(clipEl.el);
        clipEls.set(clip.id, { ...clipEl, clip, track });
      }
      // Контекстное меню дорожки/пустого места.
      lane.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.vf-clip') || e.target.closest('.vf-transition-band')) return;
        e.preventDefault();
        // Время клика — для меню промежутка (закрытие разрыва, вставка, TL-03).
        const at = Math.max(0, geo.x2t(e.clientX - lanesEl.getBoundingClientRect().left));
        ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'gap', trackId: track.id, at });
      });
      lanesEl.appendChild(lane);
    }

    // Регионы в отдельной полосе (п. 18: «Регионы | Именованные интервалы»).
    // Пересекающиеся регионы раскладываются по рядам (п. 11.2 — пересечения
    // разрешены и должны быть видны).
    const sorted = [...(project.regions || [])].sort((a, b) => a.start - b.start || a.end - b.end);
    const rowEnds = [];
    const rowOf = new Map();
    for (const region of sorted) {
      let row = rowEnds.findIndex((end) => end <= region.start + 1e-9);
      if (row === -1) {
        row = rowEnds.length;
        rowEnds.push(region.end);
      } else {
        rowEnds[row] = region.end;
      }
      rowOf.set(region.id, row);
    }
    const rowCount = Math.max(1, rowEnds.length);
    regionsStripEl.style.height = `${Math.max(18, rowCount * 14 + 4)}px`;
    for (const region of project.regions || []) {
      const row = rowOf.get(region.id) || 0;
      const selected = ctx.state.selection.regionIds.includes(region.id);
      const chip = el('div', {
        class: `vf-region-chip${selected ? ' vf-selected' : ''}`,
        text: region.name || 'Регион',
        title: `${region.name || 'Регион'}: ${formatTimecode(region.start)}–${formatTimecode(region.end)}`,
        style: {
          background: region.color || '#3B82F6',
          top: `${2 + row * 14}px`,
          height: '12px',
        },
        dataset: { regionId: region.id },
      });
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (chip.dataset.resized === '1') {
        delete chip.dataset.resized;
        return;
      }
      selectRegion(region);
    });
      chip.addEventListener('dblclick', () => ctx.bus.emit('fitRegion', region));
      chip.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        // ПКМ тоже выделяет регион (п. 11.2): меню действует на него, и
        // визуальное выделение обязано его сопровождать.
        selectRegion(region);
        ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'region', region });
      });
      // Изменение границ перетаскиванием краёв (TL-04): превью — DOM, фиксация
      // — одна операция updateRegion (один Undo).
      chip.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const rect = chip.getBoundingClientRect();
        // Детекция края: в реальном браузере — от rect; при нулевом rect (jsdom)
        // — от модельной позиции чипса, чтобы не зависеть от прокрутки.
        const originX = rect.width ? rect.left : parseFloat(chip.style.left || '0');
        const w = rect.width || (region.end - region.start) * geo.pxPerSec;
        // Узкий чипс (<24 px): зоны краёв (6 px) покрывают его целиком, и
        // обычный клик превращался в ресайз — выделение не менялось. Узкие
        // чипсы не растягиваются: клик всегда выделяет регион.
        if (w < 24) return;
        const localX = e.clientX - originX;
        let edge = null;
        if (localX <= 6) edge = 'start';
        else if (localX >= w - 6) edge = 'end';
        if (!edge) return;
        e.preventDefault();
        e.stopPropagation();
        beginRegionResize(chip, region, edge, e.clientX);
      });
      regionsStripEl.appendChild(chip);
      regionEls.push({ el: chip, region });
    }

    renderTransitions();
    updatePositions();
  }

  /* ── Огибающая и Fade (STAGE 06, FX-01; п. 12.2/12.4) ── */

  /** Геометрия клипа для жестов: rect; jsdom — из стилей и высоты дорожки. */
  function clipGeom(node, track) {
    const rect = node.getBoundingClientRect();
    return {
      w: rect.width || parseFloat(node.style.width) || 1,
      h: rect.height || (getTrackHeight ? getTrackHeight(track) : 0) || 1,
      left: rect.width ? rect.left : (parseFloat(node.style.left) || 0),
      top: rect.height ? rect.top : 0,
    };
  }
  const clampEnvV = (v) => Math.min(2, Math.max(0, v));
  /** X события → время клипа (0..dur). */
  function envX2t(e, dur, geom) {
    return Math.min(dur, Math.max(0, ((e.clientX - geom.left) / geom.w) * dur));
  }
  /** Y события → значение огибающей (0..2; верх — 2, низ — 0). */
  function envY2v(e, geom) {
    return clampEnvV(2 * (1 - (e.clientY - geom.top) / geom.h));
  }

  /** Перемещение точки: время зажато между соседями (п. 12.2 — без повторов). */
  function moveEnvelopePoint(env, oldTime, newTime, newValue) {
    const pts = env.map((p) => ({ ...p }));
    const idx = pts.findIndex((p) => Math.abs(p.time - oldTime) <= 1e-9);
    if (idx < 0) return pts;
    const lo = idx > 0 ? pts[idx - 1].time + 1e-6 : 0;
    const hi = idx < pts.length - 1 ? pts[idx + 1].time - 1e-6 : Infinity;
    pts[idx] = {
      time: Math.min(hi, Math.max(lo, newTime)),
      value: clampEnvV(newValue),
    };
    pts.sort((a, b) => a.time - b.time);
    return pts;
  }

  /** Жест точки огибающей: перетаскивание мышью (п. 12.4). */
  function beginEnvPointDrag(e, entry, dot, pt) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const { clip, track } = entry;
    const dur = Math.max(clipTimelineDuration(clip), 0.001);
    const geom = clipGeom(entry.el, track);
    const env0 = ((clip.audio && clip.audio.envelope) || []).map((p) => ({ ...p }));
    let last = env0;
    let moved = false;
    const move = (ev) => {
      moved = true;
      const t = envX2t(ev, dur, geom);
      const v = envY2v(ev, geom);
      last = moveEnvelopePoint(env0, pt.time, t, v);
      dot.style.left = `${(t / dur) * 100}%`;
      dot.style.top = `${(1 - clampEnvV(v) / 2) * 100}%`;
      ctx.api.previewClipEnvelope(clip.id, last); // звук меняется без операции
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) ctx.api.setClipEnvelope(clip.id, last); // фиксация — один Undo
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /** Жест выделенного участка (п. 12.4): граничные точки по краям диапазона. */
  function beginRangeEnvDrag(e, entry, range) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const { clip, track } = entry;
    const dur = Math.max(clipTimelineDuration(clip), 0.001);
    const geom = clipGeom(entry.el, track);
    const env0 = ctx.api.getClipEnvelope(clip.id);
    const grabV = envelopeValueAt(env0, envX2t(e, dur, geom));
    const v0 = envY2v(e, geom);
    let last = env0;
    let moved = false;
    const move = (ev) => {
      moved = true;
      const v = clampEnvV(grabV + (envY2v(ev, geom) - v0));
      const built = ctx.api.buildRangeEnvelope(clip.id, range, v);
      if (built.ok) {
        last = built.points;
        ctx.api.previewClipEnvelope(clip.id, last);
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) ctx.api.setClipEnvelope(clip.id, last);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  /** Жест ручки Fade (п. 12.4): верхние углы аудиоклипа. */
  function beginFadeDrag(e, entry, which) {
    if (e.button !== 0) return;
    const { clip, track } = entry;
    const isAudio = clip.kind === 'audio' || track.type === 'audio';
    if (!isAudio) {
      ctx.bus.emit('status', 'Fade видеоклипа — в FX-02');
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    const dur = Math.max(clipTimelineDuration(clip), 0.001);
    const geom = clipGeom(entry.el, track);
    const a = clip.audio || {};
    const start = { fadeIn: a.fadeIn || 0, fadeOut: a.fadeOut || 0 };
    let last = start;
    let moved = false;
    const move = (ev) => {
      moved = true;
      const t = envX2t(ev, dur, geom);
      last = which === 'in'
        ? { fadeIn: Math.min(dur, t), fadeOut: start.fadeOut }
        : { fadeIn: start.fadeIn, fadeOut: Math.min(dur, dur - t) };
      ctx.api.previewClipFades(clip.id, last); // затухание слышно без операции
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      if (moved) ctx.api.setClipFades(clip.id, last);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  function buildClipEl(track, clip) {
    const project = ctx.state.project;
    const asset = (project.assets || []).find((a) => a.id === clip.assetId);
    const hue = assetHue(clip.assetId || clip.id);
    const isAudio = clip.kind === 'audio' || track.type === 'audio';
    const baseColor = isAudio
      ? `hsl(${hue}, 32%, 38%)`
      : `hsl(${hue}, 34%, 44%)`;

    const node = el('div', {
      class: `vf-clip vf-clip-${isAudio ? 'audio' : 'video'}${clip.enabled === false ? ' vf-disabled-clip' : ''}`,
      dataset: { clipId: clip.id },
      title: `${asset ? asset.name : 'Клип'} (${formatTimecode(clipTimelineDuration(clip))})`,
      style: { background: baseColor },
    });

    // Canvas тяжёлого содержимого создаётся лениво в drawVisible (п. 3.5):
    // длинные проекты не держат в DOM по канвасу на каждый клип.

    node.appendChild(el('div', { class: 'vf-clip-label', text: asset ? asset.name : (clip.name || 'Клип') }));

    const meta = el('div', { class: 'vf-clip-meta' });
    if (clip.speed != null && clip.speed !== 1) {
      meta.appendChild(el('span', { class: 'vf-chip', html: `${iconMarkup('speed', 10)}${clip.speed}×` }));
    }
    if (linkIdFor(project, clip.id)) {
      meta.appendChild(el('span', { class: 'vf-chip', html: `${iconMarkup('link', 10)}link` }));
    }
    if (clip.kind === 'image') {
      meta.appendChild(el('span', { class: 'vf-chip', html: `${iconMarkup('image', 10)}img` }));
    }
    node.appendChild(meta);

    // Ручки трима (визуальные; интерактивность — STAGE 03).
    node.appendChild(el('div', { class: 'vf-trim-handle vf-trim-left', title: 'Трим (STAGE 03)' }));
    node.appendChild(el('div', { class: 'vf-trim-handle vf-trim-right', title: 'Трим (STAGE 03)' }));
    // Ручки Fade (STAGE 06, п. 12.4): перетаскивание верхних углов аудиоклипа.
    const entry = { clip, track, el: node };
    const fadeInHandle = el('div', {
      class: 'vf-fade-handle vf-fade-in',
      title: 'Fade In: перетащите вправо (затухание появления)',
    });
    const fadeOutHandle = el('div', {
      class: 'vf-fade-handle vf-fade-out',
      title: 'Fade Out: перетащите влево (затухание исчезновения)',
    });
    fadeInHandle.addEventListener('pointerdown', (e) => beginFadeDrag(e, entry, 'in'));
    fadeOutHandle.addEventListener('pointerdown', (e) => beginFadeDrag(e, entry, 'out'));
    node.appendChild(fadeInHandle);
    node.appendChild(fadeOutHandle);

    // Огибающая (FX-01, п. 12.4): линия — на канвасе, точки — поверх клипа.
    if (isAudio) {
      const envLayer = el('div', {
        class: 'vf-env-layer',
        title: 'Огибающая: двойной клик — точка; точку можно перетащить; с выделенным участком (I/O) перетаскивание меняет его громкость',
      });
      const env = (clip.audio && clip.audio.envelope) || [];
      const dur = Math.max(clipTimelineDuration(clip), 0.001);
      for (const pt of env) {
        const dot = el('div', {
          class: 'vf-env-point',
          title: `Точка: ${pt.time.toFixed(2)} с → ${Math.round(pt.value * 100)}%`,
          style: {
            left: `${(pt.time / dur) * 100}%`,
            top: `${(1 - clampEnvV(pt.value) / 2) * 100}%`,
          },
        });
        dot.addEventListener('pointerdown', (e) => beginEnvPointDrag(e, entry, dot, pt));
        dot.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'envelope', clip, point: pt });
        });
        envLayer.appendChild(dot);
      }
      envLayer.addEventListener('dblclick', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const geom = clipGeom(node, track);
        ctx.api.addEnvelopePoint(clip.id, envX2t(e, dur, geom), envY2v(e, geom));
      });
      envLayer.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        if (e.target.classList && e.target.classList.contains('vf-env-point')) return;
        const range = ctx.state.selection.range;
        if (!range) return; // без диапазона — обычное выделение клипа
        beginRangeEnvDrag(e, entry, range);
      });
      node.appendChild(envLayer);
    }

    node.addEventListener('mouseenter', () => node.classList.add('vf-hover'));
    node.addEventListener('mouseleave', () => node.classList.remove('vf-hover'));

    node.addEventListener('click', (e) => {
      e.stopPropagation();
      const sel = ctx.state.selection;
      const ids = e.ctrlKey || e.metaKey
        ? sel.clipIds.includes(clip.id)
          ? sel.clipIds.filter((id) => id !== clip.id)
          : [...sel.clipIds, clip.id]
        : [clip.id];
      ctx.state.selection = { clipIds: ids, regionIds: [], transitionIds: [], range: sel.range };
      ctx.bus.emit('selection', ctx.state.selection);
      ctx.bus.emit('status', `Выделен клип: ${asset ? asset.name : clip.id}`);
    });

    node.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      ctx.bus.emit('contextMenu', {
        x: e.clientX,
        y: e.clientY,
        kind: isAudio ? 'audioClip' : 'videoClip',
        clip,
        track,
      });
    });

    return { el: node, canvas: null };
  }

  function renderTransitions() {
    const project = ctx.state.project;
    for (const tr of project.transitions || []) {
      const left = findClip(tr.leftClipId);
      if (!left) continue;
      const start = clipTimelineEnd(left.clip) - (tr.duration || 0);
      const band = el('div', {
        class: 'vf-transition-band',
        title: `Переход ${tr.type || ''} ${formatTimecode(tr.duration || 0)}`,
        dataset: { transitionId: tr.id },
      }, [el('span', { text: tr.type || 'переход' })]);
      const lane = lanesEl.querySelector(`[data-track-id="${tr.trackId}"]`) || left.el.parentElement;
      if (!lane) continue;
      lane.appendChild(band);
      band.style.left = `${geo.t2x(start)}px`;
      band.style.width = `${Math.max(6, (tr.duration || 0) * geo.pxPerSec)}px`;
      band.addEventListener('click', (e) => {
        e.stopPropagation();
        ctx.state.selection = { clipIds: [], regionIds: [], transitionIds: [tr.id], range: ctx.state.selection.range };
        ctx.bus.emit('selection', ctx.state.selection);
      });
      band.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'transition', transition: tr });
      });
    }
  }

  function findClip(clipId) {
    const entry = clipEls.get(clipId);
    return entry || null;
  }

  /** Обновление положений без пересборки DOM (зум, скролл). */
  function updatePositions() {
    const project = ctx.state.project;
    const contentW = geo.contentWidth(viewportEls.lanesScrollEl.clientWidth, project, ctx.state.playhead);
    lanesEl.style.width = `${contentW}px`;
    for (const lane of lanesEl.children) lane.style.width = `${contentW}px`;

    for (const [id, entry] of clipEls) {
      const x0 = geo.t2x(entry.clip.timelineStart);
      const w = Math.max(2, clipTimelineDuration(entry.clip) * geo.pxPerSec);
      // П. 3.5: неизменённые значения не перезаписываются (движение плейхеда
      // не трогает геометрию; скролл меняет только left).
      const left = `${x0}px`;
      const width = `${w}px`;
      if (entry.el.style.left !== left) entry.el.style.left = left;
      if (entry.el.style.width !== width) entry.el.style.width = width;
    }
    for (const { el: chip, region } of regionEls) {
      const left = `${geo.t2x(region.start)}px`;
      const width = `${Math.max(4, (region.end - region.start) * geo.pxPerSec)}px`;
      if (chip.style.left !== left) chip.style.left = left;
      if (chip.style.width !== width) chip.style.width = width;
    }
    for (const band of lanesEl.querySelectorAll('.vf-transition-band')) {
      const tr = (project.transitions || []).find((t) => t.id === band.dataset.transitionId);
      if (!tr) continue;
      const left = findClip(tr.leftClipId);
      if (!left) continue;
      const start = clipTimelineEnd(left.clip) - (tr.duration || 0);
      const bandLeft = `${geo.t2x(start)}px`;
      const bandWidth = `${Math.max(6, (tr.duration || 0) * geo.pxPerSec)}px`;
      if (band.style.left !== bandLeft) band.style.left = bandLeft;
      if (band.style.width !== bandWidth) band.style.width = bandWidth;
    }
    updateSelectionClasses();
    drawVisible();
  }

  let lastSelSig = null;
  function updateSelectionClasses() {
    const sel = ctx.state.selection;
    const project = ctx.state.project;
    const linked = new Set();
    for (const link of project.links || []) {
      const ids = link.clipIds || [];
      if (ids.some((id) => sel.clipIds.includes(id))) {
        for (const id of ids) linked.add(id);
      }
    }
    // П. 3.5: при скролле/плейхеде выделение не меняется — классы не переписываются.
    const sig = `${sel.clipIds.join(',')}|${sel.transitionIds.join(',')}|${sel.regionIds.join(',')}|${[...linked].join(',')}`;
    if (sig === lastSelSig) return;
    lastSelSig = sig;
    for (const [id, entry] of clipEls) {
      entry.el.classList.toggle('vf-selected', sel.clipIds.includes(id));
      entry.el.classList.toggle('vf-selected-linked', !sel.clipIds.includes(id) && linked.has(id));
    }
    for (const { el: chip, region } of regionEls) {
      chip.classList.toggle('vf-selected', sel.regionIds.includes(region.id));
    }
    for (const band of lanesEl.querySelectorAll('.vf-transition-band')) {
      band.classList.toggle('vf-selected', sel.transitionIds.includes(band.dataset.transitionId));
    }
  }

  /** Отрисовка тяжёлого содержимого только для видимых клипов. */
  function drawVisible() {
    const scrollEl = viewportEls.lanesScrollEl;
    const viewLeft = geo.scrollX;
    const viewRight = geo.scrollX + scrollEl.clientWidth;

    for (const [id, entry] of clipEls) {
      const x0 = entry.clip.timelineStart * geo.pxPerSec;
      const w = clipTimelineDuration(entry.clip) * geo.pxPerSec;
      const visible = x0 + w > viewLeft - 200 && x0 < viewRight + 200;
      if (!visible) {
        if (entry.el.style.visibility !== 'hidden') entry.el.style.visibility = 'hidden';
        // Память длинного проекта: канвас невидимого клипа удаляется из DOM (п. 3.5).
        if (entry.canvas) {
          entry.canvas.remove();
          entry.canvas = null;
          entry.drawn = false;
        }
        continue;
      }
      if (entry.el.style.visibility === 'hidden') entry.el.style.visibility = 'visible';
      paintEntry(entry, w);
      requestClipFrames(entry, x0, viewLeft, viewRight);
      requestClipWave(entry);
    }
  }

  /** Запрос волны источника аудиоклипа (MEDIA-03, п. 25.3). Один расчёт на
   * ассет (дедуп в провайдере); приход результата — перерисовка клипа. */
  function requestClipWave(entry) {
    const waves = ctx.waves;
    const clip = entry.clip;
    const isAudio = clip.kind === 'audio' || entry.track.type === 'audio';
    if (!isAudio || !waves || !ctx.mediaStore || !ctx.mediaStore.has(clip.assetId)) return;
    const liveAsset = (ctx.state.project.assets || []).find((a) => a.id === clip.assetId);
    if (!liveAsset) return; // offline: ассет удалён — ресурсы на него не тратим (п. 26.4)
    const known = waves.store.get(clip.assetId);
    if (known && known.status !== 'loading') return; // статус уже известен и отрисован
    if (entry.waveReq) return; // запрос уже в полёте — не копим подписчиков
    entry.waveReq = true;
    const asset = (ctx.state.project.assets || []).find((a) => a.id === clip.assetId);
    waves.request(clip.assetId, asset, () => {
      entry.waveReq = false;
      const live = clipEls.get(clip.id);
      if (!live || !live.canvas) return; // устаревшая цель (п. 25.3)
      live.drawn = false;
      live.drawnStamp = null;
      paintEntry(live, clipTimelineDuration(live.clip) * geo.pxPerSec);
    });
  }

  /** Покраска канваса клипа: ленивое создание (п. 3.5), кламп, штамп против
   * повторной тяжёлой отрисовки. */
  function paintEntry(entry, w) {
    const dpr = window.devicePixelRatio || 1;
    if (!entry.canvas) {
      const canvas = el('canvas', { class: 'vf-clip-canvas' });
      entry.el.insertBefore(canvas, entry.el.firstChild);
      entry.canvas = canvas;
      entry.drawn = false;
    }
    const cssW = Math.max(2, w);
    // Кламп высоты: защита от петли canvas ↔ родитель при отсутствии стилей.
    const cssH = Math.min(Math.max(entry.el.clientHeight || 60, 12), 240);
    const pxW = Math.min(4000, Math.round(cssW * dpr));
    const pxH = Math.round(cssH * dpr);
    const canvas = entry.canvas;
    const resized = canvas.width !== pxW || canvas.height !== pxH;
    if (resized) {
      canvas.width = pxW;
      canvas.height = pxH;
    }
    // Тяжёлое содержимое не перерисовывается повторно: прокрутка и движение
    // плейхеда не меняют ни размер, ни модель клипа (п. 3.5).
    const stamp = `${cssW}|${cssH}`;
    if (!resized && entry.drawn && entry.drawnStamp === stamp) return;
    const c = canvas.getContext('2d');
    // Координаты рисования (CSS-пиксели) масштабируются на ФАКТИЧЕСКИЙ битмап:
    // при клампе pxW ≤ 4000 (п. 3.5) прежний setTransform(dpr) рисовал мимо
    // холста, и готовый канвас растягивался — кинолента «ломалась» при зуме.
    c.setTransform(pxW / cssW, 0, 0, pxH / cssH, 0, 0);
    drawClipContent(c, cssW, cssH, entry);
    entry.drawn = true;
    entry.drawnStamp = stamp;
  }

  /** Запрос кадров киноленты видимого клипа (MEDIA-02, п. 25.1–25.2):
   * только недостающие слоты в окне видимости (±200px); приоритет 2 —
   * видимая область, 3 — запас; кэш-попадания не перезапрашиваются.
   * Приход кадра — точечная перерисовка клипа; исчезнувшие цели игнорируются. */
  function requestClipFrames(entry, x0, viewLeft, viewRight) {
    const frames = ctx.frames;
    if (!frames || !ctx.mediaStore || !ctx.mediaStore.has(entry.clip.assetId)) return;
    const asset = (ctx.state.project.assets || []).find((a) => a.id === entry.clip.assetId);
    if (!asset) return; // offline: ассет удалён — ресурсы на него не тратим (п. 26.4)
    const kind = asset ? asset.kind : entry.clip.kind;
    if (kind === 'audio' || entry.clip.kind === 'audio') return; // кадры не нужны, волна — отдельно
    const w = Math.max(2, clipTimelineDuration(entry.clip) * geo.pxPerSec);
    for (const slot of clipFrameSlots(entry.clip, w, filmCell(entry))) {
      const sx = x0 + slot.x;
      if (sx + slot.w < viewLeft - 200 || sx > viewRight + 200) continue;
      const size = frameSizeFor(slot.w, window.devicePixelRatio || 1);
      const key = slotKey(entry, slot, size);
      if (frames.cache.has(key)) continue;
      const inView = sx + slot.w > viewLeft && sx < viewRight;
      entry.frameState = 'loading'; // честное состояние киноленты (п. 19.3)
      frames.request({
        assetId: entry.clip.assetId,
        fingerprint: asset && asset.fingerprint,
        time: slot.time,
        width: size.width,
        height: size.height,
        streamId: entry.clip.streamId,
        kind,
        fit: 'cover',
        priority: inView ? 2 : 3,
      }, (frame) => {
        if (frame) entry.frameState = 'ok';
        else if (entry.frameState !== 'ok') entry.frameState = 'failed';
        const live = clipEls.get(entry.clip.id);
        if (!live || !live.canvas) return; // устаревший результат (п. 25.2)
        live.drawn = false;
        live.drawnStamp = null;
        paintEntry(live, clipTimelineDuration(live.clip) * geo.pxPerSec);
      });
    }
  }

  function drawClipContent(c, w, h, entry) {
    const { clip, track } = entry;
    const isAudio = clip.kind === 'audio' || track.type === 'audio';
    c.clearRect(0, 0, w, h);

    // Состояние offline (п. 19.2/19.4, 26.4): источник удалён либо его файл
    // отсутствует. Клип сохраняется, ресурсы не тратятся, замена — через relink.
    const offline = isClipOffline(entry);
    entry.el.classList.toggle('vf-clip-offline', offline);

    if (isAudio) {
      drawWave(c, w, h, entry);
      drawEnvelope(c, w, h, clip);
    } else {
      const real = !offline && drawRealFrames(c, w, h, entry);
      if (!real) drawFilmstrip(c, w, h, entry);
      drawFadeCurve(c, w, h, clip);
      // Честные состояния киноленты (п. 19.3) — классы для UI и тестов.
      for (const k of ['vf-frame-loading', 'vf-frame-ok', 'vf-frame-failed']) {
        entry.el.classList.remove(k);
      }
      if (offline) entry.el.classList.add('vf-frame-failed');
      else if (real) entry.el.classList.add('vf-frame-ok');
      else entry.el.classList.add(entry.frameState === 'failed' ? 'vf-frame-failed' : 'vf-frame-loading');
    }
    if (offline) drawOfflineMark(c, w, h, clip);
  }

  /** Offline: ассет удалён из проекта (п. 10.2) либо его файл не зарегистрирован
   * в Media Store (п. 26.4 «Работа с отсутствующими файлами»). */
  function isClipOffline(entry) {
    const assetId = entry.clip.assetId;
    if (!assetId) return false;
    const asset = (ctx.state.project.assets || []).find((a) => a.id === assetId);
    if (!asset) return true;
    return !!(ctx.mediaStore && !ctx.mediaStore.has(assetId));
  }

  /** Явная отметка offline на клипе (п. 25.3: не подменять состояние декором). */
  function drawOfflineMark(c, w, h, clip) {
    c.save();
    c.fillStyle = 'rgba(120, 20, 20, 0.28)';
    c.fillRect(0, 0, w, h);
    c.strokeStyle = 'rgba(255, 120, 120, 0.5)';
    c.lineWidth = 1;
    for (let x = -h; x < w; x += 8) {
      c.beginPath();
      c.moveTo(x, h);
      c.lineTo(x + h, 0);
      c.stroke();
    }
    if (w > 64) {
      c.fillStyle = 'rgba(255, 200, 200, 0.92)';
      c.font = 'bold 10px "Segoe UI", Tahoma, sans-serif';
      c.textBaseline = 'middle';
      c.textAlign = 'center';
      c.fillText('offline', Math.min(w / 2, 36), h / 2);
      c.textAlign = 'left';
    }
    c.restore();
  }

  /** Ключ кадра слота для клипа entry (п. 25.2: ассет+fingerprint+время+размер+поток). */
  function slotKey(entry, slot, size) {
    const asset = (ctx.state.project.assets || []).find((a) => a.id === entry.clip.assetId);
    return frameKey({
      assetId: entry.clip.assetId,
      fingerprint: asset && asset.fingerprint,
      time: slot.time,
      width: size.width,
      height: size.height,
      streamId: entry.clip.streamId,
    });
  }

  /** Ширина ячейки киноленты: кадр 16:9 на всю высоту клипа — без «слайсов»
   * из узких вертикальных полос (кадры оставались читаемыми при любом зуме). */
  function filmCell(entry) {
    const cssH = Math.min(Math.max(entry.el.clientHeight || 60, 12), 240);
    return Math.max(48, Math.round((cssH * 16) / 9));
  }

  /** Отрисовка киноленты из реально извлечённых кадров (MEDIA-02).
   * Возвращает false, если в кэше нет ни одного кадра (процедурный фолбэк). */
  function drawRealFrames(c, w, h, entry) {
    const frames = ctx.frames;
    if (!frames || !ctx.mediaStore || !ctx.mediaStore.has(entry.clip.assetId)) return false;
    const slots = clipFrameSlots(entry.clip, w, filmCell(entry));
    const cached = slots.map((s) => frames.cache.get(slotKey(entry, s, frameSizeFor(s.w, window.devicePixelRatio || 1))));
    if (!cached.some(Boolean)) return false;
    c.fillStyle = '#101014';
    c.fillRect(0, 0, w, h);
    slots.forEach((s, i) => {
      const frame = cached[i];
      const x = Math.round(s.x);
      const sw = Math.ceil(s.w);
      if (!frame) {
        c.fillStyle = '#1c1c22';
        c.fillRect(x, 0, sw, h);
        return;
      }
      // Кадр без растяжения: cover-кроп в границах слота (п. 7.1 агента).
      c.save();
      c.beginPath();
      c.rect(x, 0, sw, h);
      c.clip();
      const fw = frame.width || 96;
      const fh = frame.height || 54;
      const scale = Math.max(sw / fw, h / fh);
      const dw = fw * scale;
      const dh = fh * scale;
      c.drawImage(frame, x + (sw - dw) / 2, (h - dh) / 2, dw, dh);
      c.restore();
    });
    // Разделители слотов — тонкая сетка поверх кадров.
    c.strokeStyle = 'rgba(0,0,0,0.35)';
    c.lineWidth = 1;
    c.beginPath();
    for (let i = 1; i < slots.length; i++) {
      const x = Math.round(slots[i].x) + 0.5;
      c.moveTo(x, 0);
      c.lineTo(x, h);
    }
    c.stroke();
    return true;
  }

  /**
   * Кинолента: при отсутствии кадров — нейтральное заполнение (п. 19.3).
   * Запрещено имитировать киноленту повторением одной миниатюры. Состояние
   * обозначается честно: кадры строятся / кадры недоступны / источник offline.
   */
  function drawFilmstrip(c, w, h, entry) {
    const clip = entry.clip;
    const hue = assetHue(clip.assetId || clip.id);
    c.fillStyle = `hsl(${hue}, 28%, 34%)`;
    c.fillRect(0, 0, w, h);
    // Разделители «кадров» — структурная сетка, а не ложная кинолента.
    c.strokeStyle = 'rgba(255,255,255,0.10)';
    c.lineWidth = 1;
    const cell = 42;
    c.beginPath();
    for (let x = cell; x < w; x += cell) {
      c.moveTo(Math.round(x) + 0.5, 14);
      c.lineTo(Math.round(x) + 0.5, h);
    }
    c.stroke();
    if (w > 90 && h > 34) {
      c.fillStyle = 'rgba(255,255,255,0.55)';
      c.font = '10px "Segoe UI", Tahoma, sans-serif';
      c.textBaseline = 'bottom';
      const hasFile = !!(ctx.mediaStore && ctx.mediaStore.has(clip.assetId));
      const knownAsset = (ctx.state.project.assets || []).some((a) => a.id === clip.assetId);
      let text = 'кадры строятся…';
      if (!knownAsset || !hasFile) text = 'источник offline — relink восстановит кадры';
      else if (entry.frameState === 'failed') text = 'кадры недоступны (формат не декодируется)';
      c.fillText(text, 6, h - 4);
    }
  }

  /** Волна: реальные данные или явное состояние недоступности (п. 25.3). */
  /** Волна аудиоклипа (MEDIA-03, п. 4.3, 25.3): реальные амплитуды источника
   * с выборкой под ширину клипа (и его скорость — через геометрию); состояния
   * загрузки/недоступности обозначаются явно, ложная волна не рисуется. */
  function drawWave(c, w, h, entry) {
    const { clip } = entry;
    const hue = assetHue(clip.assetId || clip.id);
    c.fillStyle = `hsl(${hue}, 24%, 28%)`;
    c.fillRect(0, 0, w, h);
    const mid = h / 2;

    const waves = ctx.waves;
    const hasFile = !!(ctx.mediaStore && ctx.mediaStore.has(clip.assetId));
    const state = hasFile && waves ? waves.store.get(clip.assetId) : null;

    // Честные индикаторы состояния на клипе (п. 25.3).
    for (const k of ['vf-wave-loading', 'vf-wave-ok', 'vf-wave-unavailable']) {
      entry.el.classList.remove(k);
    }
    if (hasFile && waves) {
      if (state && state.status === 'ok') entry.el.classList.add('vf-wave-ok');
      else if (state && state.status === 'unavailable') entry.el.classList.add('vf-wave-unavailable');
      else entry.el.classList.add('vf-wave-loading');
    }

    if (state && state.status === 'ok') {
      const columns = Math.max(1, Math.round(w));
      const vals = peaksForColumns(state.wave, clip.sourceIn, clip.sourceOut, columns);
      c.fillStyle = 'rgba(255,255,255,0.65)';
      for (let x = 0; x < columns; x++) {
        const vh = Math.max(1, (vals[x] || 0) * (h * 0.42));
        c.fillRect(x, mid - vh, 1, vh * 2);
      }
      return;
    }

    // Нет данных — без ложной волны: ось и точное описание состояния.
    c.strokeStyle = 'rgba(255,255,255,0.35)';
    c.lineWidth = 1;
    c.beginPath();
    c.moveTo(0, Math.round(mid) + 0.5);
    c.lineTo(w, Math.round(mid) + 0.5);
    c.stroke();
    if (w > 110) {
      c.fillStyle = 'rgba(255,255,255,0.55)';
      c.font = '10px "Segoe UI", Tahoma, sans-serif';
      c.textBaseline = 'bottom';
      let text = 'волна строится…';
      if (!hasFile) text = 'демо-режим: источник не подключён';
      else if (state && state.status === 'unavailable') text = `волна недоступна${state.reason ? `: ${state.reason}` : ''}`;
      c.fillText(text, 6, h - 4);
    }
  }

  /** Огибающая громкости (п. 12.2): линейная интерполяция между точками. */
  function drawEnvelope(c, w, h, clip) {
    const env = (clip.audio && clip.audio.envelope) || [];
    const dur = Math.max(clipTimelineDuration(clip), 0.001);
    const yFor = (v) => h - Math.min(2, Math.max(0, v)) / 2 * (h - 6) - 3;
    c.strokeStyle = 'rgba(255,255,255,0.9)';
    c.lineWidth = 1.4;
    c.beginPath();
    if (!env.length) {
      // П. 12.4: горизонтальная линия огибающей видна и при пустой
      // огибающей (значение 1 — половина диапазона 0..2).
      c.moveTo(0, yFor(1));
      c.lineTo(w, yFor(1));
    } else {
      env.forEach((pt, i) => {
        const x = (pt.time / dur) * w;
        const y = yFor(pt.value);
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      });
    }
    c.stroke();
    c.fillStyle = '#FFFFFF';
    for (const pt of env) {
      const x = (pt.time / dur) * w;
      const y = yFor(pt.value);
      c.fillRect(x - 2, y - 2, 4, 4);
    }
  }

  /** Кривая Fade In/Out поверх видеоклипа (п. 15). */
  function drawFadeCurve(c, w, h, clip) {
    const v = clip.video || {};
    c.strokeStyle = 'rgba(255,255,255,0.8)';
    c.lineWidth = 1.2;
    const dur = Math.max(clipTimelineDuration(clip), 0.001);
    const fadeIn = (v.fadeIn && v.fadeIn.duration) || 0;
    const fadeOut = (v.fadeOut && v.fadeOut.duration) || 0;
    if (fadeIn > 0) {
      c.beginPath();
      c.moveTo(0, h);
      c.lineTo(Math.min(w, (fadeIn / dur) * w), 0);
      c.stroke();
    }
    if (fadeOut > 0) {
      c.beginPath();
      c.moveTo(w, h);
      c.lineTo(Math.max(0, w - (fadeOut / dur) * w), 0);
      c.stroke();
    }
  }

  return {
    renderAll,
    updatePositions,
    drawVisible,
    updateSelectionClasses,
    rebuildRegions: renderAll,
  };
}
