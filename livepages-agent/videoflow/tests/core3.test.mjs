/**
 * VideoFlow — автотесты CORE-03 (STAGE 02): скорость, параметры, огибающая,
 * эффекты, регионы, переходы, дорожки, составные операции, история Undo/Redo
 * (п. 16), оценка активного состояния (п. 12.3).
 * Запуск: node tests/core3.test.mjs
 */

import {
  createEmptyProject,
  createAsset,
  createStream,
  createTrack,
  createClip,
  setIdGenerator,
} from '../js/core/project.js?v=vf20261220g';
import { validateProject } from '../js/core/validate.js?v=vf20261220g';
import { clipTimelineDuration, clipTimelineEnd } from '../js/core/time.js?v=vf20261220g';
import {
  setClipEnabled,
  setClipSpeed,
  setClipVideo,
  setClipAudio,
  setEnvelope,
  addEffect,
  updateEffect,
  removeEffect,
  addRegion,
  updateRegion,
  removeRegion,
  setTransition,
  removeTransition,
  addTrack,
  removeTrack,
  updateTrack,
  reorderTrack,
  setProjectSettings,
  setExportSettings,
  runComposite,
  deleteClips,
  closeGap,
} from '../js/core/operations.js?v=vf20261220g';
import { createHistory, applyOperation, HISTORY_MIN_LIMIT } from '../js/core/history.js?v=vf20261220g';
import { evaluateProject, effectiveGain } from '../js/core/evaluate.js?v=vf20261220g';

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

/* ─── Тестовый проект: A:5 B:3 C:4 (пары) + музыка:12 ─── */

function buildProject() {
  const p = createEmptyProject('CORE-03');
  p.id = 'project_core3';
  p.assets = [
    createAsset({
      id: 'asset_001', kind: 'video', name: 'example.mp4',
      source: { type: 'local', path: 'C:/Media/example.mp4' }, duration: 120.5,
      streams: [
        createStream({ id: 'stream_video_0', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } }),
        createStream({ id: 'stream_audio_1', index: 1, type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 }),
      ],
    }),
    createAsset({
      id: 'asset_music', kind: 'audio', name: 'music.wav',
      source: { type: 'local', path: 'C:/Media/music.wav' }, duration: 60,
      streams: [createStream({ id: 'stream_music_0', index: 0, type: 'audio', codec: 'pcm', sampleRate: 48000, channels: 2 })],
    }),
  ];
  const vTrack = p.tracks[0];
  const aTrack = p.tracks[1];
  vTrack.id = 'track_v1';
  aTrack.id = 'track_a1';
  const mTrack = createTrack({ id: 'track_a2', type: 'audio', name: 'Аудио 2', order: 1 });
  p.tracks.push(mTrack);

  const mkV = (id, start, dur, srcIn) => createClip({
    id, kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0',
    timelineStart: start, sourceIn: srcIn, sourceOut: srcIn + dur,
  });
  const mkA = (id, start, dur, srcIn) => createClip({
    id, kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1',
    timelineStart: start, sourceIn: srcIn, sourceOut: srcIn + dur,
  });
  vTrack.clips = [mkV('clip_av', 0, 5, 0), mkV('clip_bv', 5, 3, 5), mkV('clip_cv', 8, 4, 8)];
  aTrack.clips = [mkA('clip_aa', 0, 5, 0), mkA('clip_ba', 5, 3, 5), mkA('clip_ca', 8, 4, 8)];
  mTrack.clips = [createClip({ id: 'clip_m', kind: 'audio', assetId: 'asset_music', streamId: 'stream_music_0', timelineStart: 0, sourceIn: 10, sourceOut: 22 })];
  p.links = [
    { id: 'link_a', clipIds: ['clip_av', 'clip_aa'], ext: {} },
    { id: 'link_b', clipIds: ['clip_bv', 'clip_ba'], ext: {} },
    { id: 'link_c', clipIds: ['clip_cv', 'clip_ca'], ext: {} },
  ];
  return p;
}

const get = (p, id) => {
  for (const t of p.tracks) {
    const c = (t.clips || []).find((x) => x.id === id);
    if (c) return c;
  }
  return null;
};

