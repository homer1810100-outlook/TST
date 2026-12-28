/**
 * VideoFlow — Playback: поверхность видео (один медиаэлемент).
 * STAGE 05, PLAY-01 (слой Playback, п. 4.1 «Воспроизведение, синхронизация,
 * композиция»). Медиаэлемент создаётся только для активного источника
 * (п. 24.2); пул декодеров — PLAY-02.
 *
 * П. 24.4: устаревшие асинхронные результаты seek НЕ замещают актуальную
 * позицию (поколение запроса). П. 24.5: ошибка декодирования — явное
 * состояние («формат не воспроизводится»), а не чёрный экран.
 *
 * mediaFactory(url) → медиа-объект с контрактом HTMLVideoElement (src,
 * currentTime, playbackRate, volume, muted, paused, videoWidth/Height,
 * play(), pause(), addEventListener) — шов для тестов и будущих адаптеров.
 */

export function createVideoSurface({ mediaFactory, onStatus, onState, kind } = {}) {
  const create =
    typeof mediaFactory === 'function'
      ? mediaFactory
      : (url, k) => {
          const v = document.createElement(k === 'audio' ? 'audio' : 'video');
          v.crossOrigin = 'anonymous';
          v.preload = 'auto';
          if (k !== 'audio') v.playsInline = true;
          v.src = url;
          return v;
        };

  /** @type {null | ReturnType<typeof create>} */
  let el = null;
  let url = null;
  let gen = 0; // поколение seek: «seeked» старого поколения игнорируется
  let requestedGen = 0;
  let failed = false;
  let framed = false;
  let monVolume = 1; // громкость монитора переносится на новые элементы
  let monMuted = false;
  let audible = true; // звук слоя: только верхний активный (до PLAY-03)

  function applyVolume() {
    if (!el) return;
    try {
      el.volume = monVolume;
      el.muted = monMuted || !audible;
    } catch {
      /* недоступно в тестовой среде */
    }
  }

  function notify() {
    if (typeof onState === 'function') onState();
  }

  function attach(node) {
    node.addEventListener('error', () => {
      failed = true;
      framed = false;
      if (typeof onStatus === 'function') {
        onStatus('Источник не воспроизводится браузером (формат или кодек не поддерживается)');
      }
      notify();
    });
    node.addEventListener('seeked', () => {
      if (requestedGen !== gen) return; // устаревший результат (п. 24.4)
      framed = true;
      notify();
    });
    node.addEventListener('loadeddata', () => {
      if (requestedGen === gen) framed = true;
      notify();
    });
    node.addEventListener('canplay', () => {
      if (requestedGen === gen && !failed) framed = true;
      notify();
    });
  }

  return {
    /**
     * Загрузка источника: при смене url создаётся новый элемент (старый
     * освобождается). Возвращает true, если источник изменился.
     */
    load(nextUrl) {
      if (nextUrl === url && el) return false;
      if (el) {
        try {
          el.pause();
          el.removeAttribute('src');
        } catch {
          /* элемент уже недоступен */
        }
      }
      url = nextUrl || null;
      failed = false;
      framed = false;
      gen += 1;
      requestedGen = gen;
      el = url ? create(url, kind || 'video') : null;
      if (el) attach(el);
      applyVolume();
      notify();
      return true;
    },

    /** Явный переход к моменту источника (скраб/резкий сдвиг). */
    seekTo(sourceTime) {
      if (!el || failed) return;
      gen += 1;
      requestedGen = gen;
      try {
        el.currentTime = Math.max(0, sourceTime || 0);
      } catch {
        /* элемент ещё не готов принимать currentTime */
      }
    },

    /**
     * Синхронизация с часами проекта: устранение дрейфа (>120 мс),
     * скорость, воспроизведение/пауза. wantPlaying=false — только кадр.
     */
    syncTo(sourceTime, rate, wantPlaying) {
      if (!el || failed) return;
      const speed = rate > 0 ? rate : 1;
      if (el.playbackRate !== speed) {
        try {
          el.playbackRate = speed;
        } catch {
          /* браузер может отклонить крайнюю скорость */
        }
      }
      const drift = Math.abs((el.currentTime || 0) - (sourceTime || 0));
      if (drift > 0.12) this.seekTo(sourceTime);
      if (wantPlaying) {
        if (el.paused) {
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

    /** Пауза источника (п. 24.4: при паузе прекращается всё). */
    pause() {
      if (el && !el.paused) el.pause();
    },

    /** Громкость монитора (п. 12.3/1004: только прослушивание, не экспорт). */
    setMonitorVolume(volume, muted) {
      monVolume = Math.min(1, Math.max(0, volume));
      monMuted = !!muted;
      applyVolume();
    },

    /** Звук слоя: только верхний активный видеоклип (до WebAudio в PLAY-03). */
    setAudible(next) {
      audible = !!next;
      applyVolume();
    },

    /** Кадр для drawImage: null, если кадра нет или источник неисправен. */
    frame() {
      return el && framed && !failed ? el : null;
    },

    /** Медиаэлемент (для маршрутизации в WebAudio-граф, PLAY-03). */
    element() {
      return el;
    },

    /** Есть ли элемент и его url (диагностика/тесты). */
    source() {
      return el ? { url, failed, framed, currentTime: el.currentTime || 0 } : null;
    },

    destroy() {
      if (el) {
        try {
          el.pause();
          el.removeAttribute('src');
        } catch {
          /* элемент уже недоступен */
        }
      }
      el = null;
      url = null;
    },
  };
}

/**
 * Пул медиадекодеров (STAGE 05, PLAY-02; п. 24.2: элементы создаются для
 * активных и ближайших необходимых источников, НЕ для всех клипов проекта).
 * Ключ — id клипа: несколько поверхностей живут одновременно (два кадра
 * перехода, наложение слоёв), лишние освобождаются prune().
 */
export function createVideoPool(options = {}) {
  const { mediaFactory, onStatus, onState } = options;
  /** @type {Map<string, ReturnType<typeof createVideoSurface>>} */
  const pool = new Map();
  let monVolume = 1;
  let monMuted = false;

  return {
    /** Поверхность клипа: создаётся при первом запросе. url='' — источник offline. */
    ensure(clipId, url) {
      let s = pool.get(clipId);
      if (!s) {
        s = createVideoSurface({ mediaFactory, onStatus, onState, kind: 'video' });
        pool.set(clipId, s);
      }
      s.load(url || null);
      s.setMonitorVolume(monVolume, monMuted);
      return s;
    },

    get(clipId) {
      return pool.get(clipId) || null;
    },

    /** Освобождение декодеров вне набора keepIds (п. 24.2, 28.4). */
    prune(keepIds) {
      const keep = new Set(keepIds);
      for (const [id, s] of [...pool]) {
        if (!keep.has(id)) {
          s.destroy();
          pool.delete(id);
        }
      }
    },

    setMonitorVolume(volume, muted) {
      monVolume = Math.min(1, Math.max(0, volume));
      monMuted = !!muted;
      for (const s of pool.values()) s.setMonitorVolume(monVolume, monMuted);
    },

    pauseAll() {
      for (const s of pool.values()) s.pause();
    },

    size() {
      return pool.size;
    },

    destroy() {
      for (const s of pool.values()) s.destroy();
      pool.clear();
    },
  };
}
