/**
 * VideoFlow — аудиоволны (п. 4.3 MEDIA-03, п. 25.3).
 *
 * Представление амплитудных данных совпадает с формой ответа агентского
 * video_waveform (VIDEOFLOW_AGENT.md, п. 8.1–8.2): { duration, start, end,
 * samples, peaks[] }, где каждый элемент peaks — максимальная абсолютная
 * амплитуда временного интервала в диапазоне 0..1 (максимум по каналам).
 *
 * Требования контракта:
 *  - допустимые источники: браузерное декодирование (WebAudio) и расчёт
 *    агентом (video_waveform); для крупных файлов предпочтителен агент (п. 25.3);
 *  - ограничение ресурсоёмких операций: декодирование последовательно (очередь
 *    с параллелизмом 1), один AudioContext на декодер, ограниченный кэш;
 *  - состояния загрузки и недоступности обозначаются явно (п. 25.3);
 *  - ресурсы освобождаются при закрытии проекта и destroy (п. 25.1, 28.4).
 *
 * Чистые функции (computePeaks, peaksForColumns) детерминированы и не трогают
 * DOM/WebAudio.
 */

/**
 * Расчёт пиков из декодированных каналов (чистая функция).
 * channels: массив объектов канала { data: Float32Array, sampleRate? };
 * samples — число интервалов.
 */
export function computePeaks(channels, samples = 4096) {
  const list = (channels || []).filter((ch) => ch && ch.data && ch.data.length);
  if (!list.length) {
    return { start: 0, end: 0, samples: 0, peaks: [] };
  }
  const data0 = list[0].data;
  const length = data0.length;
  const rate = list[0].sampleRate || 44100;
  const n = Math.max(1, Math.min(samples, length));
  const peaks = new Array(n).fill(0);
  for (const ch of list) {
    const per = ch.data.length / n;
    for (let i = 0; i < n; i++) {
      const from = Math.floor(i * per);
      const to = Math.min(ch.data.length, Math.max(from + 1, Math.floor((i + 1) * per)));
      let max = 0;
      for (let s = from; s < to; s++) {
        const v = ch.data[s] < 0 ? -ch.data[s] : ch.data[s];
        if (v > max) max = v;
      }
      if (max > peaks[i]) peaks[i] = max > 1 ? 1 : max; // 0..1, максимум по каналам
    }
  }
  return { start: 0, end: length / rate, samples: n, peaks };
}

/**
 * Выборка пиков под отрисовку (чистая функция): диапазон источника [from, to)
 * прореживается до columns столбцов (каждый — максимум своего интервала).
 * Учитывает масштаб и выборку: при любой ширине столбец покрывает свой
 * интервал исходника (п. 4.3 «отрисовка с учётом выборки и скорости»).
 */
export function peaksForColumns(wave, from, to, columns) {
  const out = new Array(Math.max(1, columns)).fill(0);
  if (!wave || !wave.peaks || !wave.peaks.length || !(to > from)) return out;
  const n = wave.peaks.length;
  const wStart = wave.start || 0;
  const wEnd = wave.end || 0;
  const wDur = wEnd - wStart;
  if (!(wDur > 0)) return out;
  for (let col = 0; col < out.length; col++) {
    const t0 = from + (to - from) * (col / out.length);
    const t1 = from + (to - from) * ((col + 1) / out.length);
    let i0 = Math.floor(((t0 - wStart) / wDur) * n);
    let i1 = Math.ceil(((t1 - wStart) / wDur) * n);
    i0 = Math.max(0, Math.min(n - 1, i0));
    i1 = Math.max(i0 + 1, Math.min(n, i1));
    let max = 0;
    for (let i = i0; i < i1; i++) {
      const v = wave.peaks[i] || 0;
      if (v > max) max = v;
    }
    out[col] = max;
  }
  return out;
}

/**
 * Ограниченный кэш волн: assetId → { status: 'loading'|'ok'|'unavailable', wave?, reason? }.
 */
export function createWaveStore({ maxEntries = 24 } = {}) {
  const map = new Map();
  return {
    maxEntries,
    get(assetId) {
      return map.get(assetId) || null;
    },
    set(assetId, entry) {
      if (map.has(assetId)) map.delete(assetId);
      map.set(assetId, entry);
      while (map.size > maxEntries) map.delete(map.keys().next().value);
      return entry;
    },
    delete(assetId) {
      return map.delete(assetId);
    },
    clear() {
      map.clear();
    },
    size() {
      return map.size;
    },
  };
}

/**
 * Браузерный декодер волн (WebAudio): decode(file) → WaveData.
 * Один AudioContext на декодер; декодирование идёт через очередь провайдера
 * (параллелизм 1 — ограничение ресурсоёмких операций).
 */
