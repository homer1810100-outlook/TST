/**
 * tests/media.test.mjs — MEDIA-01: импорт источников, проба, Media Store.
 *
 * Покрытие:
 *  1. detectKind: MIME, расширения, неизвестный тип.
 *  2. buildAssetDesc: формы описаний (п. 6.4/6.5) — browser/path:null,
 *     fingerprint без вымысла, логические потоки с отметкой неопределённости.
 *  3. Детерминизм: одинаковые факты → одинаковое описание.
 *  4. Media Store: blob-URL, удаление и очистка, освобождение ресурсов (п. 28.4).
 *  5. Совместимость с ядром: описание проходит валидацию, insertClip создаёт
 *     связанную пару, removeAsset помечает клипы offline (CLIP_OFFLINE).
 *
 * Запуск: node tests/media.test.mjs
 */

import {
  detectKind, buildAssetDesc, normalizeSourceFile, checkRelink,
} from '../js/media/probe.js?v=vf20261220g';
import { createMediaStore } from '../js/media/mediaStore.js?v=vf20261220g';
import { importAssets, removeAsset, insertClip, relinkAsset } from '../js/core/operations.js?v=vf20261220g';
import { createEmptyProject } from '../js/core/project.js?v=vf20261220g';
import { validateProject } from '../js/core/validate.js?v=vf20261220g';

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

const fileLike = (props) => ({ name: 'x.mp4', size: 100, lastModified: 1700000000000, type: '', ...props });

/* ═══ 1. Определение типа (п. 4.1) ═══ */
console.log('1. detectKind');
checkEq(detectKind(fileLike({ type: 'video/mp4' })), 'video', 'MIME video/* → video');
checkEq(detectKind(fileLike({ type: 'audio/wav' })), 'audio', 'MIME audio/* → audio');
checkEq(detectKind(fileLike({ type: 'image/png' })), 'image', 'MIME image/* → image');
checkEq(detectKind(fileLike({ name: 'clip.MOV', type: '' })), 'video', 'расширение .MOV → video');
checkEq(detectKind(fileLike({ name: 'track.flac', type: '' })), 'audio', 'расширение .flac → audio');
checkEq(detectKind(fileLike({ name: 'art.JPEG', type: '' })), 'image', 'расширение .JPEG → image');
checkEq(detectKind(fileLike({ name: 'notes.txt', type: 'text/plain' })), null, 'неизвестный тип → null');
checkEq(detectKind(fileLike({ name: 'безрасширения', type: '' })), null, 'без MIME и расширения → null');

/* ═══ 2. Формы описаний (п. 6.4/6.5) ═══ */
console.log('2. buildAssetDesc');
{
  const f = fileLike({ name: 'example.mp4', size: 12345, lastModified: 1700000000000, type: 'video/mp4' });
  const v = buildAssetDesc({ file: f, kind: 'video', duration: 12.5, width: 1920, height: 1080 });
  checkEq(v.source, { type: 'browser', path: null, ext: {} }, 'source: browser, path null');
  checkEq(v.fingerprint, { size: 12345, mtime: 1700000000000 }, 'fingerprint из фактов файла');
  checkEq(v.name, 'example.mp4', 'имя файла');
  checkEq(v.duration, 12.5, 'длительность — факт пробы');
  checkEq(v.streams.map((s) => s.type), ['video', 'audio'], 'логические потоки: видео + предполагаемый звук (п. 6.5)');
  checkEq(v.streams[0].width, 1920, 'разрешение — факт пробы');
  check(Array.isArray(v.metadata.uncertainty) && v.metadata.uncertainty.includes('audioStream'),
    'неопределённость аудиопотока отмечена в metadata (п. 6.5)');
  check(v.metadata.uncertainty.includes('video.frameRate'), 'неопределённость частоты кадров отмечена');

  // Проба без разрешения: видеопоток не создаётся вымышленно (п. 6.4).
  const v2 = buildAssetDesc({ file: f, kind: 'video', duration: 12.5 });
  checkEq(v2.streams.map((s) => s.type), ['audio'], 'без разрешения видеопоток не выдумывается');
  check(v2.duration === 12.5, 'длительность сохранена');

  const a = buildAssetDesc({ file: fileLike({ name: 'sound.wav', type: 'audio/wav' }), kind: 'audio', duration: 3 });
  checkEq(a.streams.map((s) => s.type), ['audio'], 'аудио: один логический поток');
  checkEq(a.streams[0].id, 'stream_audio_0', 'ID аудиопотока');

  const img = buildAssetDesc({ file: fileLike({ name: 'pic.png', type: 'image/png' }), kind: 'image', width: 100, height: 50 });
  checkEq(img.streams, [], 'изображение без потоков');
  check(!('duration' in img), 'длительность изображения не выдумывается');

  // Неизвестные факты не заполняются вымышленными значениями.
  const bare = buildAssetDesc({
    file: fileLike({ name: 'a.mp3', type: 'audio/mpeg', size: null, lastModified: null }),
    kind: 'audio',
  });
  check(!('duration' in bare) && !('fingerprint' in bare), 'неизвестные поля отсутствуют');
}

