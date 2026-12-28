/**
 * VideoFlow — автотесты ядра модели проекта (STAGE 02, CORE-01).
 * Запуск: node tests/core.test.mjs
 * Без зависимостей и сборки; DOM не используется.
 */

import {
  createEmptyProject,
  createAsset,
  createStream,
  createTrack,
  createClip,
  cloneProject,
  normalizeProject,
  migrateProject,
  parseProject,
  loadProject,
  serializeProject,
  nextId,
  setIdGenerator,
  PROJECT_MODEL_VERSION,
  MIN_CLIP_DURATION,
  EPS,
} from '../js/core/project.js?v=vf20261220g';
import { validateProject, SPEED_MIN, SPEED_MAX, GAIN_MAX } from '../js/core/validate.js?v=vf20261220g';
import {
  frameDuration,
  clipSourceDuration,
  clipTimelineDuration,
  clipTimelineEnd,
  projectDuration,
  localTime,
  sourceTime,
  projectTimeForSource,
  formatTimecode,
  parseTime,
} from '../js/core/time.js?v=vf20261220g';
import { readFileSync } from 'node:fs';

/* ─── Мини-каркас ─── */

let passed = 0;
let failed = 0;
const failures = [];

function check(cond, name) {
  if (cond) {
    passed += 1;
    console.log('ok  ' + name);
  } else {
    failed += 1;
    failures.push(name);
    console.log('FAIL ' + name);
  }
}

function checkEq(actual, expected, name) {
  const ok = Object.is(actual, expected) || JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) console.log(`     ожидалось: ${JSON.stringify(expected)}, получено: ${JSON.stringify(actual)}`);
  check(ok, name);
}

