/**
 * VideoFlow — кадры источников: извлечение, очередь запросов, ограниченный кэш
 * (п. 4.2 MEDIA-02, п. 25.1–25.2).
 *
 * Требования контракта:
 *  - не генерировать всю киноленту независимо от видимости (запрашивается только
 *    видимое окно);
 *  - не создавать видеодекодер на каждый клип (один элемент на ассет);
 *  - не хранить все кадры исходника (ограниченный LRU-кэш);
 *  - ключ кэша учитывает ассет, fingerprint, время, размер, поток (п. 25.2);
 *  - приоритет генерации: миниатюры медиатеки → видимая область → запас
 *    слева/справа → остальное (п. 25.2);
 *  - устаревшие результаты игнорируются (п. 25.2);
 *  - освобождение ресурсов при закрытии проекта и destroy (п. 25.1, 28.4).
 *
 * Чистая логика (frameKey, createFrameCache, createFrameQueue, clipFrameSlots)
 * не трогает DOM и детерминирована. Браузерное извлечение — createBrowserExtractor.
 */

const TIME_QUANTUM = 0.05;

/** Ключ кэша кадра (п. 25.2): ассет + fingerprint + время + размер + поток. */
export function frameKey({ assetId, fingerprint, time, width, height, streamId }) {
  const t = Math.round((time || 0) / TIME_QUANTUM) * TIME_QUANTUM;
  const fp = fingerprint ? `${fingerprint.size || 0}-${fingerprint.mtime || 0}` : 'nofp';
  return `${assetId}|${fp}|${t.toFixed(2)}|${width}x${height}|${streamId || '-'}`;
}

/**
 * Ограниченный LRU-кэш кадров. maxEntries — жёсткая граница (п. 25.1).
 */
