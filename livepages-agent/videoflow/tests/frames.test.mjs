/**
 * tests/frames.test.mjs — MEDIA-02: кадры источников (кэш, очередь, провайдер).
 *
 * Покрытие:
 *  1. frameKey: квантование времени, fingerprint в ключе (п. 25.2).
 *  2. clipFrameSlots: раскладка киноленты (чистая функция).
 *  3. FrameCache: LRU-вытеснение, удаление по ассету, граница размера (п. 25.1).
 *  4. FrameQueue: параллелизм, приоритеты, дубликаты, отмена (п. 25.2).
 *  5. FrameProvider: кэш-попадания без повторного извлечения, игнорирование
 *     устаревших результатов, освобождение ресурсов (п. 25.1–25.2).
 *
 * Запуск: node tests/frames.test.mjs
 */

import {
  frameKey, createFrameCache, createFrameQueue, clipFrameSlots, frameSizeFor,
  createFrameProvider,
} from '../js/media/frames.js?v=vf20261220g';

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

/* ═══ 1. Ключ кэша (п. 25.2) ═══ */
console.log('1. frameKey');
{
  const base = { assetId: 'a1', fingerprint: { size: 10, mtime: 20 }, time: 1.23, width: 64, height: 36, streamId: 's1' };
  const k1 = frameKey(base);
  checkEq(k1, frameKey({ ...base }), 'одинаковые параметры → одинаковый ключ');
  check(k1 === frameKey({ ...base, time: 1.24 }), 'время квантуется (0.05с) — близкие позиции делят кадр');
  check(k1 !== frameKey({ ...base, time: 1.4 }), 'разные позиции → разные ключи');
  check(k1 !== frameKey({ ...base, fingerprint: { size: 11, mtime: 20 } }), 'fingerprint в ключе');
  check(k1 !== frameKey({ ...base, width: 128 }), 'размер в ключе');
  check(k1 !== frameKey({ ...base, streamId: 's2' }), 'поток в ключе');
  check(frameKey({ assetId: 'a' }).includes('nofp'), 'без fingerprint — отметка nofp');
}

/* ═══ 2. Раскладка киноленты ═══ */
console.log('2. clipFrameSlots');
{
  const clip = { kind: 'video', sourceIn: 2, sourceOut: 10, speed: 1 };
  const slots = clipFrameSlots(clip, 192, 48);
  checkEq(slots.length, 4, '4 слота по 48px на 192px');
  checkEq(Math.round(slots[0].time * 100) / 100, 3, 'первый слот — середина первого отрезка (2..4)');
  checkEq(Math.round(slots[3].time * 100) / 100, 9, 'последний слот — середина последнего отрезка (8..10)');
  check(slots.every((s) => s.time >= 2 && s.time <= 10), 'времена внутри диапазона источника');
  const img = clipFrameSlots({ kind: 'image', sourceOut: 5 }, 100, 50);
  checkEq(img.map((s) => s.time), [0, 0], 'кадры изображения — время 0');
  const single = clipFrameSlots(clip, 10, 48);
  checkEq(single.length, 1, 'минимум один слот');
}

/* ═══ 3. Ограниченный кэш (п. 25.1) ═══ */
console.log('3. FrameCache');
{
  const cache = createFrameCache({ maxEntries: 3 });
  cache.set('a|1', 1);
  cache.set('a|2', 2);
  cache.set('a|3', 3);
  checkEq(cache.size(), 3, 'размер соблюдается');
  cache.get('a|1'); // touch: a|1 становится свежим
  cache.set('a|4', 4); // вытесняется a|2
  checkEq(cache.has('a|2'), false, 'вытеснен самый старый (LRU)');
  checkEq(cache.get('a|1'), 1, 'недавно использованный сохранён');
  cache.set('b|x', 9);
  cache.set('b|y', 10);
  cache.deleteAsset('b');
  checkEq(cache.has('b|x') || cache.has('b|y'), false, 'deleteAsset удаляет все кадры ассета');
  cache.clear();
  checkEq(cache.size(), 0, 'clear очищает');
}