/* ─── 1. setClipSpeed (п. 10.7) ─── */

console.log('— setClipSpeed —');
{
  const p = buildProject();
  const res = setClipSpeed(p, { clipId: 'clip_bv', speed: 2, ripple: 'target' });
  checkEq(res.ok, true, 'скорость ×2 с ripple');
  const b = get(res.project, 'clip_bv');
  checkEq(clipTimelineDuration(b), 1.5, 'длительность уменьшилась: sourceSelection сохранена (п. 10.7)');
  checkEq(b.sourceIn, 5, 'выборка источника сохранена');
  checkEq(get(res.project, 'clip_ba').speed, 2, 'связанная пара меняет скорость одинаково (п. 9.1)');
  checkEq(get(res.project, 'clip_cv').timelineStart, 6.5, 'последующие сдвинуты на разницу длительностей');
  checkEq(get(res.project, 'clip_ca').timelineStart, 6.5, 'связанные аудиокомпоненты сдвинуты согласованно');
}
{
  const p = buildProject();
  const res = setClipSpeed(p, { clipId: 'clip_bv', speed: 2 });
  checkEq(res.ok, true, 'сокращение без ripple');
  checkEq(get(res.project, 'clip_cv').timelineStart, 8, 'сокращение оставляет промежуток (п. 10.7)');
}
{
  const p = buildProject();
  const res = setClipSpeed(p, { clipId: 'clip_bv', speed: 0.5 });
  check(hasError(res, 'SPEED_NO_SPACE'), 'увеличение без ripple при отсутствии места отклонено (п. 10.7)');
  const okRes = setClipSpeed(buildProject(), { clipId: 'clip_cv', speed: 0.5 });
  checkEq(okRes.ok, true, 'увеличение без ripple при свободном месте разрешено');
}
{
  const p = buildProject();
  const res = setEnvelope(p, { clipId: 'clip_aa', envelope: [{ time: 0, value: 1 }, { time: 3, value: 0 }] });
  checkEq(res.ok, true, 'подготовка: огибающая');
  const sped = setClipSpeed(res.project, { clipId: 'clip_aa', speed: 2 });
  checkEq(sped.ok, true, 'скорость с огибающей');
  checkEq(sped.project.tracks[1].clips[0].audio.envelope.map((pt) => pt.time), [0, 1.5], 'времена огибающей масштабируются пропорционально (п. 12.2)');
}
{
  check(hasError(setClipSpeed(buildProject(), { clipId: 'clip_bv', speed: 10 }), 'CLIP_SPEED'), 'скорость вне диапазона отклонена');
  const p = buildProject();
  p.tracks[0].clips.push(createClip({ id: 'clip_img', kind: 'image', assetId: 'asset_music', timelineStart: 30, sourceOut: 5 }));
  // image-клип требует image-ассет; создаём корректно
  p.assets.push(createAsset({ id: 'asset_img', kind: 'image', name: 'x.png', source: { type: 'local', path: 'C:/x.png' } }));
  p.tracks[0].clips[3].assetId = 'asset_img';
  check(hasError(setClipSpeed(p, { clipId: 'clip_img', speed: 2 }), 'IMAGE_SPEED'), 'изображение не имеет скорости (п. 6.6)');
}

/* ─── 2. Параметры, включение, огибающая ─── */

console.log('— параметры клипов —');
{
  checkEq(setClipVideo(buildProject(), { clipId: 'clip_av', patch: { fit: 'cover', rotation: 90 } }).ok, true, 'setClipVideo');
  check(hasError(setClipVideo(buildProject(), { clipId: 'clip_av', patch: { fit: 'stretch' } }), 'VIDEO_FIT'), 'недопустимый fit отклонён (п. 13.1)');
  checkEq(setClipAudio(buildProject(), { clipId: 'clip_aa', patch: { gain: 1.5 } }).ok, true, 'setClipAudio');
  check(hasError(setClipAudio(buildProject(), { clipId: 'clip_aa', patch: { gain: 3 } }), 'AUDIO_GAIN'), 'gain вне 0..2 отклонён (п. 12.1)');
  const off = setClipEnabled(buildProject(), { clipId: 'clip_bv', enabled: false });
  checkEq(off.ok, true, 'setClipEnabled(false)');
  checkEq(get(off.project, 'clip_bv').enabled, false, 'клип отключён');
  check(hasError(setEnvelope(buildProject(), { clipId: 'clip_aa', envelope: [{ time: 3, value: 1 }, { time: 1, value: 1 }] }), 'ENVELOPE_ORDER'), 'неотсортированная огибающая отклонена');
  check(hasError(setClipAudio(buildProject(), { clipId: 'clip_av', patch: { gain: 2 } }), 'CLIP_AUDIO_BLOCK'), 'видеоклип не имеет audio-блока');
}

