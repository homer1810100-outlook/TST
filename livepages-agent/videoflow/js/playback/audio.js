/**
 * VideoFlow — Playback: WebAudio-граф (STAGE 05, PLAY-03; п. 24.3).
 * Слой Playback (п. 4.1). Структура — js/playback/audio.js (п. 4.3).
 *
 * Топология: аудиоэлемент клипа → MediaElementSource → clipGain → master →
 * destination; master → analyser (индикатор уровня). Громкость клипа/дорожки/
 * mute уже входят в gain элемента оценки ядра (effectiveGain, п. 12.3) —
 * значение применяется каждый тик, изменения слышны без перезапуска (п. 24.3).
 * Громкость монитора (п. 12.3) применяется ТОЛЬКО при прослушивании (master),
 * в экспорт не входит.
 *
 * Видеодекодеры не дублируют звук: весь звук проекта идёт через аудиоклипы
 * (D05: видео и исходный звук — отдельные связанные клипы).
 *
 * Fallback: если WebAudio недоступен, аудиоэлементы звучат нативно
 * (el.volume = gain × громкость монитора) — честная деградация без графа.
 *
 * mediaFactory(url) — шов создания элементов (тесты/адаптеры);
 * audioContextFactory() → AudioContext — шов контекста (тесты).
 */

import { createVideoSurface } from './video.js?v=vf20261226f';

