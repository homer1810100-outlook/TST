/**
 * VideoFlow — Playback: плеер проекта (STAGE 05; PLAY-01 — транспорт/часы,
 * PLAY-02 — пул декодеров, последовательности, слои).
 * Слой Playback (п. 4.1): воспроизведение, синхронизация, композиция.
 *
 * Общие часы (п. 24.4): якорь на performance.now(); requestAnimationFrame —
 * визуальное обновление, а не источник точности; в PLAY-03 временной базой
 * станет AudioContext.currentTime. Единое проектное время для всех источников.
 *
 * Оценка проекта — js/core/evaluate.js (п. 24.1): активные клипы и время
 * источника берутся ТОЛЬКО из ядра; дублировать формулы здесь запрещено (п. 7.3).
 * Playback MUST NOT изменять проект или историю (п. 4.2).
 *
 * П. 24.2: медиаэлементы создаются для активных и ближайших необходимых
 * источников (пул, НЕ один переиспользуемый <video>); композиция Canvas 2D.
 * П. 24.5: ошибка кодека — явное состояние, не чёрный экран.
 */

import { evaluateProject } from '../core/evaluate.js?v=vf20261226f';
import { projectDuration, clipTimelineDuration, clipTimelineEnd, sourceTime, EPS } from '../core/time.js?v=vf20261226f';
import { createVideoSurface, createVideoPool } from './video.js?v=vf20261226f';
import { createAudioGraph } from './audio.js?v=vf20261226f';