/* ═══ 3. Детерминизм ═══ */
console.log('3. Детерминизм');
{
  const facts = { file: fileLike({}), kind: 'video', duration: 2, width: 640, height: 360 };
  checkEq(buildAssetDesc(facts), buildAssetDesc(facts), 'одинаковые факты → одинаковое описание');
  const n1 = normalizeSourceFile(fileLike({ name: 'f.bin', size: null }));
  checkEq(n1.size, null, 'normalizeSourceFile: отсутствующий размер — null, не вымысел');
}

/* ═══ 4. Runtime Media Store (п. 5, 28.4) ═══ */
console.log('4. Media Store');
{
  const store = createMediaStore();
  const url = store.put('asset_1', fileLike({ name: 'a.mp4' }));
  check(typeof url === 'string' && url.length > 0, 'put создаёт blob-URL');
  checkEq(store.url('asset_1'), url, 'url доступен по assetId');
  checkEq(store.file('asset_1').name, 'a.mp4', 'File доступен по assetId');
  checkEq(store.size(), 1, 'размер хранилища');
  store.put('asset_1', fileLike({ name: 'b.mp4' }));
  checkEq(store.file('asset_1').name, 'b.mp4', 'повторная регистрация заменяет запись');
  checkEq(store.size(), 1, 'замена не добавляет дубль');
  checkEq(store.revoke('asset_1'), true, 'revoke подтверждает удаление');
  checkEq(store.get('asset_1'), null, 'после revoke запись удалена');
  checkEq(store.revoke('asset_1'), false, 'повторный revoke — false');
  store.put('a', fileLike({}));
  store.put('b', fileLike({}));
  store.revokeAll();
  checkEq(store.size(), 0, 'revokeAll освобождает всё (п. 28.4)');
  let threw = false;
  try { store.put(null, fileLike({})); } catch { threw = true; }
  check(threw, 'put без assetId отклоняется');
}