function hasError(res, code) {
  return Array.isArray(res.errors) && res.errors.some((e) => e.code === code);
}
function hasWarning(res, code) {
  return Array.isArray(res.warnings) && res.warnings.some((e) => e.code === code);
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

/* ─── Базовый валидный проект ─── */

function buildBaseProject() {
  const asset = createAsset({
    id: 'asset_001',
    kind: 'video',
    name: 'example.mp4',
    source: { type: 'local', path: 'C:/Media/example.mp4' },
    duration: 120.5,
    streams: [
      createStream({ id: 'stream_video_0', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } }),
      createStream({ id: 'stream_audio_1', index: 1, type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 }),
    ],
  });
  const videoClip = createClip({ id: 'clip_v1', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 5, sourceOut: 25 });
  const audioClip = createClip({ id: 'clip_a1', kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1', timelineStart: 0, sourceIn: 5, sourceOut: 25 });
  const project = createEmptyProject('Тестовый проект');
  project.id = 'project_001';
  project.assets = [asset];
  project.tracks[0].clips = [videoClip];
  project.tracks[1].clips = [audioClip];
  project.links = [{ id: 'link_001', clipIds: ['clip_v1', 'clip_a1'], ext: {} }];
  return project;
}

/* ─── 1. Константы ─── */

console.log('— константы —');
checkEq(EPS, 0.000001, 'EPS = 0.000001 с');
checkEq(MIN_CLIP_DURATION, 0.01, 'MIN_CLIP_DURATION = 0.01 с');
checkEq(PROJECT_MODEL_VERSION, 1, 'версия модели проекта = 1');

/* ─── 2. Временная математика ─── */

console.log('— временная математика —');
const clipV = { kind: 'video', timelineStart: 2, sourceIn: 10, sourceOut: 30, speed: 2 };
checkEq(clipSourceDuration(clipV), 20, 'длительность выборки источника = sourceOut - sourceIn');
checkEq(clipTimelineDuration(clipV), 10, 'длительность на таймлайне учитывает скорость (/2)');
checkEq(clipTimelineEnd(clipV), 12, 'конец клипа = timelineStart + длительность');
const clipImg = { kind: 'image', timelineStart: 0, sourceIn: 0, sourceOut: 5, speed: 1 };
checkEq(clipTimelineDuration(clipImg), 5, 'длительность изображения = sourceOut (п. 7.2)');
checkEq(localTime(clipV, 7), 5, 'localTime = projectTime - timelineStart');
checkEq(sourceTime(clipV, 7), 20, 'sourceTime = sourceIn + localTime × speed');
checkEq(projectTimeForSource(clipV, 20), 7, 'обратное преобразование проектного времени');
checkEq(frameDuration({ num: 30000, den: 1001 }), 1001 / 30000, 'frameDuration = den/num');
const projDur = buildBaseProject();
checkEq(projectDuration(projDur), 20, 'длительность проекта = max timelineEnd (регионы не учитываются)');
projDur.regions.push({ id: 'region_x', name: 'X', color: '#3B82F6', start: 100, end: 200, ext: {} });
checkEq(projectDuration(projDur), 20, 'регион за пределами материала не увеличивает длительность');
checkEq(formatTimecode(84.35), '01:24.350', 'таймкод 00:01:24.350 без часов при нуле');
check(Math.abs(parseTime('01:24.350') - 84.35) < 1e-9, 'разбор таймкода');

/* ─── 3. Создание проекта ─── */

console.log('— создание проекта —');
const empty = createEmptyProject();
checkEq(empty.version, 1, 'новый проект: version 1');
checkEq(empty.tracks.length, 2, 'новый проект: V1 + A1');
check(empty.tracks.some((t) => t.type === 'video') && empty.tracks.some((t) => t.type === 'audio'), 'дорожки видео и аудио присутствуют');
check(empty.tracks.find((t) => t.type === 'audio').gain === 1 && empty.tracks.find((t) => t.type === 'audio').muted === false, 'аудиодорожка: gain 1, muted false');
checkEq(validateProject(empty).valid, true, 'пустой проект проходит валидацию');

/* ─── 4. Фабрики сущностей ─── */

console.log('— фабрики —');
const imgClip = createClip({ kind: 'image', assetId: 'asset_img', duration: 3 });
checkEq(imgClip.streamId, null, 'image: streamId null');
checkEq(imgClip.sourceIn, 0, 'image: sourceIn 0');
checkEq(imgClip.sourceOut, 3, 'image: sourceOut = длительность показа');
checkEq(imgClip.speed, 1, 'image: speed 1');
checkEq(createClip({ kind: 'image', assetId: 'asset_img' }).sourceOut, 5, 'image: длительность по умолчанию 5 с');
const vClip = createClip({ kind: 'video', assetId: 'a', streamId: 's', sourceIn: 1, sourceOut: 4 });
checkEq(vClip.video.fit, 'contain', 'video: fit по умолчанию contain');
checkEq(vClip.video.fadeIn.duration, 0, 'video: fadeIn по умолчанию 0');
const aClip = createClip({ kind: 'audio', assetId: 'a', streamId: 's', sourceIn: 0, sourceOut: 2 });
checkEq(aClip.audio.gain, 1, 'audio: gain по умолчанию 1');
checkEq(aClip.audio.envelope, [], 'audio: огибающая по умолчанию пустая');
const assetNoFp = createAsset({ kind: 'video', name: 'x.mp4', source: { type: 'browser', path: null } });
check(!('fingerprint' in assetNoFp), 'fingerprint не заполняется вымышленными значениями');
checkEq(createStream({ type: 'video', index: 0, width: 1280, height: 720 }).id, 'stream_video_0', 'id потока по умолчанию стабилен');
let threw = false;
try { createTrack({ type: 'text' }); } catch { threw = true; }
check(threw, 'createTrack отклоняет неизвестный тип дорожки');
threw = false;
try { createClip({ kind: 'text' }); } catch { threw = true; }
check(threw, 'createClip отклоняет неизвестный вид клипа');

/* ─── 5. Сериализация и загрузка ─── */

console.log('— сериализация и загрузка —');
const fixtureText = readFileSync(new URL('./fixtures/contract-example.vproj.json', import.meta.url), 'utf8');
const fixtureLoad = loadProject(fixtureText);
checkEq(fixtureLoad.ok, true, 'эталонный проект из контракта (п. 6.2) загружается');
checkEq(fixtureLoad.warnings, [], 'эталонный проект без предупреждений');
checkEq(validateProject(fixtureLoad.project).valid, true, 'эталонный проект валиден');

const withUnknown = buildBaseProject();
withUnknown.unknownRootField = { nested: [1, 2, 3] };
withUnknown.assets[0].unknownAssetField = 'keep-me';
withUnknown.tracks[0].clips[0].ext.custom = 'ext-value';
withUnknown.assets[0].streams[0].futureStreamProp = 42;
const roundtrip = loadProject(serializeProject(withUnknown));
checkEq(roundtrip.ok, true, 'roundtrip сериализации проходит валидацию');
checkEq(roundtrip.project.unknownRootField, { nested: [1, 2, 3] }, 'неизвестное поле корня сохранено');
checkEq(roundtrip.project.assets[0].unknownAssetField, 'keep-me', 'неизвестное поле ассета сохранено');
checkEq(roundtrip.project.tracks[0].clips[0].ext.custom, 'ext-value', 'содержимое ext сохранено');
checkEq(roundtrip.project.assets[0].streams[0].futureStreamProp, 42, 'неизвестное поле потока сохранено');

checkEq(parseProject('{нет json').ok, false, 'некорректный JSON отклоняется');
check(hasError(parseProject('{нет json'), 'JSON_PARSE'), 'ошибка разбора имеет код JSON_PARSE');

const tooNew = migrateProject({ version: 2, tracks: [] });
checkEq(tooNew.ok, false, 'более новая версия — явный отказ');
check(hasError(tooNew, 'VERSION_TOO_NEW'), 'код VERSION_TOO_NEW');
const frozenV2 = deepFreeze({ version: 2, name: 'x', ext: { a: 1 } });
const tooNewFrozen = migrateProject(frozenV2);
checkEq(tooNewFrozen.ok, false, 'отказ по версии не мутирует вход (frozen проходит)');
const noVersion = migrateProject({ name: 'x' });
check(hasError(noVersion, 'VERSION_MISSING'), 'отсутствие version — явная ошибка');
const migrated = migrateProject(buildBaseProject());
checkEq(migrated.ok, true, 'миграция v1 проходит без изменений');
checkEq(migrated.migrations, [], 'для v1 список миграций пуст');

/* ─── 6. Валидация: ошибки ─── */

console.log('— валидация: ошибки —');
function invalid(mutate, name, code) {
  const p = buildBaseProject();
  mutate(p);
  const res = validateProject(p);
  check(res.valid === false && hasError(res, code), `${name} → ${code}`);
}

invalid((p) => { p.tracks[0].clips[1] = cloneProject(p.tracks[0].clips[0]); }, 'дубликат ID клипа', 'ID_DUPLICATE');
invalid((p) => { p.tracks[0].clips.push(createClip({ id: 'clip_bad', kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1', sourceIn: 40, sourceOut: 50 })); }, 'аудиоклип на видеодорожке', 'CLIP_TRACK_COMPAT');
invalid((p) => { p.tracks[0].clips[0].streamId = 'stream_missing'; }, 'ссылка на несуществующий поток', 'CLIP_STREAM_REF');
invalid((p) => { p.tracks[0].clips[0].speed = 10; }, 'скорость выше рабочего диапазона', 'CLIP_SPEED');
invalid((p) => { p.tracks[1].clips[0].audio.gain = 3; }, 'gain выше 2', 'AUDIO_GAIN');
invalid((p) => { p.tracks[1].clips[0].audio.envelope = [{ time: 3, value: 1 }, { time: 1, value: 1 }]; }, 'огибающая не отсортирована', 'ENVELOPE_ORDER');
invalid((p) => { p.tracks[1].clips[0].audio.envelope = [{ time: 1, value: 3 }]; }, 'значение огибающей вне 0..2', 'ENVELOPE_VALUE');
invalid((p) => { p.regions.push({ id: 'r1', name: 'R', color: '#fff', start: 5, end: 5, ext: {} }); }, 'регион с end <= start', 'REGION_END');
invalid((p) => {
  p.tracks[0].clips.push(createClip({ id: 'clip_v2', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 10, sourceIn: 40, sourceOut: 55 }));
}, 'перекрытие без перехода', 'CLIP_OVERLAP');
invalid((p) => {
  p.tracks[0].clips.push(
    createClip({ id: 'clip_v2', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 1, sourceIn: 40, sourceOut: 55 }),
    createClip({ id: 'clip_v3', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 2, sourceIn: 60, sourceOut: 75 })
  );
}, 'тройное перекрытие', 'TRIPLE_OVERLAP');
invalid((p) => {
  p.links.push({ id: 'link_002', clipIds: ['clip_v1', 'clip_v1'], ext: {} });
  p.links[1].clipIds = ['clip_v1', 'clip_a1'];
}, 'клип в нескольких связях', 'LINK_MULTI');
invalid((p) => { p.tracks[0].clips[0].sourceOut = 45; }, 'несогласованные границы связанной пары', 'LINK_INCONSISTENT');
invalid((p) => { p.tracks[0].clips[0].video.fadeIn = { duration: 15, color: '#000000' }; p.tracks[0].clips[0].video.fadeOut = { duration: 15, color: '#000000' }; }, 'сумма fade больше длительности', 'FADE_SUM');
invalid((p) => { p.tracks[0].clips[0].video.fadeIn = { duration: 1, color: '#FF0000' }; }, 'неподдерживаемый цвет fade', 'FADE_COLOR');
invalid((p) => {
  const img = createClip({ id: 'clip_img', kind: 'image', assetId: 'asset_img', timelineStart: 30, sourceOut: 5 });
  p.assets.push(createAsset({ id: 'asset_img', kind: 'image', name: 'x.png', source: { type: 'local', path: 'C:/x.png' } }));
  p.tracks[0].clips.push(img);
  p.tracks[0].clips[1].speed = 2;
}, 'у изображения speed != 1', 'IMAGE_SPEED');
invalid((p) => { p.tracks[0].order = p.tracks[0].order; p.tracks.push(createTrack({ id: 'track_v_dup', type: 'video', name: 'Видео 2', order: 0 })); }, 'order не уникален в пределах типа', 'TRACK_ORDER_UNIQUE');
invalid((p) => {
  p.transitions.push({ id: 'tr1', trackId: p.tracks[1].id, leftClipId: 'clip_v1', rightClipId: 'clip_a1', type: 'dissolve', duration: 1, audioCrossfade: true, ext: {} });
}, 'переход на аудиодорожке', 'TRANSITION_TRACK');

// Допустимое контролируемое перекрытие: клипы с переходом.
{
  const p = buildBaseProject();
  p.tracks[0].clips = [
    createClip({ id: 'clip_a', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 0, sourceOut: 10 }),
    createClip({ id: 'clip_b', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 9, sourceIn: 20, sourceOut: 29 }),
  ];
  p.tracks[1].clips = [];
  p.links = [];
  p.transitions.push({ id: 'tr1', trackId: p.tracks[0].id, leftClipId: 'clip_a', rightClipId: 'clip_b', type: 'dissolve', duration: 1, direction: 'left', audioCrossfade: true, ext: {} });
  const res = validateProject(p);
  checkEq(res.valid, true, 'контролируемое перекрытие перехода допустимо');
}

// Производное перекрытие аудиопары от перехода видео (п. 14.3).
{
  const p = buildBaseProject();
  p.tracks[0].clips = [
    createClip({ id: 'clip_a', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 0, sourceOut: 10 }),
    createClip({ id: 'clip_b', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 9, sourceIn: 20, sourceOut: 29 }),
  ];
  p.tracks[1].clips = [
    createClip({ id: 'clip_aa', kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1', timelineStart: 0, sourceIn: 0, sourceOut: 10 }),
    createClip({ id: 'clip_ab', kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1', timelineStart: 9, sourceIn: 20, sourceOut: 29 }),
  ];
  p.links = [
    { id: 'link_1', clipIds: ['clip_a', 'clip_aa'], ext: {} },
    { id: 'link_2', clipIds: ['clip_b', 'clip_ab'], ext: {} },
  ];
  p.transitions.push({ id: 'tr1', trackId: p.tracks[0].id, leftClipId: 'clip_a', rightClipId: 'clip_b', type: 'wipe', duration: 1, direction: 'left', audioCrossfade: true, ext: {} });
  const res = validateProject(p);
  checkEq(res.valid, true, 'производное перекрытие аудиопары от перехода допустимо');
}

/* ─── 7. Валидация: предупреждения ─── */

console.log('— валидация: предупреждения —');
{
  // Offline-клип (п. 10.2): отсутствующий ассет — предупреждение, не ошибка.
  const p = buildBaseProject();
  p.tracks[0].clips[0].assetId = 'asset_removed';
  const res = validateProject(p);
  checkEq(res.valid, true, 'клип offline остаётся валидным состоянием (п. 10.2)');
  check(hasWarning(res, 'CLIP_OFFLINE'), 'offline-клип → предупреждение CLIP_OFFLINE');
}
{
  const p = buildBaseProject();
  p.tracks[0].clips[0].effects.push({ id: 'fx1', type: 'chroma_key', version: 1, enabled: true, start: 1, end: 3, params: {}, ext: {} });
  const res = validateProject(p);
  checkEq(res.valid, true, 'неизвестный эффект не делает проект невалидным (п. 13.4)');
  check(hasWarning(res, 'EFFECT_TYPE_UNKNOWN'), 'неизвестный эффект → предупреждение');
}
{
  const p = buildBaseProject();
  p.tracks[0].clips = [
    createClip({ id: 'clip_a', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 0, sourceOut: 10 }),
    createClip({ id: 'clip_b', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 9, sourceIn: 20, sourceOut: 29 }),
  ];
  p.tracks[1].clips = [];
  p.links = [];
  p.transitions.push({ id: 'tr1', trackId: p.tracks[0].id, leftClipId: 'clip_a', rightClipId: 'clip_b', type: 'star_wipe', duration: 1, audioCrossfade: true, ext: {} });
  const res = validateProject(p);
  check(hasWarning(res, 'TRANSITION_TYPE_UNKNOWN'), 'неизвестный переход → предупреждение');
}

// Интервал эффекта за пределами клипа — ошибка.
invalid((p) => {
  p.tracks[0].clips[0].effects.push({ id: 'fx1', type: 'blur', version: 1, enabled: true, start: 1, end: 25, params: {}, ext: {} });
}, 'интервал эффекта за пределами клипа', 'EFFECT_INTERVAL_RANGE');

/* ─── 8. Немутабельность входа ─── */

console.log('— немутабельность —');
{
  const frozen = deepFreeze(buildBaseProject());
  let okFreeze = true;
  try {
    validateProject(frozen);
    normalizeProject(frozen);
    serializeProject(frozen);
    migrateProject(frozen);
  } catch {
    okFreeze = false;
  }
  check(okFreeze, 'validate/normalize/serialize/migrate не мутируют вход (deep freeze)');
  const normalized = normalizeProject(frozen);
  check(normalized !== frozen && normalized.tracks !== frozen.tracks, 'normalizeProject возвращает новый объект');
}

/* ─── 9. Управляемая фабрика ID ─── */

console.log('— фабрика ID —');
{
  let n = 0;
  setIdGenerator((prefix) => `${prefix}_det_${++n}`);
  const c1 = createClip({ kind: 'video', assetId: 'a', streamId: 's', sourceIn: 0, sourceOut: 1 });
  const c2 = createClip({ kind: 'video', assetId: 'a', streamId: 's', sourceIn: 2, sourceOut: 3 });
  checkEq(c1.id, 'clip_det_1', 'детерминированный ID клипа (генератор подменён)');
  checkEq(c2.id, 'clip_det_2', 'детерминированный ID второго клипа');
  setIdGenerator(null);
  check(nextId('probe').startsWith('probe_'), 'штатный генератор восстановлен');
}

/* ─── Итог ─── */

console.log(`\nИтого: ${passed} ok, ${failed} failed`);
if (failed > 0) {
  console.log('Провалы:');
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
console.log('ALL CORE-01 TESTS PASSED');