export function createFrameCache({ maxEntries = 192 } = {}) {
  const map = new Map(); // key → frame (вставка в конец = свежий)
  return {
    maxEntries,
    has(key) {
      return map.has(key);
    },
    get(key) {
      if (!map.has(key)) return null;
      const frame = map.get(key);
      map.delete(key);
      map.set(key, frame); // LRU-touch
      return frame;
    },
    set(key, frame) {
      if (map.has(key)) map.delete(key);
      map.set(key, frame);
      while (map.size > maxEntries) {
        map.delete(map.keys().next().value); // вытеснение самого старого
      }
      return frame;
    },
    deleteAsset(assetId) {
      const prefix = `${assetId}|`;
      for (const key of [...map.keys()]) {
        if (key.startsWith(prefix)) map.delete(key);
      }
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
    keys() {
      return [...map.keys()];
    },
  };
}

/**
 * Очередь запросов с приоритетами и ограниченным параллелизмом (п. 25.2).
 * add({ key, priority, run }) → { cancel }. Дубликаты по key не ставятся
 * повторно. Приоритет 1 — важнее (миниатюры медиатеки), далее 2, 3.
 */
export function createFrameQueue({ concurrency = 2 } = {}) {
  /** @type {Array<{key:string, priority:number, seq:number, run:Function, done:Function, fail:Function, cancelled:boolean}>} */
  const pending = [];
  const inFlight = new Map(); // key → job
  let seq = 0;

  function pump() {
    while (inFlight.size < concurrency && pending.length) {
      pending.sort((a, b) => a.priority - b.priority || a.seq - b.seq);
      const job = pending.shift();
      if (job.cancelled) continue;
      inFlight.set(job.key, job);
      Promise.resolve()
        .then(() => job.run())
        .then((result) => {
          inFlight.delete(job.key);
          if (!job.cancelled) job.done(result);
          pump();
        }, (err) => {
          inFlight.delete(job.key);
          if (!job.cancelled) job.fail(err);
          pump();
        });
    }
  }

  return {
    concurrency,
    add({ key, priority = 2, run, done = () => {}, fail = () => {} }) {
      if (inFlight.has(key) || pending.some((j) => j.key === key)) {
        return { cancel: () => {}, duplicate: true };
      }
      const job = { key, priority, seq: seq++, run, done, fail, cancelled: false };
      pending.push(job);
      pump();
      return {
        cancel: () => {
          job.cancelled = true;
          const i = pending.indexOf(job);
          if (i >= 0) pending.splice(i, 1);
        },
      };
    },
    cancelAll() {
      for (const job of pending) job.cancelled = true;
      pending.length = 0;
    },
    stats() {
      return { pending: pending.length, inFlight: inFlight.size };
    },
  };
}

/**
 * Раскладка кадров киноленты клипа (чистая функция): слоты равномерно по
 * длительности клипа, время — по источнику (sourceIn..sourceOut, с учётом
 * скорости время клипа и источника совпадают по границам диапазона).
 * Возвращает [{ time, x, w }]; cell — целевая ширина слота в px.
 */
export function clipFrameSlots(clip, cssW, cell = 48) {
  const count = Math.max(1, Math.ceil(cssW / cell));
  const slotW = cssW / count;
  const inPoint = clip.kind === 'image' ? 0 : clip.sourceIn;
  const outPoint = clip.kind === 'image' ? (clip.sourceOut || 0) : clip.sourceOut;
  const slots = [];
  for (let i = 0; i < count; i++) {
    const frac = (i + 0.5) / count;
    const time = clip.kind === 'image' ? 0 : inPoint + (outPoint - inPoint) * frac;
    slots.push({ time, x: i * slotW, w: slotW });
  }
  return slots;
}

/**
 * Размер извлекаемого кадра под ширину слота: дискретные ступени качества
 * 96/192/320 (входят в ключ кэша — при зуме запрашивается более чёткий кадр,
 * старые ступени остаются в кэше без пересъёмки).
 */
export function frameSizeFor(slotWCss, dpr = 1) {
  const need = Math.round((slotWCss || 0) * (dpr || 1));
  const width = need <= 96 ? 96 : need <= 192 ? 192 : 320;
  return { width, height: Math.round((width * 9) / 16) };
}

/**
 * Браузерский извлекатель кадров: один media-элемент на ассет (п. 25.1),
 * seek по времени источника, отрисовка в offscreen-канвас без растяжения
 * (пропорции сохраняются, кадр кадрируется по типу fit).
 * extract({ assetId, file, url, time, width, height, fit }) →
 *   Promise<{ ok: true, frame: HTMLCanvasElement } | { ok: false, error }>.
 */
export function createBrowserExtractor({ doc } = {}) {
  const documentRef = doc || (typeof document !== 'undefined' ? document : null);
  /** @type {Map<string, { el: HTMLVideoElement|HTMLImageElement, ready: Promise<boolean> }>} */
  const elements = new Map();

  function ensureVideo(assetId, url) {
    let e = elements.get(assetId);
    if (e) return e;
    const video = documentRef.createElement('video');
    video.preload = 'auto';
    video.muted = true;
    video.playsInline = true;
    const ready = new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 8000);
      video.onloadeddata = () => { clearTimeout(t); resolve(true); };
      video.onerror = () => { clearTimeout(t); resolve(false); };
    });
    video.src = url;
    e = { el: video, ready };
    elements.set(assetId, e);
    return e;
  }

  function ensureImage(assetId, url) {
    let e = elements.get(assetId);
    if (e) return e;
    const img = documentRef.createElement('img');
    const ready = new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), 8000);
      img.onload = () => { clearTimeout(t); resolve(true); };
      img.onerror = () => { clearTimeout(t); resolve(false); };
    });
    img.src = url;
    e = { el: img, ready };
    elements.set(assetId, e);
    return e;
  }

  function drawContained(c, src, sw, sh, w, h, fit) {
    const scale = fit === 'contain'
      ? Math.min(w / sw, h / sh)
      : Math.max(w / sw, h / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    c.fillStyle = '#000000';
    c.fillRect(0, 0, w, h);
    c.drawImage(src, (w - dw) / 2, (h - dh) / 2, dw, dh);
  }

  return {
    async extract({ assetId, file, url, time = 0, width = 64, height = 36, fit = 'cover', kind = 'video' }) {
      if (!documentRef) return { ok: false, error: { code: 'NO_DOM', message: 'извлечение кадров недоступно' } };
      const canvas = documentRef.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const c = canvas.getContext('2d');
      if (kind === 'image') {
        const e = ensureImage(assetId, url);
        if (!(await e.ready)) return { ok: false, error: { code: 'FRAME_FAILED', message: 'изображение не читается' } };
        const src = e.el;
        drawContained(c, src, src.naturalWidth || width, src.naturalHeight || height, width, height, 'contain');
        return { ok: true, frame: canvas };
      }
      const e = ensureVideo(assetId, url);
      if (!(await e.ready)) return { ok: false, error: { code: 'FRAME_FAILED', message: 'видео не читается' } };
      const video = e.el;
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 4000);
        video.onseeked = () => { clearTimeout(t); resolve(); };
        try {
          video.currentTime = Math.max(0, time);
        } catch {
          clearTimeout(t);
          resolve();
        }
      });
      const vw = video.videoWidth || width;
      const vh = video.videoHeight || height;
      drawContained(c, video, vw, vh, width, height, fit);
      return { ok: true, frame: canvas };
    },
    destroy() {
      for (const e of elements.values()) {
        try {
          e.el.onload = null;
          e.el.onerror = null;
          if (e.el.removeAttribute) e.el.removeAttribute('src');
          if (typeof e.el.load === 'function') e.el.load();
        } catch { /* элемент уже удалён */ }
      }
      elements.clear();
    },
  };
}