/* ─── 3. Эффекты ─── */

console.log('— эффекты —');
{
  const p = buildProject();
  const res = addEffect(p, { clipId: 'clip_av', type: 'blur', start: 1, end: 3, params: { radius: 12 } });
  checkEq(res.ok, true, 'addEffect blur');
  const fx = get(res.project, 'clip_av').effects[0];
  checkEq([fx.start, fx.end, fx.params.radius], [1, 3, 12], 'интервал и параметры');
  const upd = updateEffect(res.project, { clipId: 'clip_av', effectId: fx.id, patch: { end: 4, enabled: false } });
  checkEq(upd.ok, true, 'updateEffect');
  checkEq(get(upd.project, 'clip_av').effects[0].end, 4, 'интервал обновлён');
  const rm = removeEffect(upd.project, { clipId: 'clip_av', effectId: fx.id });
  checkEq(rm.ok, true, 'removeEffect');
  checkEq(get(rm.project, 'clip_av').effects.length, 0, 'эффект удалён');
  check(hasError(removeEffect(res.project, { clipId: 'clip_av', effectId: 'nope' }), 'EFFECT_NOT_FOUND'), 'удаление несуществующего отклонено');
}
{
  const p = buildProject();
  const res = addEffect(p, { clipId: 'clip_av', type: 'chroma_key', start: 1, end: 3 });
  checkEq(res.ok, true, 'неизвестный эффект принимается');
  check(hasWarning(res, 'EFFECT_TYPE_UNKNOWN'), 'неизвестный эффект → предупреждение (п. 13.4)');
  const far = addEffect(buildProject(), { clipId: 'clip_av', type: 'blur', start: 1, end: 9 });
  check(hasError(far, 'EFFECT_INTERVAL_RANGE'), 'интервал за пределами клипа отклонён');
}

/* ─── 4. Регионы (п. 11) ─── */

console.log('— регионы —');
{
  const p = buildProject();
  const res = addRegion(p, { name: 'Вступление', color: '#3B82F6', start: 2, end: 6 });
  checkEq(res.ok, true, 'addRegion');
  const rg = res.project.regions[0];
  checkEq([rg.name, rg.start, rg.end], ['Вступление', 2, 6], 'поля региона');
  const upd = updateRegion(res.project, { regionId: rg.id, patch: { end: 8 } });
  checkEq(upd.ok, true, 'updateRegion');
  checkEq(upd.project.regions[0].end, 8, 'граница обновлена');
  const rm = removeRegion(upd.project, { regionId: rg.id });
  checkEq(rm.ok, true, 'removeRegion');
  checkEq(rm.project.regions.length, 0, 'регион удалён');
  check(hasError(addRegion(buildProject(), { start: -1, end: 3 }), 'REGION_START'), 'start < 0 отклонён (п. 11.2)');
  check(hasError(updateRegion(res.project, { regionId: rg.id, patch: { end: 1 } }), 'REGION_END'), 'end <= start отклонён');
  check(hasError(removeRegion(buildProject(), { regionId: 'nope' }), 'REGION_NOT_FOUND'), 'удаление несуществующего региона отклонено');
}

/* ─── 5. Переходы (п. 14.3) ─── */