/* ═══ 5. Совместимость с ядром ═══ */
console.log('5. Совместимость с ядром');
{
  const f = fileLike({ name: 'movie.mp4', size: 500, lastModified: 1700000000123, type: 'video/mp4' });
  const desc = buildAssetDesc({ file: f, kind: 'video', duration: 10, width: 1280, height: 720 });
  let project = createEmptyProject('media-test');
  // В пустом проекте уже есть видеодорожка и аудиодорожка (п. 8.1).
  const vTrackId = project.tracks.find((t) => t.type === 'video').id;
  const aTrackId = project.tracks.find((t) => t.type === 'audio').id;
  const imported = importAssets(project, { assets: [desc] });
  check(imported.ok === true, 'importAssets принимает browser-описание');
  const v1 = validateProject(imported.project);
  checkEq(v1.errors, [], 'проект с browser-ассетом валиден');
  const assetId = imported.assetIds[0];
  const asset = imported.project.assets.find((a) => a.id === assetId);
  const vStream = asset.streams.find((s) => s.type === 'video');
  const aStream = asset.streams.find((s) => s.type === 'audio');

  // Связанная пара через insertClip (п. 9.1, 10.6) — как api.addAssetToTimeline.
  const placed = insertClip(imported.project, {
    trackId: vTrackId,
    at: 0,
    clip: { kind: 'video', assetId, streamId: vStream.id, sourceIn: 0, sourceOut: 10, speed: 1 },
    link: { trackId: aTrackId, clip: { kind: 'audio', assetId, streamId: aStream.id, sourceIn: 0, sourceOut: 10, speed: 1 } },
  });
  check(placed.ok === true, 'insertClip с link принят');
  checkEq((placed.project.links || []).length, 1, 'создана одна связь (видео + звук)');

  // removeAsset сохраняет клипы offline (п. 10.2).
  const removed = removeAsset(placed.project, { assetId });
  check(removed.ok === true, 'removeAsset принят');
  const v2 = validateProject(removed.project);
  check(v2.warnings.some((w) => w.code === 'CLIP_OFFLINE'), 'клипы offline → CLIP_OFFLINE');
  checkEq(removed.project.tracks.reduce((n, t) => n + t.clips.length, 0), 2, 'клипы сохранены');

  // Вход не мутируется (п. 10.1).
  const snapshot = JSON.stringify(imported.project);
  importAssets(imported.project, { assets: [desc] });
  check(JSON.stringify(imported.project) === snapshot, 'importAssets не мутирует вход');

  // ID потоков уникальны между ассетами: фабрика streamId на границе (п. 10.1).
  let n = 0;
  const factory = () => `stream_test_${++n}`;
  const d1 = buildAssetDesc({ file: f, kind: 'video', duration: 10, width: 640, height: 360, streamId: factory });
  const d2 = buildAssetDesc({ file: f, kind: 'video', duration: 4, width: 640, height: 360, streamId: factory });
  const two = importAssets(imported.project, { assets: [d1, d2] });
  check(two.ok === true, 'два видеоассета с фабрикой ID потоков импортируются');
  const allStreamIds = two.project.assets.flatMap((a) => a.streams.map((s) => s.id));
  checkEq(new Set(allStreamIds).size, allStreamIds.length, 'ID потоков уникальны в масштабе проекта');
}