/* ═══ 4. Очередь: параллелизм, приоритеты, дубликаты, отмена (п. 25.2) ═══ */
console.log('4. FrameQueue');
{
  // Ограниченный параллелизм.
  const q2 = createFrameQueue({ concurrency: 2 });
  let active = 0;
  let maxActive = 0;
  const release = [];
  const slow = (key) => ({
    key,
    priority: 2,
    run: () => new Promise((resolve) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      release.push(() => { active -= 1; resolve(key); });
    }),
    done: () => {},
  });
  q2.add(slow('a'));
  q2.add(slow('b'));
  q2.add(slow('c'));
  await tick();
  checkEq(maxActive, 2, 'параллелизм ограничен (2)');
  checkEq(q2.stats().inFlight, 2, 'два в работе, третий ждёт');
  checkEq(q2.stats().pending, 1, 'третий в очереди');
  q2.cancelAll();

  // Приоритеты, дубликаты, отмена.
  const queue = createFrameQueue({ concurrency: 1 });
  const order = [];
  const resolvers = new Map();
  const mk = (key, priority) => ({
    key,
    priority,
    run: () => new Promise((resolve) => { resolvers.set(key, resolve); }),
    done: (r) => order.push(r),
  });
  queue.add(mk('first', 2));
  queue.add(mk('p3', 3));
  queue.add(mk('p1', 1));
  queue.add(mk('p2', 2));
  queue.add(mk('p3', 3)); // дубликат
  await tick();
  checkEq(queue.stats().inFlight, 1, 'конкурентность 1');
  checkEq(queue.stats().pending, 3, 'дубликат не поставлен в очередь');
  resolvers.get('first')('first');
  await tick();
  await tick();
  resolvers.get('p1')('p1');
  await tick();
  await tick();
  resolvers.get('p2')('p2');
  await tick();
  await tick();
  resolvers.get('p3')('p3');
  await tick();
  await tick();
  checkEq(order, ['first', 'p1', 'p2', 'p3'], 'порядок: приоритет важнее FIFO');

  queue.add(mk('busy', 1));
  const hCancel = queue.add(mk('doomed', 1));
  hCancel.cancel();
  checkEq(queue.stats().pending, 0, 'отменённый pending удалён из очереди');
  queue.cancelAll();
  if (resolvers.has('busy')) resolvers.get('busy')('busy');
  await tick();
}

/* ═══ 5. Провайдер: кэш, устаревание, освобождение (п. 25.1–25.2) ═══ */
console.log('5. FrameProvider');
{
  const calls = [];
  const extractor = {
    extract: (desc) => {
      calls.push(desc.time);
      return Promise.resolve({ ok: true, frame: `frame@${desc.time}` });
    },
    destroy: () => calls.push('destroy'),
  };
  const provider = createFrameProvider({ extractor });

  // Новый кадр → cb асинхронно; повторный запрос → cached без извлечения.
  const got = [];
  provider.request({ assetId: 'a', time: 1, width: 8, height: 8 }, (f, d, cached) => got.push([f, cached]));
  await tick();
  checkEq(calls.length, 1, 'кадр извлечён один раз');
  provider.request({ assetId: 'a', time: 1, width: 8, height: 8 }, (f, d, cached) => got.push([f, cached]));
  await tick();
  checkEq(calls.length, 1, 'кэш-попадание не извлекает повторно');
  checkEq(got[1], ['frame@1', true], 'кэш-попадание помечено cached');

  // Устаревание: invalidate() → результат игнорируется (п. 25.2).
  let staleCb = 0;
  const slowExtractor = {
    extract: () => new Promise((resolve) => setTimeout(() => resolve({ ok: true, frame: 'late' }), 5)),
    destroy: () => {},
  };
  const p2 = createFrameProvider({ extractor: slowExtractor });
  p2.request({ assetId: 'a', time: 2, width: 8, height: 8 }, () => { staleCb += 1; });
  p2.invalidate();
  await new Promise((r) => setTimeout(r, 20));
  checkEq(staleCb, 0, 'результат после invalidate() игнорируется');

  // Ошибка извлечения → cb(null, …, error).
  let errSeen = null;
  const p3 = createFrameProvider({
    extractor: { extract: () => Promise.resolve({ ok: false, error: { code: 'X' } }), destroy: () => {} },
  });
  p3.request({ assetId: 'a', time: 3, width: 8, height: 8 }, (f, d, c, err) => { errSeen = err && err.code; });
  await tick();
  checkEq(errSeen, 'X', 'ошибка извлечения передаётся в cb');

  // Дубликат запроса: оба подписчика получают результат, извлечение одно.
  let dupExtracts = 0;
  const dupCbs = [];
  const p4 = createFrameProvider({
    extractor: {
      extract: () => {
        dupExtracts += 1;
        return new Promise((r) => setTimeout(() => r({ ok: true, frame: 'F' }), 5));
      },
      destroy: () => {},
    },
  });
  p4.request({ assetId: 'a', time: 4, width: 8, height: 8 }, (f) => dupCbs.push(f));
  p4.request({ assetId: 'a', time: 4, width: 8, height: 8 }, (f) => dupCbs.push(f));
  await new Promise((r) => setTimeout(r, 20));
  checkEq(dupExtracts, 1, 'дубликат: извлечение одно на ключ');
  checkEq(dupCbs, ['F', 'F'], 'дубликат: оба подписчика получили кадр');

  // destroy() → extractor.destroy() и никаких cb после.
  provider.destroy();
  check(calls.includes('destroy'), 'destroy освобождает извлекатель (п. 28.4)');
  let afterDestroy = 0;
  provider.request({ assetId: 'a', time: 9, width: 8, height: 8 }, () => { afterDestroy += 1; });
  await tick();
  checkEq(afterDestroy, 0, 'после destroy запросы не выполняются');
}