console.log('— переходы —');
{
  const p = buildProject();
  const res = setTransition(p, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', duration: 1 });
  checkEq(res.ok, true, 'создание перехода');
  checkEq(get(res.project, 'clip_bv').timelineStart, 4, 'правый клип сдвинут влево: A 0–5, B 4–7');
  checkEq(get(res.project, 'clip_cv').timelineStart, 7, 'последующие клипы сдвинуты согласованно');
  checkEq(get(res.project, 'clip_ba').timelineStart, 4, 'связанный аудиокомпонент сдвинут вместе с видео');
  checkEq(get(res.project, 'clip_m').timelineStart, 0, 'независимая музыкальная дорожка не изменена');
  checkEq(res.project.transitions[0].duration, 1, 'длительность перехода = перекрытию');

  const upd = setTransition(res.project, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', duration: 0.5 });
  checkEq(upd.ok, true, 'изменение длительности перехода');
  checkEq(get(upd.project, 'clip_bv').timelineStart, 4.5, 'перекрытие пересчитано');

  const rm = removeTransition(upd.project, { leftClipId: 'clip_av', rightClipId: 'clip_bv' });
  checkEq(rm.ok, true, 'удаление перехода');
  checkEq(get(rm.project, 'clip_bv').timelineStart, 5, 'исходный стык восстановлен обратным сдвигом (п. 14.3)');
  checkEq(get(rm.project, 'clip_cv').timelineStart, 8, 'последующие возвращены');
  checkEq(rm.project.transitions.length, 0, 'объект перехода удалён');
}
{
  const p = buildProject();
  check(hasError(setTransition(p, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_cv', duration: 1 }), 'TRANSITION_ADJACENT'), 'несоседние клипы отклонены (п. 14.3)');
  check(hasError(setTransition(p, { trackId: 'track_a1', leftClipId: 'clip_aa', rightClipId: 'clip_ba', duration: 1 }), 'TRANSITION_TRACK'), 'переход на аудиодорожке отклонён');
  check(hasError(setTransition(p, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', duration: 5 }), 'TRANSITION_AVAILABLE'), 'длительность свыше доступной отклонена (п. 14.3)');
  check(hasError(removeTransition(p, { transitionId: 'nope' }), 'TRANSITION_NOT_FOUND'), 'удаление несуществующего перехода отклонено');
}

/* ─── 6. Дорожки и настройки ─── */

console.log('— дорожки и настройки —');
{
  const p = buildProject();
  const res = addTrack(p, { type: 'audio', name: 'Аудио 3' });
  checkEq(res.ok, true, 'addTrack');
  const t = res.project.tracks.find((x) => x.id === res.trackId);
  checkEq(t.order, 2, 'order уникален в пределах типа (п. 8.1)');
  const re = reorderTrack(res.project, { trackId: res.trackId, order: 0 });
  checkEq(re.ok, true, 'reorderTrack');
  const orders = re.project.tracks.filter((x) => x.type === 'audio').map((x) => x.order).sort();
  checkEq(orders, [0, 1, 2], 'порядок перенумерован без дубликатов');
  const upd = updateTrack(re.project, { trackId: 'track_v1', patch: { name: 'Главное видео', locked: true } });
  checkEq(upd.ok, true, 'updateTrack');
  checkEq(upd.project.tracks[0].locked, true, 'блокировка применена');
  const rm = removeTrack(buildProject(), { trackId: 'track_a1' });
  checkEq(rm.ok, true, 'removeTrack с клипами');
  checkEq(rm.project.links.length, 0, 'связи удалённой дорожки устранены атомарно');
}
{
  checkEq(setProjectSettings(buildProject(), { patch: { background: '#101418', canvas: { width: 1280, height: 720 } } }).ok, true, 'setProjectSettings');
  check(hasError(setProjectSettings(buildProject(), { patch: { canvas: { width: 0, height: 720 } } }), 'CANVAS_SIZE'), 'некорректный холст отклонён');
  checkEq(setExportSettings(buildProject(), { patch: { preset: 'mp4_h264_aac' } }).ok, true, 'setExportSettings');
}

/* ─── 7. Составные операции ─── */

console.log('— составные операции —');
{
  const p = buildProject();
  const res = runComposite(p, [
    { op: 'deleteClips', args: { clipIds: ['clip_bv'], ripple: 'none' } },
    { op: 'closeGap', args: { trackId: 'track_v1', at: 6 } },
  ]);
  checkEq(res.ok, true, 'составная операция выполнена атомарно');
  checkEq(get(res.project, 'clip_cv').timelineStart, 5, 'оба шага применены');
  const bad = runComposite(p, [
    { op: 'deleteClips', args: { clipIds: ['clip_bv'], ripple: 'none' } },
    { op: 'deleteClips', args: { clipIds: ['clip_missing'] } },
  ]);
  checkEq(bad.ok, false, 'ошибка на втором шаге отклоняет составную операцию');
  checkEq(p.tracks[0].clips.length, 3, 'вход не изменён при отказе (атомарность)');
  checkEq(bad.errors[0].path.startsWith('steps[1]'), true, 'ошибка указывает на шаг');
}

/* ─── 8. История Undo/Redo (п. 16) ─── */

console.log('— история Undo/Redo —');
{
  const p = buildProject();
  const history = createHistory(p);
  checkEq(history.canUndo, false, 'в начале отменять нечего');
  checkEq(history.undo().ok, false, 'undo на пустой истории → ошибка');

  const step1 = applyOperation(history, p, 'setClipEnabled', { clipId: 'clip_bv', enabled: false });
  checkEq(step1.ok, true, 'шаг 1 применён');
  checkEq(step1.changed, true, 'шаг 1 — фактическое изменение');
  checkEq(history.canUndo, true, 'после шага можно отменить');

  const before = history.current().project;
  checkEq(get(before, 'clip_bv').enabled, false, 'история хранит состояние после шага');

  const undoRes = history.undo();
  checkEq(undoRes.ok, true, 'undo выполнен');
  checkEq(get(undoRes.project, 'clip_bv').enabled, true, 'undo вернул состояние до шага');
  checkEq(history.canRedo, true, 'redo доступен');

  const redoRes = history.redo();
  checkEq(redoRes.ok, true, 'redo выполнен');
  checkEq(get(redoRes.project, 'clip_bv').enabled, false, 'redo повторяет шаг');

  // Ошибочная операция не попадает в историю.
  const depthBefore = history.canUndo;
  const errRes = applyOperation(history, redoRes.project, 'deleteClips', { clipIds: ['clip_missing'] });
  checkEq(errRes.ok, false, 'ошибочная операция отклонена');
  checkEq(history.canUndo, depthBefore, 'ошибочная операция не в истории (п. 16)');

  // Операция без фактического изменения не попадает в историю.
  const sameRes = applyOperation(history, redoRes.project, 'setClipEnabled', { clipId: 'clip_bv', enabled: false });
  checkEq(sameRes.changed, false, 'операция без изменения распознана');
  checkEq(history.canUndo, depthBefore, 'операция без изменения не в истории (п. 16)');

  // Новый шаг очищает Redo.
  history.undo();
  checkEq(history.canRedo, true, 'redo доступен после undo');
  applyOperation(history, history.current().project, 'setClipEnabled', { clipId: 'clip_m', enabled: false });
  checkEq(history.canRedo, false, 'новый монтажный шаг очищает Redo (п. 16)');
}

{
  // Глубина: минимум 50 отменяемых операций.
  const history = createHistory(buildProject(), { limit: HISTORY_MIN_LIMIT });
  let project = history.current().project;
  for (let i = 0; i < 60; i += 1) {
    const res = applyOperation(history, project, 'setClipEnabled', { clipId: 'clip_m', enabled: i % 2 === 0 });
    project = res.project;
  }
  let undone = 0;
  while (history.undo().ok) undone += 1;
  checkEq(undone, HISTORY_MIN_LIMIT, `глубина отмены не меньше ${HISTORY_MIN_LIMIT} (п. 16), фактически ${undone}`);
}

{
  // Составная операция — один шаг истории (п. 16: изменение связанной пары — один шаг).
  const p = buildProject();
  const history = createHistory(p);
  const composite = runComposite(p, [
    { op: 'deleteClips', args: { clipIds: ['clip_bv'], ripple: 'target' } },
    { op: 'addRegion', args: { name: 'Итог', start: 0, end: 4 } },
  ]);
  checkEq(composite.ok, true, 'составной шаг подготовлен');
  history.push(composite.project);
  const undone = history.undo();
  checkEq(undone.ok, true, 'одна отмена');
  checkEq(get(undone.project, 'clip_bv') !== null, true, 'одна отмена откатывает весь составной шаг');
  checkEq(undone.project.regions.length, 0, 'регион составного шага тоже откачен');
}

/* ─── 9. Оценка активного состояния (п. 12.3) ─── */

console.log('— оценка состояния —');
{
  const p = buildProject();
  const ev = evaluateProject(p, 6);
  const vActive = ev.tracks.find((t) => t.id === 'track_v1').active;
  checkEq(vActive.length, 1, 'на t=6 активен один видеоклип');
  checkEq(vActive[0].clip.id, 'clip_bv', 'это clip_bv (интервал [5,8))');
  checkEq(vActive[0].sourceTime, 6, 'sourceTime = sourceIn + localTime × speed (п. 7.3)');
  checkEq(vActive[0].gain, 1, 'громкость по умолчанию 1');
  checkEq(evaluateProject(p, 8).tracks.find((t) => t.id === 'track_v1').active[0].clip.id, 'clip_cv', 'граница полуоткрытая: t=8 уже clip_cv (п. 7.1)');
}
{
  const p = buildProject();
  const res = setEnvelope(p, { clipId: 'clip_aa', envelope: [{ time: 0, value: 1 }, { time: 5, value: 0.25 }] });
  const ev = evaluateProject(res.project, 2.5);
  const gain = ev.tracks.find((t) => t.id === 'track_a1').active[0].gain;
  check(Math.abs(gain - 0.625) < 1e-9, 'огибающая: линейная интерполяция 1 → 0.25 даёт 0.625 (п. 12.2)');

  const faded = setClipAudio(p, { clipId: 'clip_aa', patch: { fadeIn: 2 } });
  const g2 = evaluateProject(faded.project, 0.5).tracks.find((t) => t.id === 'track_a1').active[0].gain;
  check(Math.abs(g2 - 0.25) < 1e-9, 'fadeIn: фактор 0.5/2 = 0.25');

  const muted = setClipAudio(p, { clipId: 'clip_aa', patch: { muted: true } });
  checkEq(evaluateProject(muted.project, 2).tracks.find((t) => t.id === 'track_a1').active[0].gain, 0, 'mute клипа → 0 (п. 12.3)');
  const offTrack = buildProject();
  offTrack.tracks[1].enabled = false;
  checkEq(evaluateProject(offTrack, 6).tracks.find((t) => t.id === 'track_a1').active[0].gain, 0, 'выключенная дорожка → 0');
}
{
  // Коэффициент перехода: аудиокроссфейд линейный (п. 14.4).
  const p = buildProject();
  const tr = setTransition(p, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', duration: 1 });
  checkEq(tr.ok, true, 'переход создан');
  const gLeft = evaluateProject(tr.project, 4.5).tracks.find((t) => t.id === 'track_v1').active.find((a) => a.clip.id === 'clip_av');
  const gRight = evaluateProject(tr.project, 4.5).tracks.find((t) => t.id === 'track_v1').active.find((a) => a.clip.id === 'clip_bv');
  check(Math.abs(gLeft.gain - 0.5) < 1e-9 && Math.abs(gRight.gain - 0.5) < 1e-9, 'в середине перехода оба участника по 0.5 (audioCrossfade)');
}

/* ─── 10. Немутабельность ─── */

console.log('— немутабельность —');
{
  const p = Object.freeze(buildProject());
  let okFreeze = true;
  try {
    setClipSpeed(p, { clipId: 'clip_bv', speed: 2, ripple: 'all' });
    setTransition(p, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', duration: 1 });
    addRegion(p, { start: 0, end: 3 });
    runComposite(p, [{ op: 'deleteClips', args: { clipIds: ['clip_bv'] } }]);
  } catch {
    okFreeze = false;
  }
  check(okFreeze, 'новые операции не мутируют вход');
  checkEq(validateProject(p).valid, true, 'вход остаётся валидным');
}

/* ─── Итог ─── */

console.log(`\nИтого: ${passed} ok, ${failed} failed`);
if (failed > 0) {
  console.log('Провалы:');
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
console.log('ALL CORE-03 TESTS PASSED');
