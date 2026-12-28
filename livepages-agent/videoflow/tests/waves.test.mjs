/**
 * tests/waves.test.mjs — MEDIA-03: аудиоволны (пики, выборка, состояния, ресурсы).
 *
 * Покрытие:
 *  1. computePeaks: амплитуды 0..1, максимум по каналам и по интервалу (п. 8.2
 *     агент-дока — форма данных).
 *  2. peaksForColumns: выборка/прореживание под ширину отрисовки (п. 4.3).
 *  3. WaveStore: ограниченный кэш (п. 25.1).
 *  4. WaveProvider: источники расчёта (браузер/агент, предпочтение агента для
 *     крупных файлов — п. 25.3), последовательность декодирования, дедуп,
 *     состояния loading/ok/unavailable, анти-устаревание, освобождение
 *     ресурсов (п. 25.1, 28.4).
 *
 * Запуск: node tests/waves.test.mjs
 */

import {
  computePeaks, peaksForColumns, createWaveStore, createWaveProvider,
} from '../js/media/waves.js?v=vf20261220g';

let total = 0;
let failed = 0;

function check(cond, name) {
  total += 1;
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${name}`);
  }
}

function checkEq(a, b, name) {
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  const cut = (s) => (s && s.length > 120 ? `${s.slice(0, 117)}...` : s);
  check(ja === jb, `${name} (получено ${cut(ja)}, ожидалось ${cut(jb)})`);
}

const tick = () => new Promise((r) => setTimeout(r, 0));

/* ═══ 1. Представление амплитудных данных (п. 8.1–8.2 агент-дока) ═══ */
console.log('1. computePeaks');
{
  const ch = { data: new Float32Array([0, 0.5, -0.75, 0.25, 0, 0, 0, 1]), sampleRate: 8 };
  const wave = computePeaks([ch], 4);
  checkEq(wave.samples, 4, '4 интервала');
  checkEq(wave.peaks, [0.5, 0.75, 0, 1], 'максимум |амплитуды| по интервалу (0..1)');
  checkEq(wave.start, 0, 'начало диапазона');
  checkEq(wave.end, 1, 'конец = длительность (8 сэмплов / 8 Гц)');

  // Максимум по каналам.
  const ch2 = { data: new Float32Array([0.25, 0, 0, 0, 0.75, 0, 0, 0]), sampleRate: 8 };
  const two = computePeaks([ch, ch2], 4);
  checkEq(two.peaks, [0.5, 0.75, 0.75, 1], 'максимум по каналам');

  // Кламп до 1 и пустой ввод.
  checkEq(computePeaks([{ data: new Float32Array([2, -3]), sampleRate: 2 }], 1).peaks, [1], 'амплитуды клампуются до 1');
  checkEq(computePeaks([], 4).peaks, [], 'нет каналов → пустые пики');

  // Число интервалов ограничено длиной сигнала.
  checkEq(computePeaks([{ data: new Float32Array(3), sampleRate: 3 }], 10).samples, 3, 'интервалов не больше сэмплов');
}

/* ═══ 2. Выборка под отрисовку (п. 4.3) ═══ */
console.log('2. peaksForColumns');
{
  const wave = { start: 0, end: 8, samples: 8, peaks: [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8] };
  checkEq(peaksForColumns(wave, 0, 8, 2), [0.4, 0.8], 'два столбца — максимумы своих половин');
  checkEq(peaksForColumns(wave, 0, 4, 1), [0.4], 'узкий диапазон источника');
  checkEq(peaksForColumns(wave, 2, 6, 2), [0.4, 0.6], 'смещённый диапазон');
  checkEq(peaksForColumns(wave, 5, 5, 2), [0, 0], 'пустой диапазон → нули');
  checkEq(peaksForColumns(null, 0, 1, 3), [0, 0, 0], 'нет волны → нули');
  const zoomed = peaksForColumns(wave, 0, 8, 16);
  checkEq(zoomed.length, 16, 'число столбцов = ширина отрисовки (масштаб)');
  checkEq(zoomed[15], 0.8, 'последний столбец — последний пик');
}

/* ═══ 3. Ограниченный кэш (п. 25.1) ═══ */
console.log('3. WaveStore');
{
  const store = createWaveStore({ maxEntries: 2 });
  store.set('a', { status: 'ok' });
  store.set('b', { status: 'loading' });
  store.set('c', { status: 'unavailable' });
  checkEq(store.size(), 2, 'размер ограничен');
  checkEq(store.get('a'), null, 'вытеснен старейший');
  checkEq(store.get('c').status, 'unavailable', 'статус сохраняется');
  checkEq(store.delete('b'), true, 'удаление по assetId');
  store.clear();
  checkEq(store.size(), 0, 'clear очищает');
}

/* ═══ 4. Провайдер: источники, очереди, состояния, ресурсы (п. 25.3) ═══ */
console.log('4. WaveProvider');
{
  // Браузерный источник работает → статус ok, дедуп в полёте.
  let decoderDead = false;
  let browserCalls = 0;
  const decoder = {
    decode: async () => {
      browserCalls += 1;
      await tick();
      return { ok: true, wave: { start: 0, end: 1, samples: 1, peaks: [0.5] } };
    },
    destroy: () => { decoderDead = true; },
  };
  const p = createWaveProvider({ decoder, getFile: () => ({}) });
  const seen = [];
  p.request('a1', {}, (e) => seen.push(e.status));
  p.request('a1', {}, (e) => seen.push(e.status)); // дубль в полёте
  checkEq(p.store.get('a1').status, 'loading', 'состояние «загрузка» видно сразу');
  await tick();
  await tick();
  checkEq(browserCalls, 1, 'повторный запрос не дублирует расчёт');
  checkEq(seen, ['ok', 'ok'], 'оба подписчика получили результат');
  checkEq(p.store.get('a1').status, 'ok', 'статус «готово»');

  // Повторный запрос после готовности — мгновенно, без расчёта.
  p.request('a1', {}, (e) => seen.push(`re:${e.status}`));
  checkEq(browserCalls, 1, 'готовая волна не пересчитывается');

  // Крупный файл → агент предпочтительнее (п. 25.3); мелкий — браузер.
  const adapterCalls = [];
  const p2 = createWaveProvider({
    decoder: { decode: async () => ({ ok: true, wave: { start: 0, end: 1, samples: 1, peaks: [1] } }), destroy: () => {} },
    mediaAdapter: {
      getWave: async (desc) => {
        adapterCalls.push(desc.assetId);
        return { ok: true, wave: { start: 0, end: 1, samples: 1, peaks: [0.1] } };
      },
    },
    getFile: () => ({}),
    largeFileBytes: 1000,
  });
  p2.request('small', { fingerprint: { size: 10 } }, () => {});
  p2.request('big', { fingerprint: { size: 2000 } }, () => {});
  await tick();
  await tick();
  checkEq(adapterCalls, ['big'], 'крупный файл считает агент, мелкий — браузер (п. 25.3)');

  // Отказ браузера → fallback на агента; отказ обоих → «недоступно».
  let used = null;
  const p3 = createWaveProvider({
    decoder: {
      decode: async () => {
        used = 'browser';
        return { ok: false, error: { code: 'X' } };
      },
      destroy: () => {},
    },
    mediaAdapter: {
      getWave: async () => {
        used = 'adapter';
        return { ok: true, wave: { start: 0, end: 1, samples: 1, peaks: [0.2] } };
      },
    },
    getFile: () => ({}),
  });
  let st3 = null;
  p3.request('fb', {}, (e) => { st3 = e.status; });
  await tick();
  await tick();
  checkEq(used, 'adapter', 'fallback: отказ браузера → агент (п. 25.3)');
  checkEq(st3, 'ok', 'волна получена через fallback');

  const p4 = createWaveProvider({
    decoder: { decode: async () => ({ ok: false, error: { code: 'X' } }), destroy: () => {} },
    getFile: () => ({}),
  });
  let st4 = null;
  p4.request('bad', {}, (e) => { st4 = e.status; });
  await tick();
  await tick();
  checkEq(st4, 'unavailable', 'оба источника отказали → «недоступно» (без ложной волны)');

  // Последовательность декодирования: параллелизм 1 (ограничение ресурсов).
  let active = 0;
  let maxActive = 0;
  const p5 = createWaveProvider({
    decoder: {
      decode: async () => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active -= 1;
        return { ok: true, wave: { start: 0, end: 1, samples: 1, peaks: [1] } };
      },
      destroy: () => {},
    },
    getFile: () => ({}),
  });
  p5.request('q1', {}, () => {});
  p5.request('q2', {}, () => {});
  p5.request('q3', {}, () => {});
  await new Promise((r) => setTimeout(r, 40));
  checkEq(maxActive, 1, 'декодирование последовательно (параллелизм 1)');

  // Анти-устаревание: результат после invalidate() игнорируется (п. 25.3).
  let stale = 0;
  const p6 = createWaveProvider({
    decoder: {
      decode: () => new Promise((r) => setTimeout(() => r({ ok: true, wave: { start: 0, end: 1, samples: 1, peaks: [1] } }), 5)),
      destroy: () => {},
    },
    getFile: () => ({}),
  });
  p6.request('st', {}, () => { stale += 1; });
  p6.invalidate();
  await new Promise((r) => setTimeout(r, 20));
  checkEq(stale, 0, 'результат после invalidate() игнорируется');
  checkEq(p6.store.size(), 0, 'кэш после invalidate() пуст');

  // destroy() освобождает декодер (п. 28.4) и блокирует новые запросы.
  p.destroy();
  checkEq(decoderDead, true, 'destroy закрывает декодер/контекст');
  let after = 0;
  p.request('a1', {}, () => { after += 1; });
  await tick();
  checkEq(after, 0, 'после destroy запросы не выполняются');
}

console.log(`waves: ${total - failed} ok, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL MEDIA-03 WAVE TESTS PASSED');