/* ═══ 6. Проверки relink (п. 4.4, 26.4) ═══ */
console.log('6. checkRelink / relinkAsset');
{
  const oldFile = fileLike({ name: 'old.mp4', size: 500, lastModified: 1700000000000, type: 'video/mp4' });
  const sameFile = fileLike({ name: 'old.mp4', size: 500, lastModified: 1700000000000, type: 'video/mp4' });
  const newFile = fileLike({ name: 'new.mp4', size: 900, lastModified: 1700000000999, type: 'video/mp4' });

  // Допустимость типа (п. 4.4 «Проверка допустимости нового источника»).
  let r = checkRelink({ file: oldFile, kind: null, assetKind: 'video', knownFingerprint: { size: 500, mtime: 1700000000000 } });
  checkEq(r.error && r.error.code, 'SOURCE_TYPE', 'неизвестный тип файла отклонён');
  r = checkRelink({ file: newFile, kind: 'audio', assetKind: 'video', knownFingerprint: { size: 500, mtime: 1700000000000 } });
  checkEq(r.error && r.error.code, 'RELINK_KIND', 'несовпадение вида источника отклонено');

  // Fingerprint: несовпадение — явное подтверждение (п. 26.4).
  r = checkRelink({ file: newFile, kind: 'video', assetKind: 'video', knownFingerprint: { size: 500, mtime: 1700000000000 }, duration: 20, maxOut: 10 });
  checkEq(r.error && r.error.code, 'RELINK_FINGERPRINT', 'несовпадение fingerprint → отказ');
  check(r.error && r.error.requiresConfirm === true, 'отказ требует явного подтверждения');
  r = checkRelink({ file: newFile, kind: 'video', assetKind: 'video', knownFingerprint: { size: 500, mtime: 1700000000000 }, duration: 20, maxOut: 10, confirm: true });
  check(r.ok === true, 'с подтверждением замена допущена');
  checkEq(r.fingerprint, { size: 900, mtime: 1700000000999 }, 'fingerprint нового файла');
  r = checkRelink({ file: sameFile, kind: 'video', assetKind: 'video', knownFingerprint: { size: 500, mtime: 1700000000000 }, duration: 20, maxOut: 10 });
  check(r.ok === true, 'совпадающий fingerprint — подтверждение не требуется');

  // Длительность нового источника покрывает клипы (п. 26.4 «не заменяется молча»).
  r = checkRelink({ file: sameFile, kind: 'video', assetKind: 'video', duration: 5, maxOut: 10 });
  checkEq(r.error && r.error.code, 'RELINK_TOO_SHORT', 'короткий источник отклонён');
  r = checkRelink({ file: sameFile, kind: 'image', assetKind: 'image', duration: 0, maxOut: 8 });
  check(r.ok === true, 'для изображения требование длительности не применяется');

  // relinkAsset ядра: частичное уточнение сохраняет ссылки клипов (п. 10.2).
  const f = fileLike({ name: 'm.mp4', size: 100, lastModified: 1, type: 'video/mp4' });
  const desc = buildAssetDesc({ file: f, kind: 'video', duration: 10, width: 640, height: 360 });
  let project = createEmptyProject('relink-test');
  const vTrackId = project.tracks.find((t) => t.type === 'video').id;
  const aTrackId = project.tracks.find((t) => t.type === 'audio').id;
  const imported = importAssets(project, { assets: [desc] });
  const assetId = imported.assetIds[0];
  const asset0 = imported.project.assets.find((a) => a.id === assetId);
  const vStream = asset0.streams.find((s) => s.type === 'video');
  const aStream = asset0.streams.find((s) => s.type === 'audio');
  const placed = insertClip(imported.project, {
    trackId: vTrackId,
    at: 0,
    clip: { kind: 'video', assetId, streamId: vStream.id, sourceIn: 0, sourceOut: 10, speed: 1 },
    link: { trackId: aTrackId, clip: { kind: 'audio', assetId, streamId: aStream.id, sourceIn: 0, sourceOut: 10, speed: 1 } },
  });
  const relinked = relinkAsset(placed.project, {
    assetId,
    name: 'renamed.mp4',
    fingerprint: { size: 100, mtime: 2 },
    duration: 12,
  });
  check(relinked.ok === true, 'relinkAsset ядра принят');
  checkEq(relinked.project.assets.find((a) => a.id === assetId).streams.map((s) => s.id),
    [vStream.id, aStream.id], 'streamId источника сохранены (ссылки клипов валидны)');
  checkEq(relinked.project.assets.find((a) => a.id === assetId).name, 'renamed.mp4', 'имя обновлено');
  checkEq(validateProject(relinked.project).errors, [], 'проект после relink валиден');

  // Восстановление после removeAsset под прежним ID (п. 10.2, 26.4).
  const removed = removeAsset(placed.project, { assetId });
  const restored = relinkAsset(removed.project, {
    assetId,
    kind: 'video',
    name: 'm.mp4',
    streams: asset0.streams,
    duration: 10,
    fingerprint: { size: 100, mtime: 1 },
  });
  check(restored.ok === true, 'relinkAsset восстанавливает offline-ассет');
  checkEq(validateProject(restored.project).warnings.length, 0, 'после восстановления CLIP_OFFLINE снят');
  checkEq(restored.project.tracks.reduce((n, t) => n + t.clips.length, 0), 2, 'клипы не изменены');
}

console.log(`media: ${total - failed} ok, ${failed} failed`);
if (failed > 0) process.exit(1);
console.log('ALL MEDIA-01 TESTS PASSED');