export function createPlayer(options = {}) {
  const {
    getState,
    mediaStore,
    getMonitorCanvas,
    onTime,
    onPlayback,
    onStatus,
    onLevel,
    mediaFactory,
    imageFactory,
    audioContextFactory,
  } = options;

  const onSurfaceState = () => render(nowSec());
  const pool = createVideoPool({ mediaFactory, onStatus, onState: onSurfaceState });
  const sourceSurface = createVideoSurface({ mediaFactory, onStatus, onState: onSurfaceState });
  const audio = createAudioGraph({ mediaFactory, audioContextFactory, onStatus, onState: onSurfaceState });

  /** Изображения активных клипов (п. 24.2 — только нужные, не весь проект). */
  const imageCache = new Map();
  function imageFor(assetId, url) {
    let img = imageCache.get(assetId);
    if (!img) {
      img =
        typeof imageFactory === 'function'
          ? imageFactory(url)
          : Object.assign(document.createElement('img'), { src: url });
      imageCache.set(assetId, img);
    }
    return img;
  }
  function pruneImages(usedIds) {
    for (const id of [...imageCache.keys()]) {
      if (!usedIds.has(id)) {
        try {
          imageCache.get(id).src = '';
        } catch {
          /* элемент уже недоступен */
        }
        imageCache.delete(id);
      }
    }
  }

  /* ── Общие часы (п. 24.4): временная база — AudioContext.currentTime,
        без WebAudio — performance.now() ── */
  let playing = false;
  let anchorT = 0;
  let anchorBase = 0;
  let rafId = 0;
  let mode = 'program'; // 'program' | 'source'
  let rendering = false;
  let loop = null; // { start, end } — зацикливание диапазона/региона (PLAY-04)
  // Предпросмотр громкостей (FIX-4/FX-01): жесты обновляют звук без операций;
  // фиксация значения — отдельная операция (п. 4.2/4.3).
  const gainPreview = { clipGains: {}, trackGains: {}, envelopes: {}, fades: {} };
  function hasGainPreview() {
    return Object.keys(gainPreview.clipGains).length > 0
      || Object.keys(gainPreview.trackGains).length > 0
      || Object.keys(gainPreview.envelopes).length > 0
      || Object.keys(gainPreview.fades).length > 0;
  }

  function clockNow() {
    if (audio.available()) return audio.now();
    return (typeof performance !== 'undefined' ? performance.now() : Date.now()) / 1000;
  }
  function nowSec() {
    return playing ? anchorT + (clockNow() - anchorBase) : anchorT;
  }

  function duration() {
    return projectDuration(getState().project);
  }

  /* ── Композиция в канвас монитора ── */

  function monitorCtx() {
    const canvas = typeof getMonitorCanvas === 'function' ? getMonitorCanvas() : null;
    return canvas ? canvas.getContext('2d') : null;
  }

  function drawBackground(c, w, h) {
    const settings = (getState().project.settings || {});
    const bg = (settings.canvas && settings.canvas.background) || '#000000';
    c.fillStyle = bg;
    c.fillRect(0, 0, w, h);
    return bg;
  }

  /** Размещение без растяжения (contain) по центру — возвращает rect. */
  function containRect(srcW, srcH, w, h) {
    const scale = Math.min(w / Math.max(1, srcW), h / Math.max(1, srcH));
    const dw = srcW * scale;
    const dh = srcH * scale;
    return { x: (w - dw) / 2, y: (h - dh) / 2, w: dw, h: dh };
  }

  /** Размещение с заполнением (cover) по центру — rect выходит за края холста. */
  function coverRect(srcW, srcH, w, h) {
    const scale = Math.max(w / Math.max(1, srcW), h / Math.max(1, srcH));
    const dw = srcW * scale;
    const dh = srcH * scale;
    return { x: (w - dw) / 2, y: (h - dh) / 2, w: dw, h: dh };
  }

  /**
   * Размещение кадра (п. 13.1): поворот → отражение → contain/cover.
   * video — блок clip.video (fit/rotation/flipX/flipY); без него — contain.
   */
  function drawMedia(c, source, w, h, video) {
    const srcW = source.videoWidth || source.naturalWidth || w;
    const srcH = source.videoHeight || source.naturalHeight || h;
    const v = video || {};
    const rotation = [0, 90, 180, 270].includes(v.rotation) ? v.rotation : 0;
    const flipX = v.flipX === true;
    const flipY = v.flipY === true;
    const cover = v.fit === 'cover';
    try {
      if (!rotation && !flipX && !flipY) {
        const r = cover ? coverRect(srcW, srcH, w, h) : containRect(srcW, srcH, w, h);
        c.drawImage(source, r.x, r.y, r.w, r.h);
        return true;
      }
      c.save();
      c.translate(w / 2, h / 2);
      if (rotation) c.rotate((rotation * Math.PI) / 180);
      if (flipX || flipY) c.scale(flipX ? -1 : 1, flipY ? -1 : 1);
      // После поворота на 90/270 рабочие оси меняются местами.
      const effW = rotation === 90 || rotation === 270 ? h : w;
      const effH = rotation === 90 || rotation === 270 ? w : h;
      const r = cover ? coverRect(srcW, srcH, effW, effH) : containRect(srcW, srcH, effW, effH);
      c.drawImage(source, r.x - effW / 2, r.y - effH / 2, r.w, r.h);
      c.restore();
      return true;
    } catch {
      return false; // кадр ещё не готов к drawImage
    }
  }

  /**
   * Fade видеоклипа (п. 13.1, схема video.fadeIn/Out {duration, color}):
   * затухание из цвета в начале и в цвет в конце; оба края клипа.
   */
  function drawVideoFade(c, w, h, video, local, dur) {
    const v = video || {};
    const paint = (fade, elapsed) => {
      if (!fade || !(fade.duration > 0)) return;
      const a = Math.min(1, Math.max(0, 1 - elapsed / fade.duration));
      if (a <= 0.001) return;
      c.save();
      c.globalAlpha = a;
      c.fillStyle = fade.color || '#000000';
      c.fillRect(0, 0, w, h);
      c.restore();
    };
    paint(v.fadeIn, local);
    paint(v.fadeOut, dur - local);
  }

  // Предпросмотр параметров эффектов (FX-04): rect/radius при перетаскивании
  // области на мониторе — звук/видео меняются без операций (п. 4.2).
  const effectsPreview = {}; // clipId → { effectId → params }
  function blurParamsFor(clipId, fx) {
    const ov = effectsPreview[clipId] && effectsPreview[clipId][fx.id];
    return ov ? { ...(fx.params || {}), ...ov } : (fx.params || {});
  }

  /**
   * Размытие слоя (п. 13.3): интервалы локального времени клипа;
   * rect: null — весь кадр, иначе нормализованный прямоугольник выходного
   * холста. Работает при скрабе — по локальному времени в любой точке.
   */
  function drawBlurEffects(c, w, h, source, clip, local) {
    for (const fx of clip.effects || []) {
      if (fx.type !== 'blur' || fx.enabled === false) continue;
      if (local < (fx.start || 0) - 1e-6 || local >= fx.end - 1e-6) continue;
      const params = blurParamsFor(clip.id, fx);
      const radius = Math.min(100, Math.max(0, Number(params.radius) || 0));
      if (radius <= 0) continue;
      const rect = params.rect || null;
      try {
        c.save();
        if (rect) {
          c.beginPath();
          c.rect(rect.x * w, rect.y * h, rect.width * w, rect.height * h);
          c.clip();
        }
        c.filter = `blur(${radius}px)`;
        drawMedia(c, source, w, h, clip.video);
        c.restore();
      } catch {
        /* движок без filter — честно без размытия */
      }
    }
  }

  /** Слой с обработкой (п. 13.1): кадр → эффекты → fade/переход. */
  function drawLayer(c, w, h, source, item) {
    drawMedia(c, source, w, h, item.clip.video);
    drawBlurEffects(c, w, h, source, item.clip, item.localTime);
  }

  /** Поиск клипа проекта по id (геометрия переходов, п. 14.3). */
  function findProjectClipById(clipId) {
    for (const track of getState().project.tracks || []) {
      const clip = (track.clips || []).find((c) => c.id === clipId);
      if (clip) return clip;
    }
    return null;
  }

  /** Кадр слоя для перехода: изображение или кадр декодера; null — не готов. */
  function layerFrame(item, usedImages) {
    const clip = item.clip;
    if (clip.kind === 'image') {
      const url = mediaStore.url(clip.assetId);
      usedImages.add(clip.assetId);
      return url ? imageFor(clip.assetId, url) : null;
    }
    const s = pool.get(clip.id);
    return s ? s.frame() : null;
  }

  /**
   * Переход A→B (п. 14.4), p = 0..1 в интервале перекрытия:
   * dissolve — линейное смешивание; dip_black/dip_white — через цвет;
   * wipe — B открывается прямоугольной границей; slide — смещение обоих.
   * direction 'left'/'right' — направление границы/смещения.
   */
  function drawTransition(c, w, h, tr, itemA, itemB, p, usedImages) {
    const a = layerFrame(itemA, usedImages);
    const b = itemB ? layerFrame(itemB, usedImages) : null;
    const type = tr.type || 'dissolve';
    const dirLeft = (tr.direction || 'left') === 'left';
    try {
      if (type === 'dip_black' || type === 'dip_white') {
        if (p < 0.5) {
          if (a) drawLayer(c, w, h, a, itemA);
        } else if (b) {
          drawLayer(c, w, h, b, itemB);
        }
        c.save();
        c.globalAlpha = p < 0.5 ? p * 2 : (1 - p) * 2;
        c.fillStyle = type === 'dip_black' ? '#000000' : '#ffffff';
        c.fillRect(0, 0, w, h);
        c.restore();
        return;
      }
      if (type === 'wipe') {
        if (a) drawLayer(c, w, h, a, itemA);
        if (b) {
          c.save();
          const x = dirLeft ? w * (1 - p) : 0;
          c.beginPath();
          c.rect(x, 0, w * p + 1, h);
          c.clip();
          drawLayer(c, w, h, b, itemB);
          c.restore();
        }
        return;
      }
      if (type === 'slide') {
        if (a) {
          c.save();
          c.translate(dirLeft ? -w * p : w * p, 0);
          drawLayer(c, w, h, a, itemA);
          c.restore();
        }
        if (b) {
          c.save();
          c.translate(dirLeft ? w * (1 - p) : -w * (1 - p), 0);
          drawLayer(c, w, h, b, itemB);
          c.restore();
        }
        return;
      }
      // dissolve (по умолчанию): A под B с нарастающей непрозрачностью.
      if (a) drawLayer(c, w, h, a, itemA);
      if (b) {
        c.save();
        c.globalAlpha = Math.min(1, Math.max(0, p));
        drawLayer(c, w, h, b, itemB);
        c.restore();
      }
    } catch {
      /* кадр ещё не готов — честный пропуск слоя */
    }
  }

  function drawMessage(c, w, h, text) {
    c.fillStyle = 'rgba(255,255,255,0.72)';
    c.font = '16px "Segoe UI", Tahoma, sans-serif';
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillText(text, w / 2, h - 28);
    c.textAlign = 'left';
  }

  /**
   * Активные видеоклипы (videoStack: [0] — верхний слой) и ближайший
   * необходимый источник — следующий видеоклип после позиции (п. 24.2:
   * «активных и ближайших необходимых»).
   */
  function neededVideos(ev, t) {
    const active = ev.videoStack.filter((item) => item.clip.kind !== 'image');
    const activeIds = new Set(active.map((item) => item.clip.id));
    let next = null;
    for (const track of getState().project.tracks || []) {
      if (track.type !== 'video' || track.enabled === false) continue;
      for (const clip of track.clips || []) {
        if (clip.kind === 'image' || clip.enabled === false || activeIds.has(clip.id)) continue;
        if (clip.timelineStart >= t - 1e-9 && (!next || clip.timelineStart < next.timelineStart)) {
          next = clip;
        }
      }
    }
    return { active, activeIds, next };
  }

  /**
   * Синхронизация пула: все активные слои идут по часам (кадры двигаются);
   * видеоэлементы всегда беззвучны — весь звук идёт через аудиоклипы графа
   * (п. 24.3: видеодекодеры не дублируют звук; D05: пара видео+звук раздельна);
   * ближайший источник готовится (загрузка + первый кадр) заранее.
   */
  function driveVideos(ev, t, wantPlaying) {
    const { active, activeIds, next } = neededVideos(ev, t);
    const topId = active.length ? active[0].clip.id : null;
    const keepIds = [...activeIds];
    for (const item of active) {
      const clip = item.clip;
      const s = pool.ensure(clip.id, mediaStore.url(clip.assetId));
      s.setAudible(false);
      s.syncTo(item.sourceTime, clip.speed || 1, wantPlaying);
    }
    if (next) {
      keepIds.push(next.id);
      const s = pool.ensure(next.id, mediaStore.url(next.assetId));
      s.setAudible(false);
      s.syncTo(next.sourceIn, next.speed > 0 ? next.speed : 1, false); // подготовка
    }
    pool.prune(keepIds);
    return { active, topId };
  }

  /**
   * Аудиоклипы (PLAY-03, п. 24.3): каждый активный аудиоклип звучит
   * независимо через WebAudio-граф; итоговая громкость — из оценки ядра
   * (effectiveGain: клип × дорожка × огибающая × fade, п. 12.3), применяется
   * каждый тик — изменения громкости слышны без перезапуска.
   */
  function driveAudio(ev, t, wantPlaying) {
    const activeIds = new Set();
    for (const track of ev.tracks) {
      if (track.type !== 'audio') continue;
      for (const item of track.active) {
        activeIds.add(item.clip.id);
      }
    }
    let next = null;
    for (const track of getState().project.tracks || []) {
      if (track.type !== 'audio' || track.enabled === false) continue;
      for (const clip of track.clips || []) {
        if (clip.enabled === false || activeIds.has(clip.id)) continue;
        if (clip.timelineStart >= t - 1e-9 && (!next || clip.timelineStart < next.timelineStart)) {
          next = clip;
        }
      }
    }
    const keepIds = [...activeIds];
    for (const track of ev.tracks) {
      if (track.type !== 'audio') continue;
      for (const item of track.active) {
        const clip = item.clip;
        audio.ensure(clip.id, mediaStore.url(clip.assetId));
        audio.setGain(clip.id, item.gain);
        audio.sync(clip.id, item.sourceTime, clip.speed || 1, wantPlaying);
      }
    }
    if (next) {
      keepIds.push(next.id);
      audio.ensure(next.id, mediaStore.url(next.assetId));
      audio.setGain(next.id, 1);
      audio.sync(next.id, next.sourceIn, next.speed > 0 ? next.speed : 1, false); // подготовка
    }
    audio.prune(keepIds);
  }

  function drawProgram(ev, t) {
    const { active, topId } = driveVideos(ev, t, playing);
    driveAudio(ev, t, playing);
    const c = monitorCtx();
    if (!c) return;
    const canvas = c.canvas;
    const w = canvas.width;
    const h = canvas.height;
    // Empty program output stays transparent so the themed monitor matte shows
    // through; real video content still composites over the project background.
    if (ev.videoStack.length) drawBackground(c, w, h);
    else c.clearRect(0, 0, w, h);
    const usedImages = new Set();
    // Активные переходы в момент t (п. 14.4): парами с эффектом типа перехода.
    const activeTrs = new Map(); // leftClipId → { tr, rightId, p }
    const coveredIds = new Set(); // правые участники рисуются составом перехода
    for (const tr of getState().project.transitions || []) {
      const right = findProjectClipById(tr.rightClipId);
      if (!right) continue;
      const tStart = right.timelineStart;
      const tEnd = tStart + (tr.duration || 0);
      if (t < tStart - 1e-6 || t > tEnd + 1e-6) continue;
      const p = Math.min(1, Math.max(0, (t - tStart) / Math.max(tr.duration || 1, 1e-6)));
      activeTrs.set(tr.leftClipId, { tr, rightId: tr.rightClipId, p });
      coveredIds.add(tr.rightClipId);
    }
    // videoStack[0] — верхний слой; композиция рисуется снизу вверх.
    for (let i = ev.videoStack.length - 1; i >= 0; i--) {
      const item = ev.videoStack[i];
      const clip = item.clip;
      const pair = activeTrs.get(clip.id);
      if (pair) {
        const rightItem = ev.videoStack.find((x) => x.clip.id === pair.rightId);
        drawTransition(c, w, h, pair.tr, item, rightItem, pair.p, usedImages);
        continue;
      }
      if (coveredIds.has(clip.id)) continue; // уже нарисован составом перехода
      const dur = clipTimelineDuration(clip);
      if (clip.kind === 'image') {
        const url = mediaStore.url(clip.assetId);
        usedImages.add(clip.assetId);
        if (url) drawLayer(c, w, h, imageFor(clip.assetId, url), item);
        drawVideoFade(c, w, h, clip.video, item.localTime, dur);
        continue;
      }
      const s = pool.get(clip.id);
      const frame = s ? s.frame() : null;
      if (frame) {
        drawLayer(c, w, h, frame, item);
        drawVideoFade(c, w, h, clip.video, item.localTime, dur);
      } else if (clip.id === topId) {
        // Честные состояния — только для верхнего (видимого) слоя.
        const srcInfo = s ? s.source() : null;
        if (srcInfo && srcInfo.failed) {
          drawMessage(c, w, h, 'Источник не воспроизводится (формат или кодек)');
        } else if (!mediaStore.url(clip.assetId)) {
          drawMessage(c, w, h, 'Источник offline — relink восстановит воспроизведение');
        } else {
          drawMessage(c, w, h, 'Кадр готовится…');
        }
      }
    }
    pruneImages(usedImages);
  }

  /** Просмотр источника (п. 24.6/критерий «Просмотр источника не изменяет проект»). */
  function drawSource(t) {
    const c = monitorCtx();
    const st = getState();
    const clipId = st.selection && st.selection.clipIds && st.selection.clipIds[0];
    let clip = null;
    let asset = null;
    for (const track of st.project.tracks || []) {
      const found = (track.clips || []).find((cl) => cl.id === clipId);
      if (found) {
        clip = found;
        asset = (st.project.assets || []).find((a) => a.id === found.assetId);
        break;
      }
    }
    // Нет выделенного клипа — показываем выбранный файл медиатеки (FIX-4).
    if (!clip && st.selectedAssetId) {
      asset = (st.project.assets || []).find((a) => a.id === st.selectedAssetId) || null;
    }
    if (!c) return;
    const canvas = c.canvas;
    const w = canvas.width;
    const h = canvas.height;
    if (!asset) {
      c.clearRect(0, 0, w, h);
      drawMessage(c, w, h, clip
        ? 'Источник offline — relink восстановит воспроизведение'
        : 'Источник: выделите клип на таймлине или файл в медиатеке');
      return;
    }
    drawBackground(c, w, h);
    const url = mediaStore.url(asset.id);
    if (!url) {
      drawMessage(c, w, h, 'Источник offline — relink восстановит воспроизведение');
      return;
    }
    if (asset.kind === 'image') {
      drawMedia(c, imageFor(asset.id, url), w, h, clip ? clip.video : null);
      return;
    }
    if (asset.kind === 'audio') {
      drawMessage(c, w, h, 'Аудио — прослушивание в таймлине (волновая форма в медиатеке)');
      return;
    }
    // Момент источника: внутри клипа — по отображению времени (п. 7.3),
    // иначе первый кадр. Просмотр только читает проект.
    const tIn = clip && t >= clip.timelineStart && t < clipTimelineEnd(clip);
    const srcT = clip ? (tIn ? sourceTime(clip, t) : clip.sourceIn) : 0;
    const speed = clip ? (clip.speed > 0 ? clip.speed : 1) : 1;
    sourceSurface.load(url);
    sourceSurface.syncTo(srcT, speed, false);
    const frame = sourceSurface.frame();
    if (frame) {
      drawMedia(c, frame, w, h, clip ? clip.video : null);
      drawVideoFade(c, w, h, clip ? clip.video : null, tIn ? t - clip.timelineStart : 0,
        clip ? clipTimelineDuration(clip) : 0);
    } else drawMessage(c, w, h, 'Кадр готовится…');
  }

  function render(t) {
    if (rendering) return;
    rendering = true;
    try {
      if (mode === 'source') drawSource(t);
      else drawProgram(evaluateProject(getState().project, t, hasGainPreview() ? gainPreview : undefined), t);
    } finally {
      rendering = false;
    }
  }

  /* ── Цикл воспроизведения ── */

  function tick() {
    if (!playing) return;
    const t = nowSec();
    // Зацикливание диапазона/региона (PLAY-04): возврат к началу цикла.
    if (loop && t >= loop.end - EPS) {
      anchorT = loop.start;
      anchorBase = clockNow();
      if (onTime) onTime(anchorT);
      render(anchorT);
      rafId = requestAnimationFrame(tick);
      return;
    }
    const end = duration();
    if (end <= 0 || t >= end - EPS) {
      anchorT = Math.max(0, end);
      if (onTime) onTime(anchorT);
      render(anchorT);
      pause();
      return;
    }
    if (onTime) onTime(t);
    render(t);
    if (onLevel) onLevel(audio.level());
    rafId = requestAnimationFrame(tick);
  }

  function play() {
    const end = duration();
    if (end <= 0) {
      if (onStatus) onStatus('Проект пуст — воспроизведение недоступно');
      return false;
    }
    if (playing) return true;
    if (nowSec() >= end - EPS) {
      anchorT = 0;
      if (onTime) onTime(0);
    }
    playing = true;
    anchorBase = clockNow();
    if (onPlayback) onPlayback({ playing: true, time: nowSec() });
    rafId = requestAnimationFrame(tick);
    return true;
  }

  function pause() {
    if (!playing) {
      pool.pauseAll();
      sourceSurface.pause();
      audio.pauseAll();
      render(anchorT);
      return;
    }
    anchorT = nowSec();
    playing = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    pool.pauseAll();
    sourceSurface.pause();
    audio.pauseAll();
    render(anchorT);
    if (onLevel) onLevel(0);
    if (onPlayback) onPlayback({ playing: false, time: anchorT });
  }

  return {
    play,
    pause,
    toggle() {
      if (playing) pause();
      else play();
      return playing;
    },
    /** Перемещение по времени (скраб/шаги): часы + кадр превью (п. 1480). */
    seek(t) {
      anchorT = Math.max(0, Number.isFinite(t) ? t : 0);
      anchorBase = clockNow();
      render(anchorT);
    },
    preview(t) {
      render(Math.max(0, Number.isFinite(t) ? t : 0));
    },
    getTime: nowSec,
    isPlaying: () => playing,
    /**
     * Зацикливание (PLAY-04): при достижении end воспроизведение возвращается
     * к start. null — цикл выключен. Интервал обязан быть корректным.
     */
    setLoopRange(start, end) {
      if (
        typeof start === 'number' && typeof end === 'number' &&
        Number.isFinite(start) && Number.isFinite(end) && end > start
      ) {
        loop = { start: Math.max(0, start), end };
      } else {
        loop = null;
      }
      return loop ? { ...loop } : null;
    },
    getLoopRange() {
      return loop ? { ...loop } : null;
    },
    setMode(next) {
      mode = next === 'source' ? 'source' : 'program';
      render(nowSec());
      return mode;
    },
    getMode: () => mode,
    /**
     * Предпросмотр громкости клипа/дорожки (FIX-4): звук меняется на ходу
     * без операций и истории; фиксация — setClipGain/setTrackGain.
     */
    setClipGainPreview(clipId, gain) {
      if (gain == null) delete gainPreview.clipGains[clipId];
      else gainPreview.clipGains[clipId] = Math.max(0, Number(gain) || 0);
    },
    setTrackGainPreview(trackId, gain) {
      if (gain == null) delete gainPreview.trackGains[trackId];
      else gainPreview.trackGains[trackId] = Math.max(0, Number(gain) || 0);
    },
    /** Предпросмотр огибающей клипа (FX-01): points — массив {time, value}. */
    setClipEnvelopePreview(clipId, points) {
      if (points == null) delete gainPreview.envelopes[clipId];
      else gainPreview.envelopes[clipId] = points;
    },
    /** Предпросмотр Fade In/Out клипа (FX-01): {fadeIn, fadeOut} в секундах. */
    setClipFadesPreview(clipId, fades) {
      if (fades == null) delete gainPreview.fades[clipId];
      else gainPreview.fades[clipId] = fades;
    },
    /** Предпросмотр параметров эффекта (FX-04): params — частичный патч. */
    setEffectsPreview(clipId, effectId, params) {
      if (!effectsPreview[clipId]) effectsPreview[clipId] = {};
      if (params == null) {
        delete effectsPreview[clipId][effectId];
        if (!Object.keys(effectsPreview[clipId]).length) delete effectsPreview[clipId];
      } else {
        effectsPreview[clipId][effectId] = params;
      }
    },
    /** Перерисовать монитор (выделение/медиатека в режиме «Источник»). */
    refresh() {
      render(playing ? nowSec() : anchorT);
    },
    /** Сохранение кадра (FX-02): PNG-снимок текущего кадра монитора. */
    captureFrame() {
      const c = monitorCtx();
      if (!c || !c.canvas) return null;
      try {
        return c.canvas.toDataURL('image/png');
      } catch {
        return null;
      }
    },
    setMonitorVolume(volume, muted) {
      pool.setMonitorVolume(volume, muted);
      sourceSurface.setMonitorVolume(volume, muted);
      audio.setMasterVolume(volume, muted);
    },
    /** Диагностика/тесты: сколько декодеров живо (п. 24.2). */
    poolSize: () => pool.size(),
    /** Диагностика/тесты: сколько аудиоэлементов живо (п. 24.2). */
    audioSize: () => audio.size(),
    destroy() {
      playing = false;
      if (rafId) cancelAnimationFrame(rafId);
      rafId = 0;
      pool.destroy();
      sourceSurface.destroy();
      audio.destroy(); // элементы, узлы графа, AudioContext (п. 24.3, 28.4)
      for (const img of imageCache.values()) {
        try {
          img.src = '';
        } catch {
          /* элемент уже недоступен */
        }
      }
      imageCache.clear();
    },
  };
}