/**
 * Провайдер кадров: кэш + очередь + анти-устаревание (п. 25.2).
 * request(desc, cb) — cb вызывается только для НОВЫХ кадров (кэш-попадания
 * возвращаются синхронно полем cached); результаты, пришедшие после
 * invalidate() или исчезновения цели, игнорируются.
 */
export function createFrameProvider({ cache, queue, extractor, getUrl, getFile }) {
  const _cache = cache || createFrameCache();
  const _queue = queue || createFrameQueue();
  /** Ожидающие результат подписчики по ключу (дедуп запросов без потери cb). */
  const waiters = new Map();
  let generation = 0;
  let destroyed = false;

  function request(desc, cb = () => {}) {
    if (destroyed) return { cancel: () => {} };
    const key = frameKey(desc);
    // Источник кадра: браузерному извлечению нужен url/file (Media Store).
    // Заполняем только недостающее — агентский путь передаёт свои данные.
    const full = { ...desc };
    if (full.url == null && typeof getUrl === 'function') full.url = getUrl(desc.assetId);
    if (full.file == null && typeof getFile === 'function') full.file = getFile(desc.assetId);
    const hit = _cache.get(key);
    if (hit) {
      cb(hit, desc, true);
      return { cancel: () => {}, cached: true };
    }
    const list = waiters.get(key);
    if (list) {
      list.push(cb); // тот же кадр уже запрошен — подписаться на результат
      return { cancel: () => {}, duplicate: true };
    }
    waiters.set(key, [cb]);
    const gen = generation;
    const settle = (frame, err) => {
      const cbs = waiters.get(key) || [];
      waiters.delete(key);
      if (destroyed || gen !== generation) return; // устаревший результат (п. 25.2)
      if (frame) _cache.set(key, frame);
      for (const fn of cbs) fn(frame || null, desc, false, err);
    };
    return _queue.add({
      key,
      priority: desc.priority || 2,
      run: () => extractor.extract(full),
      done: (res) => settle(
        res && res.ok ? res.frame : null,
        res && res.ok ? undefined : ((res && res.error) || { code: 'FRAME_FAILED' }),
      ),
      fail: () => settle(null, { code: 'FRAME_FAILED' }),
    });
  }

  return {
    request,
    cache: _cache,
    queue: _queue,
    /** Сброс поколения: ожидающиеся результаты игнорируются, кэш очищается. */
    invalidate() {
      generation += 1;
      _queue.cancelAll();
      waiters.clear();
      _cache.clear();
    },
    invalidateAsset(assetId) {
      generation += 1;
      _cache.deleteAsset(assetId);
    },
    /** Закрытие проекта / destroy экземпляра: ресурсы освобождаются (п. 25.1). */
    clear() {
      generation += 1;
      _queue.cancelAll();
      waiters.clear();
      _cache.clear();
    },
    destroy() {
      destroyed = true;
      generation += 1;
      _queue.cancelAll();
      waiters.clear();
      _cache.clear();
      if (extractor && typeof extractor.destroy === 'function') extractor.destroy();
    },
    stats() {
      return { cache: _cache.size(), ..._queue.stats() };
    },
  };
}