export function createAudioGraph(options = {}) {
  const { mediaFactory, audioContextFactory, onStatus, onState } = options;

  /** clipId → { surface, srcNode, gainNode, gain } */
  const entries = new Map();

  let ctx = null;
  let master = null;
  let analyser = null;
  let levelBuf = null;
  let initTried = false;
  let graphAvailable = false;
  let monVolume = 1;
  let monMuted = false;

  function ensureContext() {
    if (initTried) return graphAvailable;
    initTried = true;
    try {
      const make =
        typeof audioContextFactory === 'function'
          ? audioContextFactory
          : () => {
              const AC =
                (typeof AudioContext !== 'undefined' && AudioContext) ||
                (typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext)) ||
                null;
              return AC ? new AC() : null;
            };
      ctx = make();
      if (!ctx) return false;
      master = ctx.createGain();
      master.connect(ctx.destination);
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      master.connect(analyser);
      levelBuf = new Uint8Array(analyser.fftSize);
      applyMaster();
      graphAvailable = true;
    } catch {
      ctx = null;
      graphAvailable = false;
      if (typeof onStatus === 'function') {
        onStatus('Звук: WebAudio недоступен — используется нативное воспроизведение элементов');
      }
    }
    return graphAvailable;
  }

  function applyMaster() {
    if (master) master.gain.value = monMuted ? 0 : monVolume;
  }

  function clamp01(v) {
    return Math.min(1, Math.max(0, v));
  }

  function applyEntryGain(entry) {
    if (entry.gainNode) {
      entry.gainNode.gain.value = entry.gain;
      return;
    }
    // Fallback без графа: громкость несёт сам элемент (монитор — домножением).
    try {
      const el = entry.surface.element();
      if (el) {
        el.volume = clamp01(entry.gain * (monMuted ? 0 : monVolume));
      }
    } catch {
      /* недоступно в тестовой среде */
    }
  }

  return {
    /** Доступен ли граф (первый вызов инициализирует контекст). */
    available() {
      return ensureContext();
    },

    /** Часы графа (п. 24.4: временная база синхронизации — AudioContext). */
    now() {
      return ensureContext() && ctx ? ctx.currentTime : 0;
    },

    /**
     * Элемент клипа: создаётся при первом запросе; url='' — источник offline.
     * Граф: element → MediaElementSource → gain → master.
     */
    ensure(clipId, url) {
      let entry = entries.get(clipId);
      if (!entry) {
        const hasGraph = ensureContext();
        const surface = createVideoSurface({ mediaFactory, onStatus, onState, kind: 'audio' });
        surface.load(url || null);
        entry = { surface, srcNode: null, gainNode: null, gain: 1 };
        if (hasGraph) {
          const el = surface.element();
          if (el) {
            try {
              entry.srcNode = ctx.createMediaElementSource(el);
              entry.gainNode = ctx.createGain();
              entry.srcNode.connect(entry.gainNode);
              entry.gainNode.connect(master);
            } catch {
              // элемент уже использован графом — остаёмся на нативном звуке
              entry.srcNode = null;
              entry.gainNode = null;
            }
          }
        }
        entries.set(clipId, entry);
      }
      entry.surface.load(url || null);
      applyEntryGain(entry);
      return entry;
    },

    /** Итоговая громкость клипа из оценки ядра (п. 12.3/24.3 — живые изменения). */
    setGain(clipId, gain) {
      const entry = entries.get(clipId);
      if (!entry) return;
      entry.gain = typeof gain === 'number' && gain >= 0 ? gain : 1;
      applyEntryGain(entry);
    },

    /**
     * Синхронизация с общими часами: дрейф > 80 мс — перемотка; wantPlaying
     * запускает элемент и возобновляет контекст (жест пользователя — Play).
     */
    sync(clipId, sourceTime, rate, wantPlaying) {
      const entry = entries.get(clipId);
      if (!entry) return;
      const el = entry.surface.element();
      if (!el) return;
      const speed = rate > 0 ? rate : 1;
      // Сохранение высоты тона при изменении скорости (п. 13.2) — если движок
      // поддерживает; на крайних скоростях звук зависит от браузера.
      if ('preservePitch' in el && el.preservePitch !== true) {
        try {
          el.preservePitch = true;
        } catch {
          /* движок не поддерживает сохранение высоты тона */
        }
      }
      if (el.playbackRate !== speed) {
        try {
          el.playbackRate = speed;
        } catch {
          /* браузер может отклонить скорость */
        }
      }
      const drift = Math.abs((el.currentTime || 0) - (sourceTime || 0));
      if (drift > 0.08) entry.surface.seekTo(sourceTime);
      if (wantPlaying) {
        if (el.paused) {
          if (graphAvailable && ctx && typeof ctx.resume === 'function' && ctx.state !== 'running') {
            const p = ctx.resume();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          }
          const p = el.play();
          if (p && typeof p.catch === 'function') {
            p.catch(() => {
              if (typeof onStatus === 'function') {
                onStatus('Браузер запретил автозапуск — нажмите Play');
              }
            });
          }
        }
      } else if (!el.paused) {
        el.pause();
      }
    },

    /** Освобождение декодеров вне набора keepIds (п. 24.2, 28.4). */
    prune(keepIds) {
      const keep = new Set(keepIds);
      for (const [id, entry] of [...entries]) {
        if (!keep.has(id)) {
          if (entry.srcNode) {
            try {
              entry.srcNode.disconnect();
              entry.gainNode.disconnect();
            } catch {
              /* уже отключён */
            }
          }
          entry.surface.destroy();
          entries.delete(id);
        }
      }
    },

    /** Пауза останавливает все источники (п. 24.4: после паузы звука нет). */
    pauseAll() {
      for (const entry of entries.values()) entry.surface.pause();
    },

    /** Громкость монитора (п. 12.3: только прослушивание, не экспорт). */
    setMasterVolume(volume, muted) {
      monVolume = Math.min(1, Math.max(0, volume));
      monMuted = !!muted;
      applyMaster();
      if (!graphAvailable) {
        for (const entry of entries.values()) applyEntryGain(entry);
      }
    },

    /** Уровень сигнала монитора, RMS 0..1 (индикатор уровня). */
    level() {
      if (!ensureContext() || !analyser) return 0;
      if (!levelBuf || levelBuf.length !== analyser.fftSize) {
        levelBuf = new Uint8Array(analyser.fftSize || 256);
      }
      try {
        analyser.getByteTimeDomainData(levelBuf);
      } catch {
        return 0;
      }
      let sum = 0;
      for (let i = 0; i < levelBuf.length; i++) {
        const v = (levelBuf[i] - 128) / 128;
        sum += v * v;
      }
      return Math.sqrt(sum / levelBuf.length);
    },

    size() {
      return entries.size;
    },

    /** Освобождение ресурсов: элементы, узлы, контекст (п. 28.4). */
    destroy() {
      for (const entry of entries.values()) {
        if (entry.srcNode) {
          try {
            entry.srcNode.disconnect();
            entry.gainNode.disconnect();
          } catch {
            /* уже отключён */
          }
        }
        entry.surface.destroy();
      }
      entries.clear();
      if (ctx && typeof ctx.close === 'function') {
        try {
          const p = ctx.close();
          if (p && typeof p.catch === 'function') p.catch(() => {});
        } catch {
          /* контекст уже закрыт */
        }
      }
      ctx = null;
      master = null;
      analyser = null;
      graphAvailable = false;
      initTried = true;
    },
  };
}