export function createBrowserWaveDecoder({ samples = 4096, Ctor } = {}) {
  let audioCtx = null;
  function ctx() {
    if (audioCtx) return audioCtx;
    const C = Ctor
      || (typeof AudioContext !== 'undefined' ? AudioContext : null)
      || (typeof webkitAudioContext !== 'undefined' ? webkitAudioContext : null);
    if (!C) return null;
    try {
      audioCtx = new C();
    } catch {
      return null;
    }
    return audioCtx;
  }
  return {
    async decode(file) {
      const ac = ctx();
      if (!ac || !file || typeof file.arrayBuffer !== 'function') {
        return { ok: false, error: { code: 'DECODE_UNAVAILABLE', message: 'WebAudio-декодирование недоступно' } };
      }
      try {
        const buf = await file.arrayBuffer();
        const audio = await ac.decodeAudioData(buf);
        const channels = [];
        for (let i = 0; i < audio.numberOfChannels; i++) {
          channels.push({ data: audio.getChannelData(i), sampleRate: audio.sampleRate });
        }
        const wave = computePeaks(channels, samples);
        wave.duration = audio.duration;
        wave.end = audio.duration;
        return { ok: true, wave };
      } catch (err) {
        return { ok: false, error: { code: 'DECODE_FAILED', message: (err && err.message) || 'аудио не декодируется' } };
      }
    },
    destroy() {
      if (audioCtx) {
        try {
          if (typeof audioCtx.close === 'function') audioCtx.close();
        } catch { /* контекст уже закрыт */ }
        audioCtx = null;
      }
    },
  };
}

/**
 * Провайдер волн: выбор источника расчёта (агент/браузер), последовательная
 * очередь, состояния loading/ok/unavailable, анти-устаревание (п. 25.3).
 *
 * Источники (п. 25.3): браузерное декодирование поддерживаемого материала и
 * расчёт агентом; для крупных файлов при доступном агенте агент предпочтительнее.
 * mediaAdapter.getWave({ assetId, asset, samples, start, end }) →
 *   { ok: true, wave } | { ok: false, error } — интерфейс агентского fallback.
 * getFile(assetId) → File источника (например, из Media Store) для браузерного
 * декодирования.
 */
export function createWaveProvider({ store, decoder, mediaAdapter, getFile, largeFileBytes = 48 * 1024 * 1024 }) {
  const _store = store || createWaveStore();
  const inflight = new Set(); // assetId в обработке (дедуп)
  const listeners = new Map(); // assetId → [cb]
  let queueChain = Promise.resolve(); // последовательное выполнение (параллелизм 1)
  let generation = 0;
  let destroyed = false;

  function settle(assetId, entry) {
    _store.set(assetId, entry);
    const cbs = listeners.get(assetId) || [];
    listeners.delete(assetId);
    for (const cb of cbs) cb(entry);
    return entry;
  }

  async function compute(assetId, asset, gen) {
    const desc = { assetId, asset, samples: 4096, start: 0, end: asset ? asset.duration : undefined };
    const file = typeof getFile === 'function' ? getFile(assetId) : null;
    const size = asset && asset.fingerprint && asset.fingerprint.size ? asset.fingerprint.size : 0;
    const hasAdapter = mediaAdapter && typeof mediaAdapter.getWave === 'function';
    const useAdapterFirst = hasAdapter && size > largeFileBytes;
    const tryAdapter = () => (hasAdapter ? Promise.resolve(mediaAdapter.getWave(desc)) : Promise.resolve(null));
    const tryBrowser = () => (decoder ? decoder.decode(file) : Promise.resolve(null));

    let result = null;
    if (useAdapterFirst) {
      result = await tryAdapter();
      if (!result || !result.ok) result = await tryBrowser();
    } else {
      result = await tryBrowser();
      if (!result || !result.ok) result = await tryAdapter();
    }
    if (destroyed || gen !== generation) return null; // устаревший результат (п. 25.3)
    if (result && result.ok && result.wave) {
      return settle(assetId, { status: 'ok', wave: result.wave });
    }
    return settle(assetId, {
      status: 'unavailable',
      reason: (result && result.error && result.error.message) || 'волна недоступна',
    });
  }

  return {
    store: _store,
    /**
     * Запрос волны источника. cb(entry) — по завершении расчёта либо
     * мгновенно, если статус уже известен. Повторные запросы в полёте
     * подписываются на тот же результат (дедуп).
     */
    request(assetId, asset, cb = () => {}) {
      if (destroyed) return;
      const known = _store.get(assetId);
      if (known && known.status !== 'loading') {
        cb(known);
        return;
      }
      if (inflight.has(assetId)) {
        const list = listeners.get(assetId);
        if (list) list.push(cb);
        return;
      }
      _store.set(assetId, { status: 'loading' });
      listeners.set(assetId, [cb]);
      inflight.add(assetId);
      const gen = generation;
      queueChain = queueChain.then(() => compute(assetId, asset, gen)).then(() => {
        inflight.delete(assetId);
      }, () => {
        inflight.delete(assetId);
        if (!destroyed && gen === generation) settle(assetId, { status: 'unavailable', reason: 'ошибка расчёта волны' });
      });
    },
    /** Сброс: ожидающиеся результаты игнорируются (п. 25.3). */
    invalidate() {
      generation += 1;
      listeners.clear();
      _store.clear();
    },
    invalidateAsset(assetId) {
      generation += 1;
      listeners.delete(assetId);
      _store.delete(assetId);
    },
    /** Закрытие проекта: ресурсы освобождаются (п. 25.1). */
    clear() {
      generation += 1;
      listeners.clear();
      _store.clear();
    },
    destroy() {
      destroyed = true;
      generation += 1;
      listeners.clear();
      _store.clear();
      if (decoder && typeof decoder.destroy === 'function') decoder.destroy();
    },
  };
}