/* ═══ 8. Подстановка источника кадра (url/file из Media Store) ═══ */
console.log('8. Подстановка источника');
{
  const seenDescs = [];
  const extractor = {
    extract: async (desc) => {
      seenDescs.push(desc);
      return { ok: true, frame: { width: 8, height: 8 } };
    },
    destroy: () => {},
  };
  const provider = createFrameProvider({
    extractor,
    getUrl: (id) => `blob:vf/${id}`,
    getFile: (id) => ({ name: `${id}.mp4` }),
  });
  provider.request({ assetId: 'x1', time: 1, width: 8, height: 8 }, () => {});
  await tick();
  checkEq(seenDescs[0].url, 'blob:vf/x1', 'url источника подставлен в запрос экстрактора');
  checkEq(seenDescs[0].file && seenDescs[0].file.name, 'x1.mp4', 'file источника подставлен');
  // Явные url/file из запроса не затираются (агентский путь).
  provider.request({ assetId: 'x2', url: 'blob:agent/x2', time: 1, width: 8, height: 8 }, () => {});
  await tick();
  checkEq(seenDescs[1].url, 'blob:agent/x2', 'переданный url не затирается подстановкой');
  provider.destroy();
}

/* ═══ 9. Размер кадра под слот и ячейка 16:9 (читаемость при зуме) ═══ */
console.log('9. frameSizeFor / clipFrameSlots(cell)');
{
  checkEq(frameSizeFor(40), { width: 96, height: 54 }, 'узкий слот → ступень 96×54');
  checkEq(frameSizeFor(96), { width: 96, height: 54 }, 'порог 96 px включительно → 96×54');
  checkEq(frameSizeFor(97), { width: 192, height: 108 }, 'шире 96 → ступень 192×108');
  checkEq(frameSizeFor(192, 1), { width: 192, height: 108 }, 'порог 192 px включительно → 192×108');
  checkEq(frameSizeFor(193), { width: 320, height: 180 }, 'шире 192 → ступень 320×180');
  checkEq(frameSizeFor(100, 2), { width: 320, height: 180 }, 'dpr 2: 100 css-px = 200 устройственных → 320×180');
  checkEq(frameSizeFor(480), { width: 320, height: 180 }, 'ограничение сверху: 320×180 максимум');
  // Ячейка под 16:9: слот не уже пропорции кадра → кадр не режется «слайсами».
  const clip9 = { kind: 'video', sourceIn: 0, sourceOut: 10 };
  const slots9 = clipFrameSlots(clip9, 480, 107);
  checkEq(slots9.length, 5, 'cell 107 при ширине 480 → 5 ячеек');
  check(Math.abs(slots9[0].w - 96) < 1e-9, `ширина ячейки ≈ 96 px (${slots9[0].w})`);
  check(slots9[0].w / 60 > 1.4, 'ячейка шире 1.4 от высоты 60 — кадр 16:9 почти без кадрирования');
}

console.log(`frames: ${total - failed} ok, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL MEDIA-02 FRAME TESTS PASSED');
