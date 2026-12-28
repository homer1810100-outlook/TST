/**
 * VideoFlow — взаимодействия таймлайна (п. 19.5–19.10, п. 20).
 * STAGE 01: скраб плейхеда, выделение, диапазон, масштаб, панорамирование, навигация.
 * Монтажные жесты (перемещение, трим, разрезание) появятся в STAGE 03.
 */

import { projectDuration, clipTimelineEnd, clipTimelineDuration } from '../../core/time.js?v=vf20261226f';

export function createInteraction(ctx, geo, els, redraw) {
  const { viewportEl, rulerEl, lanesScrollEl, lanesEl, overviewEl } = els;
  const trackLayout = typeof els.trackLayout === 'function' ? els.trackLayout : () => [];
  let panning = false;
  let panStartX = 0;
  let panScroll0 = 0;
  let scrubbing = false;
  let ranging = false;
  let rangeStart = 0;
  let gesture = null; // жест монтажа (TL-02): { kind: 'move' | 'trim', ... }

  /* ── Жесты TL-02: превью отделено от модели; фиксация — один Undo ── */

  function expandLinks(project, ids) {
    const set = new Set(ids);
    for (const link of project.links || []) {
      const members = link.clipIds || [];
      if (members.some((id) => set.has(id))) for (const id of members) set.add(id);
    }
    return [...set];
  }

  function findClipInfo(project, id) {
    for (const track of project.tracks || []) {
      for (const clip of track.clips || []) {
        if (clip.id === id) return { track, clip };
      }
    }
    return null;
  }

  function clipNodeById(id) {
    return lanesEl.querySelector(`.vf-clip[data-clip-id="${id}"]`);
  }

  /** Кандидаты привязки: границы клипов (кроме перетаскиваемых), регионы, плейхед, 0. */
  function snapCandidates(excludeIds) {
    const pts = [0, ctx.state.playhead];
    for (const track of ctx.state.project.tracks || []) {
      for (const clip of track.clips || []) {
        if (excludeIds.has(clip.id)) continue;
        pts.push(clip.timelineStart, clipTimelineEnd(clip));
      }
    }
    for (const rg of ctx.state.project.regions || []) pts.push(rg.start, rg.end);
    return pts;
  }

  function nearestSnap(t, excludeIds) {
    const thresholdT = 7 / Math.max(geo.pxPerSec, 1e-9);
    let best = null;
    let bestDx = thresholdT;
    for (const sp of snapCandidates(excludeIds)) {
      const dx = Math.abs(sp - t);
      if (dx < bestDx) {
        bestDx = dx;
        best = sp;
      }
    }
    return best;
  }

  function clearPreview() {
    for (const node of lanesEl.querySelectorAll('.vf-clip')) {
      node.style.transform = '';
      node.style.left = '';
      node.style.width = '';
    }
    for (const lane of lanesEl.querySelectorAll('.vf-lane')) lane.style.overflow = '';
    clearLaneHighlight();
  }

  /* ── Вставка с предварительной визуализацией (TL-03, п. 10.8) ── */
  // ghost-контур блока из буфера следует за курсором; клик фиксирует вставку,
  // Escape отменяет. Модель меняется только на фиксации.

  let pasteMode = null; // { span, t, ghost }

  function updatePasteGhost(t) {
    if (!pasteMode) return;
    pasteMode.t = t;
    pasteMode.ghost.style.left = `${geo.t2x(t)}px`;
    pasteMode.ghost.style.width = `${Math.max(4, pasteMode.span * geo.pxPerSec)}px`;
  }

  function cancelPastePreview() {
    if (!pasteMode) return;
    pasteMode.ghost.remove();
    pasteMode = null;
  }

  ctx.bus.on('pastePreview', ({ payload }) => {
    cancelPastePreview();
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const entry of payload.clips || []) {
      // payload.clips — [{ trackId, clip }] (форма copyClips, п. 10.8).
      const c = entry.clip || entry;
      const s = c.timelineStart;
      const e2 = s + clipTimelineDuration(c);
      if (s < minStart) minStart = s;
      if (e2 > maxEnd) maxEnd = e2;
    }
    if (!Number.isFinite(minStart) || !(maxEnd > minStart)) {
      ctx.bus.emit('status', 'Буфер пуст — вставлять нечего');
      return;
    }
    const ghost = document.createElement('div');
    ghost.className = 'vf-paste-ghost';
    lanesEl.appendChild(ghost);
    pasteMode = { span: maxEnd - minStart, t: minStart, ghost };
    updatePasteGhost(minStart);
    ctx.bus.emit('status', 'Вставка с предпросмотром: клик — вставить, Esc — отмена');
  });

  /* ── Перенос между совместимыми дорожками (TL-03, п. 8.2) ── */

  /** Совместимость клипа с дорожкой: аудиоклипы — на аудиодорожки, остальное — на видеодорожки. */
  function laneAccepts(lane, kind) {
    return kind === 'audio' ? lane.type === 'audio' : lane.type === 'video';
  }

  /** Дорожка под указателем; contentY — координата внутри lanesEl. */
  function laneAt(contentY) {
    for (const lane of trackLayout()) {
      if (contentY >= lane.y && contentY < lane.y + lane.h) return lane;
    }
    return null;
  }

  function clearLaneHighlight() {
    for (const node of lanesEl.querySelectorAll('.vf-lane')) {
      node.classList.remove('vf-drop-target', 'vf-drop-locked');
    }
  }

  function beginGesture(g) {
    gesture = g;
    if (g.kind === 'move') {
      // ghost клипов при вертикальном переносе пересекает границы лэйнов.
      for (const lane of lanesEl.querySelectorAll('.vf-lane')) lane.style.overflow = 'visible';
    }
    window.addEventListener('pointermove', onGestureMove);
    window.addEventListener('pointerup', onGestureUp);
  }

  function endGesture() {
    gesture = null;
    window.removeEventListener('pointermove', onGestureMove);
    window.removeEventListener('pointerup', onGestureUp);
  }

  function onGestureMove(e) {
    if (!gesture) return;
    const dx = e.clientX - gesture.startX;
    if (gesture.kind === 'move') {
      const rawT = gesture.t0 + dx / geo.pxPerSec;
      const exclude = new Set(gesture.ids);
      const startSnap = nearestSnap(rawT, exclude);
      const endSnap = nearestSnap(rawT + gesture.span, exclude);
      let dt = rawT - gesture.t0;
      let guideT = null;
      if (startSnap != null && (endSnap == null || Math.abs(startSnap - rawT) <= Math.abs(endSnap - (rawT + gesture.span)))) {
        dt = startSnap - gesture.t0;
        guideT = startSnap;
      } else if (endSnap != null) {
        dt = endSnap - gesture.span - gesture.t0;
        guideT = endSnap;
      }
      gesture.dt = dt;
      const dxPx = dt * geo.pxPerSec;
      // Вертикальный перенос на совместимую дорожку (TL-03, п. 8.2). Превью —
      // сдвиг ghost и подсветка лэйна-цели; модель меняется только на отпускании.
      const dy = e.clientY - (gesture.startY != null ? gesture.startY : e.clientY);
      let dyPx = 0;
      gesture.toTrackId = null;
      clearLaneHighlight();
      if (Math.abs(dy) > 8) {
        const lanesRect = lanesEl.getBoundingClientRect();
        const lane = laneAt(e.clientY - lanesRect.top);
        if (lane && lane.trackId !== gesture.sourceTrackId && laneAccepts(lane, gesture.anchorKind)) {
          gesture.toTrackId = lane.trackId;
          const source = trackLayout().find((l) => l.trackId === gesture.sourceTrackId);
          dyPx = source ? lane.y - source.y : 0;
          const laneNode = lanesEl.querySelector(`.vf-lane[data-track-id="${lane.trackId}"]`);
          if (laneNode) laneNode.classList.add(lane.track.locked ? 'vf-drop-locked' : 'vf-drop-target');
        }
      }
      for (const id of gesture.ids) {
        const f = findClipInfo(ctx.state.project, id);
        const node = clipNodeById(id);
        if (node) {
          // По вертикали едет только группа «якорного» типа; связанные партнёры
          // остаются на своих дорожках (п. 9.1 — связь не разрушается).
          const vy = f && f.clip.kind === gesture.anchorKind ? dyPx : 0;
          node.style.transform = `translate(${dxPx}px, ${vy}px)`;
        }
      }
      // Snap визуализируется направляющей (п. 19.6).
      ctx.bus.emit('cursorTime', guideT != null ? guideT : gesture.t0 + dt);
      return;
    }
    // Трим: двигается одна граница.
    const edgeT0 = gesture.edge === 'in' ? gesture.t0 : gesture.t1;
    let to = edgeT0 + dx / geo.pxPerSec;
    const snap = nearestSnap(to, new Set(gesture.group));
    if (snap != null) to = snap;
    if (gesture.edge === 'in') to = Math.min(to, gesture.t1 - 0.05);
    else to = Math.max(to, gesture.t0 + 0.05);
    gesture.to = to;
    const node = clipNodeById(gesture.clipId);
    if (node) {
      const x0 = geo.t2x(gesture.edge === 'in' ? to : gesture.t0);
      const x1 = geo.t2x(gesture.edge === 'in' ? gesture.t1 : to);
      node.style.left = `${x0}px`;
      node.style.width = `${Math.max(2, x1 - x0)}px`;
    }
    ctx.bus.emit('cursorTime', to);
  }

  function onGestureUp() {
    if (!gesture) return;
    const g = gesture;
    endGesture();
    if (g.kind === 'move') {
      // Вертикальный перенос (TL-03): toTrackId действует только для группы
      // «якорного» типа; прочие выделенные клипы едут с ней, только если связаны
      // (п. 9.1). Иначе вертикальная часть жеста игнорируется.
      const typeIds = g.ids.filter((id) => {
        const f = findClipInfo(ctx.state.project, id);
        return f && f.clip.kind === g.anchorKind;
      });
      let toTrackId = g.toTrackId || null;
      if (toTrackId) {
        const linkedSet = new Set(expandLinks(ctx.state.project, typeIds));
        const allLinked = typeIds.length > 0 && g.ids.every((id) => linkedSet.has(id));
        if (!allLinked) toTrackId = null;
      }
      const args = {
        clipIds: toTrackId ? typeIds : g.ids,
        delta: g.dt || 0,
      };
      if (toTrackId) args.toTrackId = toTrackId;
      if (Math.abs(g.dt || 0) > 1e-9 || toTrackId) {
        ctx.applyEdit('moveClips', args);
      }
    } else if (g.to != null && Math.abs(g.to - (g.edge === 'in' ? g.t0 : g.t1)) > 1e-9) {
      ctx.applyEdit('trimClip', { clipId: g.clipId, edge: g.edge, to: g.to });
    }
    clearPreview();
    redraw();
  }

  function localX(e, node) {
    return e.clientX - node.getBoundingClientRect().left;
  }

  /* ── Плейхед: клик по линейке, скраб перетаскиванием (п. 19.5) ── */
  rulerEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    scrubbing = true;
    rulerEl.setPointerCapture(e.pointerId);
    const t = Math.max(0, geo.x2t(localX(e, rulerEl)));
    ctx.api.setPlayhead(t);
    ctx.bus.emit('status', `Плейхед: ${t.toFixed(3)} с`);
  });
  rulerEl.addEventListener('pointermove', (e) => {
    if (!scrubbing) return;
    ctx.api.setPlayhead(Math.max(0, geo.x2t(localX(e, rulerEl))));
  });
  rulerEl.addEventListener('pointerup', (e) => {
    scrubbing = false;
    try { rulerEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    ctx.bus.emit('playback', { playing: false, scrubbed: true });
  });

  /* ── Дорожки: выделение, инструмент «Диапазон», панорамирование ── */
  lanesEl.addEventListener('pointerdown', (e) => {
    // Режим вставки с предпросмотром: ЛКМ — фиксация, остальное — отмена.
    if (pasteMode) {
      e.preventDefault();
      e.stopPropagation();
      const target = pasteMode.t;
      if (e.button === 0) {
        cancelPastePreview();
        ctx.api.pasteClipboard(target);
      } else {
        cancelPastePreview();
        ctx.bus.emit('status', 'Вставка отменена');
      }
      return;
    }
    const clipNode = e.target.closest('.vf-clip');
    const tool = ctx.state.tool;

    if (e.button === 1 || tool === 'hand') {
      panning = true;
      panStartX = e.clientX;
      panScroll0 = geo.scrollX;
      lanesEl.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;

    if (tool === 'range' && !clipNode) {
      ranging = true;
      rangeStart = Math.max(0, geo.x2t(localX(e, lanesEl)));
      lanesEl.setPointerCapture(e.pointerId);
      ctx.state.selection.range = { start: rangeStart, end: rangeStart };
      redraw();
      return;
    }
    if (tool === 'knife') {
      // Нож (TL-02): разрезание клипа в точке клика.
      if (!clipNode) return;
      const id = clipNode.dataset.clipId;
      let t = Math.max(0, geo.x2t(localX(e, lanesEl)));
      const snap = nearestSnap(t, new Set(expandLinks(ctx.state.project, [id])));
      if (snap != null) t = Math.max(0, snap);
      ctx.applyEdit('splitClip', { clipId: id, time: t });
      return;
    }
    if (!clipNode) {
      // ЛКМ по пустому месту: снять выделение, установить позицию (п. 20).
      const t = Math.max(0, geo.x2t(localX(e, lanesEl)));
      ctx.state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
      ctx.bus.emit('selection', ctx.state.selection);
      ctx.api.setPlayhead(t);
      return;
    }

    // Жесты TL-02: трим за ручки, перемещение клипа (превью + фиксация одним Undo).
    if (tool !== 'select') return;
    const trimNode = e.target.closest('.vf-trim-handle');
    const id = clipNode.dataset.clipId;
    const info = findClipInfo(ctx.state.project, id);
    if (!info) return;
    const group = expandLinks(ctx.state.project, [id]);

    if (trimNode) {
      beginGesture({
        kind: 'trim',
        clipId: id,
        group,
        edge: trimNode.classList.contains('vf-trim-left') ? 'in' : 'out',
        startX: e.clientX,
        t0: info.clip.timelineStart,
        t1: clipTimelineEnd(info.clip),
        to: null,
      });
      e.preventDefault();
      return;
    }

    // Выделение клипа обрабатывается в renderer (click по .vf-clip); здесь —
    // старт перемещения. Модификаторы — только выделение, без перетаскивания.
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (!ctx.state.selection.clipIds.includes(id)) {
      ctx.state.selection = { clipIds: [id], regionIds: [], transitionIds: [], range: null };
      ctx.bus.emit('selection', ctx.state.selection);
    }
    const ids = expandLinks(ctx.state.project, ctx.state.selection.clipIds.includes(id) ? ctx.state.selection.clipIds : [id]);
    let t0 = Infinity;
    let t1 = -Infinity;
    for (const cid of ids) {
      const f = findClipInfo(ctx.state.project, cid);
      if (f) {
        t0 = Math.min(t0, f.clip.timelineStart);
        t1 = Math.max(t1, clipTimelineEnd(f.clip));
      }
    }
    if (!Number.isFinite(t0)) return;
    beginGesture({
      kind: 'move',
      clipId: id,
      ids,
      startX: e.clientX,
      startY: e.clientY,
      sourceTrackId: info.track.id,
      anchorKind: info.clip.kind,
      toTrackId: null,
      t0,
      span: t1 - t0,
      dt: 0,
    });
    e.preventDefault();
  });

  lanesEl.addEventListener('pointermove', (e) => {
    if (pasteMode) {
      let t = Math.max(0, geo.x2t(localX(e, lanesEl)));
      if (ctx.state.snap) {
        const snap = nearestSnap(t, new Set());
        if (snap != null) t = snap;
      }
      updatePasteGhost(t);
      ctx.bus.emit('cursorTime', t);
      return;
    }
    if (panning) {
      geo.scrollX = panScroll0 - (e.clientX - panStartX);
      geo.clampScroll(viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
      redraw();
      return;
    }
    if (ranging) {
      const t = Math.max(0, geo.x2t(localX(e, lanesEl)));
      const sel = ctx.state.selection;
      sel.range = { start: Math.min(rangeStart, t), end: Math.max(rangeStart, t) };
      redraw();
      return;
    }
    // Тонкая линия курсора (п. 19.5): не изменяет позицию воспроизведения.
    const t = geo.x2t(localX(e, lanesEl));
    ctx.bus.emit('cursorTime', t);
  });

  lanesEl.addEventListener('pointerup', (e) => {
    if (panning) {
      panning = false;
      try { lanesEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    }
    if (ranging) {
      ranging = false;
      try { lanesEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      const sel = ctx.state.selection;
      if (sel.range && sel.range.end - sel.range.start < 0.05) sel.range = null;
      ctx.bus.emit('selection', sel);
      redraw();
    }
  });

  /* ── Колесо: вертикальная/горизонтальная прокрутка, Ctrl — масштаб (п. 20) ── */
  viewportEl.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      geo.zoomAt(localX(e, viewportEl), factor, viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
      ctx.bus.emit('zoom', geo.pxPerSec);
      redraw();
      return;
    }
    if (e.shiftKey) {
      e.preventDefault();
      geo.scrollX += e.deltaY;
      geo.clampScroll(viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
      redraw();
      return;
    }
    if (e.deltaX !== 0 && e.deltaY === 0) {
      geo.scrollX += e.deltaX;
      geo.clampScroll(viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
      redraw();
    }
    // Вертикальная прокрутка дорожек — стандартная (native).
  }, { passive: false });

  /* ── Обзорная полоса: перетаскивание видимой области, переход к позиции ── */
  overviewEl.addEventListener('pointerdown', (e) => {
    const x = localX(e, overviewEl);
    const spanT = geo.spanT(overviewEl.clientWidth, ctx.state.project, ctx.state.playhead);
    const t = (x / overviewEl.clientWidth) * spanT;
    geo.scrollX = t * geo.pxPerSec - viewportEl.clientWidth / 2;
    geo.clampScroll(viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
    overviewEl.setPointerCapture(e.pointerId);
    redraw();
    const move = (ev) => {
      const mx = localX(ev, overviewEl);
      const mt = (mx / overviewEl.clientWidth) * spanT;
      geo.scrollX = mt * geo.pxPerSec - viewportEl.clientWidth / 2;
      geo.clampScroll(viewportEl.clientWidth, ctx.state.project, ctx.state.playhead);
      redraw();
    };
    const up = () => {
      overviewEl.removeEventListener('pointermove', move);
      try { overviewEl.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    overviewEl.addEventListener('pointermove', move);
    overviewEl.addEventListener('pointerup', up, { once: true });
  });

  /* ── Клик по пустому месту линейки-области без жеста не должен ничего ломать ── */
  lanesScrollEl.addEventListener('scroll', () => {
    redraw();
  });

  /* ── Escape: отмена жеста / снятие выделения (п. 22) ── */
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    if (pasteMode) {
      cancelPastePreview();
      ctx.bus.emit('status', 'Вставка отменена (Escape)');
      return;
    }
    if (gesture) {
      endGesture();
      clearPreview();
      redraw();
      ctx.bus.emit('status', 'Жест отменён (Escape)');
      return;
    }
    if (ranging || scrubbing || panning) {
      ranging = scrubbing = panning = false;
      ctx.state.selection.range = null;
      redraw();
      return;
    }
  });

  /* ── Перетаскивание файлов из ОС на таймлайн (п. 4.1 «Импорт
     перетаскиванием», MEDIA-04): импорт и размещение на дорожке под
     курсором в позиции drop; несколько файлов — встык после первого. ── */

  function dragHasFiles(e) {
    return !!(e.dataTransfer && e.dataTransfer.types && [...e.dataTransfer.types].includes('Files'));
  }

  const ASSET_DND_TYPE = 'application/x-videoflow-asset';
  function dragHasAsset(e) {
    return !!(e.dataTransfer && e.dataTransfer.types && [...e.dataTransfer.types].includes(ASSET_DND_TYPE));
  }

  function trackAtY(clientY) {
    for (const lane of lanesEl.querySelectorAll('.vf-lane')) {
      const r = lane.getBoundingClientRect();
      if (clientY >= r.top && clientY < r.bottom) {
        return (ctx.state.project.tracks || []).find((t) => t.id === lane.dataset.trackId) || null;
      }
    }
    return null;
  }

  async function dropFilesIntoTimeline(fileList, at, track) {
    const res = await ctx.api.importSources(fileList);
    if (!res.ok || !Array.isArray(res.assetIds) || !res.assetIds.length) return;
    let t = at;
    for (const assetId of res.assetIds) {
      const opts = { at: t };
      if (track) opts.trackId = track.id;
      const added = ctx.api.addAssetToTimeline(assetId, opts);
      if (added && added.ok && added.project) {
        // Следующий файл — встык за добавленным (в его реальный конец).
        const ends = [];
        for (const tr of added.project.tracks || []) {
          for (const c of tr.clips || []) {
            if (c.assetId === assetId) ends.push(clipTimelineEnd(c));
          }
        }
        if (ends.length) t = Math.max(t, ...ends);
      } else {
        // Вставка не удалась (пересечение, несовместимость) — статус уже сообщил.
        break;
      }
    }
    redraw();
  }

  lanesScrollEl.addEventListener('dragover', (e) => {
    if (!dragHasFiles(e) && !dragHasAsset(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });

  lanesScrollEl.addEventListener('drop', (e) => {
    const at = Math.max(0, geo.x2t(localX(e, lanesEl)));
    const track = trackAtY(e.clientY);
    // Драг карточки источника из медиатеки (п. 4.1).
    if (dragHasAsset(e)) {
      e.preventDefault();
      const assetId = e.dataTransfer.getData(ASSET_DND_TYPE);
      if (!assetId) return;
      const opts = { at };
      if (track) opts.trackId = track.id;
      ctx.api.addAssetToTimeline(assetId, opts);
      redraw();
      return;
    }
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    const files = e.dataTransfer.files;
    if (!files || !files.length) return;
    void dropFilesIntoTimeline(files, at, track);
  });

  return {
    isPanning: () => panning,
  };
}
