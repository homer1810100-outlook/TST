/**
 * VideoFlow — автотесты монтажных операций (STAGE 02, CORE-02).
 * Запуск: node tests/operations.test.mjs
 * Без зависимостей и сборки; DOM не используется.
 */

import {
  createEmptyProject,
  createAsset,
  createStream,
  createTrack,
  createClip,
  cloneProject,
  setIdGenerator,
} from '../js/core/project.js?v=vf20261220g';
import { validateProject } from '../js/core/validate.js?v=vf20261220g';
import { clipTimelineDuration, clipTimelineEnd, envelopeValueAt } from '../js/core/time.js?v=vf20261220g';
import {
  runOperation,
  OPERATION_NAMES,
  appendClip,
  insertClip,
  moveClips,
  trimClip,
  splitClip,
  mergeClips,
  deleteClips,
  deleteRange,
  keepRange,
  closeGap,
  copyClips,
  pasteClips,
  duplicateClips,
  linkClips,
  unlinkClips,
} from '../js/core/operations.js?v=vf20261220g';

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

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

/* ─── Тестовый проект: A:5 B:3 C:4 на V1, связанные аудио на A1, музыка:12 на A2 ─── */

function buildProject() {
  const p = createEmptyProject('Операции');
  p.id = 'project_ops';
  p.assets = [
    createAsset({
      id: 'asset_001',
      kind: 'video',
      name: 'example.mp4',
      source: { type: 'local', path: 'C:/Media/example.mp4' },
      duration: 120.5,
      streams: [
        createStream({ id: 'stream_video_0', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } }),
        createStream({ id: 'stream_audio_1', index: 1, type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 }),
      ],
    }),
    createAsset({
      id: 'asset_music',
      kind: 'audio',
      name: 'music.wav',
      source: { type: 'local', path: 'C:/Media/music.wav' },
      duration: 60,
      streams: [createStream({ id: 'stream_music_0', index: 0, type: 'audio', codec: 'pcm', sampleRate: 48000, channels: 2 })],
    }),
  ];
  const vTrack = p.tracks[0]; // V1
  const aTrack = p.tracks[1]; // A1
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

/* ─── 1. runOperation ─── */

console.log('— единая точка выполнения —');
checkEq(typeof runOperation, 'function', 'runOperation экспортируется');
check(OPERATION_NAMES.includes('splitClip') && OPERATION_NAMES.includes('deleteClips'), 'реестр содержит базовые операции');
check(hasError(runOperation(buildProject(), 'noSuchOp', {}), 'OP_UNKNOWN'), 'неизвестная операция → OP_UNKNOWN');

/* ─── 2. appendClip ─── */

console.log('— appendClip —');
{
  const p = buildProject();
  const res = appendClip(p, { trackId: 'track_a2', clip: { kind: 'audio', assetId: 'asset_music', streamId: 'stream_music_0', sourceIn: 30, sourceOut: 34 } });
  checkEq(res.ok, true, 'appendClip в конец дорожки');
  checkEq(clipTimelineStart(res.project, res.clipId), 12, 'клип добавлен после последнего (конец 12)');
  checkEq(p.tracks[2].clips.length, 1, 'appendClip не мутирует вход');
  const bad = appendClip(p, { trackId: 'track_v1', clip: { kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1', sourceIn: 0, sourceOut: 2 } });
  check(hasError(bad, 'CLIP_TRACK_COMPAT'), 'несовместимый клип отклонён (п. 8.2)');
}
function clipTimelineStart(p, id) {
  return get(p, id).timelineStart;
}

/* ─── 3. insertClip ─── */

console.log('— insertClip —');
{
  const p = buildProject();
  const res = insertClip(p, {
    trackId: 'track_v1',
    clip: { kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', sourceIn: 40, sourceOut: 41 },
    at: 6.5,
  });
  checkEq(res.ok, true, 'вставка внутрь клипа B (разрезание + сдвиг)');
  const inserted = get(res.project, res.clipIds[0]);
  checkEq(inserted.timelineStart, 6.5, 'вставленный клип стоит в at');
  const bLeft = res.project.tracks[0].clips.find((c) => Math.abs(c.timelineStart - 5) < 1e-9);
  const bRight = res.project.tracks[0].clips.find((c) => Math.abs(c.timelineStart - 7.5) < 1e-9);
  check(!!bLeft && !!bRight, 'клип B разрезан на две части');
  checkEq(get(res.project, 'clip_cv').timelineStart, 9, 'последующий клип C сдвинут на длительность вставки');
  checkEq(get(res.project, 'clip_ca').timelineStart, 9, 'связанный аудиоклип C сдвинут согласованно');
}
{
  // Вставка пары создаёт связь.
  const p = buildProject();
  const res = insertClip(p, {
    trackId: 'track_v1',
    clip: { kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', sourceIn: 40, sourceOut: 42 },
    at: 20,
    link: { trackId: 'track_a1', clip: { kind: 'audio', assetId: 'asset_001', streamId: 'stream_audio_1', sourceIn: 40, sourceOut: 42 } },
  });
  checkEq(res.ok, true, 'вставка связанной пары');
  checkEq(res.project.links.length, 4, 'создана новая связь');
  const link = res.project.links.find((l) => l.clipIds.includes(res.clipIds[0]));
  check(!!link && link.clipIds.includes(res.clipIds[1]), 'связь объединяет вставленную пару');
}

/* ─── 4. moveClips ─── */

console.log('— moveClips —');
{
  const p = buildProject();
  const res = moveClips(p, { clipIds: ['clip_bv'], delta: 30 });
  checkEq(res.ok, true, 'перемещение клипа B');
  checkEq(get(res.project, 'clip_bv').timelineStart, 35, 'B сдвинут на +30');
  checkEq(get(res.project, 'clip_ba').timelineStart, 35, 'связанный аудиоклип сдвинут согласованно (п. 9.1)');
}
{
  const p = buildProject();
  const res = moveClips(p, { clipIds: ['clip_bv'], delta: -2 });
  check(hasError(res, 'CLIP_OVERLAP'), 'перемещение с перекрытием отклонено (п. 8.3)');
  checkEq(p.tracks[0].clips.find((c) => c.id === 'clip_bv').timelineStart, 5, 'вход не изменён при отказе');
}
{
  const p = buildProject();
  const res = moveClips(p, { clipIds: ['clip_av'], toStart: 30 });
  checkEq(res.ok, true, 'перемещение к абсолютной позиции');
  checkEq(get(res.project, 'clip_av').timelineStart, 30, 'toStart выставлен');
  const neg = moveClips(buildProject(), { clipIds: ['clip_av'], delta: -1 });
  check(hasError(neg, 'CLIP_NEGATIVE_TIME'), 'уход за начало шкалы отклонён');
  const frozen = deepFreeze(buildProject());
  let okFreeze = true;
  try { moveClips(frozen, { clipIds: ['clip_av'], toStart: 30 }); } catch { okFreeze = false; }
  check(okFreeze, 'moveClips не мутирует вход (deep freeze)');
}

/* ─── 5. trimClip ─── */

console.log('— trimClip —');
{
  const p = buildProject();
  const res = trimClip(p, { clipId: 'clip_bv', edge: 'out', to: 7 });
  checkEq(res.ok, true, 'трим правой границы');
  const b = get(res.project, 'clip_bv');
  checkEq(clipTimelineEnd(b), 7, 'конец клипа в to');
  checkEq(b.sourceOut, 7, 'граница источника пересчитана (speed 1)');
  checkEq(get(res.project, 'clip_ba').sourceOut, 7, 'связанная пара скорректирована согласованно');
}
{
  const p = buildProject();
  const res = trimClip(p, { clipId: 'clip_bv', edge: 'in', to: 6 });
  checkEq(res.ok, true, 'трим левой границы');
  const b = get(res.project, 'clip_bv');
  checkEq(b.timelineStart, 6, 'начало клипа в to');
  checkEq(b.sourceIn, 6, 'sourceIn пересчитан');
  checkEq(clipTimelineEnd(b), 8, 'конец закреплён');
}
{
  // Математика при скорости 2 (п. 7.3).
  const p = buildProject();
  const v = createClip({ id: 'clip_fast', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 30, sourceIn: 10, sourceOut: 30, speed: 2 });
  p.tracks[0].clips.push(v);
  const res = trimClip(p, { clipId: 'clip_fast', edge: 'out', to: 38 });
  checkEq(res.ok, true, 'трим при скорости 2');
  checkEq(get(res.project, 'clip_fast').sourceOut, 26, 'sourceOut = sourceIn + Δtimeline × speed');
}
{
  const p = buildProject();
  const res = trimClip(p, { clipId: 'clip_av', edge: 'in', to: -1 });
  check(hasError(res, 'SOURCE_LIMIT'), 'трим за начало исходного материала отклонён');
  const res2 = trimClip(buildProject(), { clipId: 'clip_bv', edge: 'out', to: 5.005 });
  check(hasError(res2, 'CLIP_MIN_DURATION'), 'трим ниже минимальной длительности отклонён');
}

/* ─── 6. splitClip (п. 10.3) ─── */

console.log('— splitClip —');
{
  // Пример контракта: source 10–30, speed ×2, timeline 0–10, разрез на 4.
  const p = buildProject();
  p.tracks[0].clips = [createClip({ id: 'clip_x', kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 10, sourceOut: 30, speed: 2 })];
  p.tracks[1].clips = [];
  p.links = [];
  const res = splitClip(p, { clipId: 'clip_x', time: 4 });
  checkEq(res.ok, true, 'разрезание при скорости 2');
  const [lId, rId] = res.splitInto[0];
  const l = get(res.project, lId);
  const r = get(res.project, rId);
  checkEq([l.sourceIn, l.sourceOut], [10, 18], 'Clip A: source 10–18');
  checkEq([l.timelineStart, clipTimelineEnd(l)], [0, 4], 'Clip A: timeline 0–4');
  checkEq([r.sourceIn, r.sourceOut], [18, 30], 'Clip B: source 18–30');
  checkEq([r.timelineStart, clipTimelineEnd(r)], [4, 10], 'Clip B: timeline 4–10');
}
{
  // Огибающая и эффекты разделяются с сохранением результата.
  const p = buildProject();
  const clip = createClip({ id: 'clip_e', kind: 'audio', assetId: 'asset_music', streamId: 'stream_music_0', timelineStart: 20, sourceIn: 0, sourceOut: 10 });
  clip.audio.envelope = [{ time: 0, value: 1 }, { time: 10, value: 0 }];
  clip.effects = [{ id: 'fx_old', type: 'blur', version: 1, enabled: true, start: 3, end: 8, params: {}, ext: {} }];
  p.tracks[2].clips.push(clip);
  const res = splitClip(p, { clipId: 'clip_e', time: 25 });
  checkEq(res.ok, true, 'разрезание с огибающей и эффектом');
  const [lId, rId] = res.splitInto[0];
  const l = get(res.project, lId);
  const r = get(res.project, rId);
  check(Math.abs(envelopeValueAt(l.audio.envelope, 5) - 0.5) < 1e-9, 'промежуточное значение огибающей в точке разрезания (п. 10.3)');
  check(Math.abs(envelopeValueAt(r.audio.envelope, 0) - 0.5) < 1e-9, 'правая часть начинается с того же значения');
  checkEq(l.effects.length, 1, 'эффект разделён: левая часть');
  checkEq(r.effects.length, 1, 'эффект разделён: правая часть');
  checkEq([l.effects[0].start, l.effects[0].end], [3, 5], 'левый интервал эффекта');
  checkEq([r.effects[0].start, r.effects[0].end], [0, 3], 'правый интервал эффекта');
}
{
  // Связанная пара: две новые согласованные пары; fade не добавляется внутри.
  const p = buildProject();
  p.tracks[0].clips[0].video.fadeIn = { duration: 1, color: '#000000' };
  const res = splitClip(p, { clipId: 'clip_av', time: 2 });
  checkEq(res.ok, true, 'разрезание связанной пары');
  checkEq(res.project.links.length, 4, 'старая связь заменена двумя новыми (п. 9.1)');
  check(!res.project.links.some((l) => l.clipIds.includes('clip_av') || l.clipIds.includes('clip_aa')), 'ссылки на старые ID устранены');
  const lefts = res.project.tracks[0].clips.filter((c) => Math.abs(c.timelineStart - 0) < 1e-9);
  const rights = res.project.tracks[0].clips.filter((c) => Math.abs(c.timelineStart - 2) < 1e-9);
  checkEq(lefts[0].video.fadeIn.duration, 1, 'исходный fadeIn сохранён у левой части');
  checkEq(lefts[0].video.fadeOut.duration, 0, 'внутренняя граница без fadeOut (п. 10.3)');
  checkEq(rights[0].video.fadeIn.duration, 0, 'внутренняя граница без fadeIn (п. 10.3)');
}
{
  const bad = splitClip(buildProject(), { clipId: 'clip_bv', time: 5.001 });
  check(hasError(bad, 'SPLIT_RANGE'), 'разрез у самой границы отклонён');
}

/* ─── 7. mergeClips (п. 10.4) ─── */

console.log('— mergeClips —');
{
  const p = buildProject();
  const split = splitClip(p, { clipId: 'clip_av', time: 2 });
  checkEq(split.ok, true, 'подготовка: разрезание пары');
  const videoParts = split.splitInto[0]; // только две части исходного клипа
  const res = mergeClips(split.project, { clipIds: videoParts });
  checkEq(res.ok, true, 'склейка разрезанной пары восстанавливает исходный клип');
  const m = get(res.project, res.mergedClipIds[0]);
  checkEq([m.timelineStart, clipTimelineEnd(m), m.sourceIn, m.sourceOut], [0, 5, 0, 5], 'границы и выборка источника восстановлены');
}
{
  const p = buildProject();
  const res = mergeClips(p, { clipIds: ['clip_av', 'clip_cv'] });
  check(hasError(res, 'MERGE_TIME_ADJACENT'), 'склейка несоседних клипов отклонена');
  const res2 = mergeClips(buildProject(), { clipIds: ['clip_av', 'clip_bv'] });
  checkEq(res2.ok, true, 'склейка соседних A+B проходит');
}
{
  // Отказы по условиям п. 10.4.
  const p = buildProject();
  p.tracks[0].clips[1].sourceIn = 6;
  p.tracks[0].clips[1].sourceOut = 9;
  const res = mergeClips(p, { clipIds: ['clip_av', 'clip_bv'] });
  check(hasError(res, 'MERGE_SOURCE_ADJACENT'), 'несоседние выборки источника отклонены');
  const p2 = buildProject();
  p2.tracks[0].clips[1].video.fit = 'cover';
  check(hasError(mergeClips(p2, { clipIds: ['clip_av', 'clip_bv'] }), 'MERGE_PARAMS'), 'различающиеся параметры отклонены');
  const p3 = buildProject();
  p3.tracks[0].clips[1].video.fadeIn = { duration: 0.5, color: '#000000' };
  check(hasError(mergeClips(p3, { clipIds: ['clip_av', 'clip_bv'] }), 'MERGE_FADE'), 'fade на внутренней границе отклонён');
  const p4 = buildProject();
  p4.transitions.push({ id: 'tr1', trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', type: 'dissolve', duration: 0.5, audioCrossfade: true, ext: {} });
  p4.tracks[0].clips[1].timelineStart = 4.5; // контролируемое перекрытие
  check(hasError(mergeClips(p4, { clipIds: ['clip_av', 'clip_bv'] }), 'MERGE_TRANSITION'), 'склейка через переход отклонена');
}

/* ─── 8. deleteClips: пример Ripple из п. 10.5 ─── */

console.log('— deleteClips / Ripple —');
{
  // Target: V1 [ A:5 ][ C:4 ], музыка не изменяется.
  const p = buildProject();
  const res = deleteClips(p, { clipIds: ['clip_bv'], ripple: 'target' });
  checkEq(res.ok, true, 'удаление B, ripple target');
  checkEq(get(res.project, 'clip_bv'), null, 'B удалён (видео)');
  checkEq(get(res.project, 'clip_ba'), null, 'B удалён (аудио, связанная пара)');
  checkEq(get(res.project, 'clip_cv').timelineStart, 5, 'C сдвинут влево (target)');
  const music = get(res.project, 'clip_m');
  checkEq([music.timelineStart, clipTimelineDuration(music)], [0, 12], 'музыка не изменена (target)');
}
{
  // All: музыка разрезается диапазоном и сжимается: [ M:5 ][ M:4 ].
  const p = buildProject();
  const res = deleteClips(p, { clipIds: ['clip_bv'], ripple: 'all' });
  checkEq(res.ok, true, 'удаление B, ripple all');
  const musicPieces = res.project.tracks[2].clips;
  checkEq(musicPieces.length, 2, 'музыка разделена на две части (п. 10.5)');
  checkEq(musicPieces.map((c) => [c.timelineStart, clipTimelineDuration(c)]), [[0, 5], [5, 4]], 'M:5 и M:4 в позициях 0 и 5');
  checkEq(get(res.project, 'clip_cv').timelineStart, 5, 'C сдвинут влево (all)');
}
{
  const p = buildProject();
  const res = deleteClips(p, { clipIds: ['clip_bv'], ripple: 'none' });
  checkEq(res.ok, true, 'удаление без ripple');
  checkEq(get(res.project, 'clip_cv').timelineStart, 8, 'промежуток сохранён');
}
{
  const frozen = deepFreeze(buildProject());
  let okFreeze = true;
  try { deleteClips(frozen, { clipIds: ['clip_bv'], ripple: 'all' }); } catch { okFreeze = false; }
  check(okFreeze, 'deleteClips не мутирует вход (deep freeze)');
  const locked = buildProject();
  locked.tracks.find((t) => t.id === 'track_a2').locked = true;
  const res = deleteClips(locked, { clipIds: ['clip_m'], ripple: 'target' });
  check(hasError(res, 'TRACK_LOCKED'), 'удаление с заблокированной дорожки отклонено (п. 8.4)');
}

/* ─── 9. deleteRange / keepRange ─── */

console.log('— deleteRange / keepRange —');
{
  const p = buildProject();
  const res = deleteRange(p, { start: 4, end: 7, ripple: 'all' });
  checkEq(res.ok, true, 'удаление диапазона [4,7), ripple all');
  checkEq(get(res.project, 'clip_cv').timelineStart, 5, 'материал после диапазона сжат');
  const music = res.project.tracks[2].clips;
  checkEq(music.length, 2, 'музыка разрезана диапазоном');
}
{
  const p = buildProject();
  const res = deleteRange(p, { start: 6, end: 7, ripple: 'target', trackIds: ['track_v1', 'track_a1'] });
  checkEq(res.ok, true, 'удаление диапазона по дорожкам (target)');
  const bLeft = res.project.tracks[0].clips.find((c) => Math.abs(c.timelineStart - 5) < 1e-9);
  check(!!bLeft && Math.abs(clipTimelineEnd(bLeft) - 6) < 1e-9, 'пересечённый клип обрезан по диапазону');
}
{
  const p = buildProject();
  const res = keepRange(p, { start: 3, end: 6 });
  checkEq(res.ok, true, 'сохранение только диапазона [3,6)');
  const clips = res.project.tracks[0].clips;
  checkEq(clips.length, 2, 'видео: осталось только попавшее в диапазон');
  checkEq(clips[0].timelineStart, 0, 'содержимое диапазона сдвинуто к нулю');
  const m = get(res.project, 'clip_m');
  check(!!m && Math.abs(clipTimelineDuration(m) - 3) < 1e-9, 'фрагмент музыки внутри диапазона сохранён');
}

/* ─── 10. closeGap ─── */

console.log('— closeGap —');
{
  const p = buildProject();
  const del = deleteClips(p, { clipIds: ['clip_bv'], ripple: 'none' });
  const res = closeGap(del.project, { trackId: 'track_v1', at: 6 });
  checkEq(res.ok, true, 'закрытие промежутка по позиции');
  checkEq(get(res.project, 'clip_cv').timelineStart, 5, 'C сдвинут к A');
  checkEq(get(res.project, 'clip_ca').timelineStart, 5, 'связанный аудиоклип сдвинут согласованно');
  const inside = closeGap(buildProject(), { trackId: 'track_v1', at: 6 });
  check(hasError(inside, 'NOT_A_GAP'), 'позиция внутри клипа → NOT_A_GAP');
}

/* ─── 11. duplicate / copy / paste ─── */

console.log('— duplicate / copy / paste —');
{
  const p = buildProject();
  const res = duplicateClips(p, { clipIds: ['clip_av', 'clip_bv', 'clip_cv'] });
  checkEq(res.ok, true, 'дублирование выделения');
  const copies = res.project.tracks[0].clips.filter((c) => c.timelineStart >= 12 - 1e-9);
  checkEq(copies.length, 3, 'три копии на видеодорожке');
  checkEq(copies[0].timelineStart, 12, 'копии сразу после исходного блока (максимальный конец)');
  checkEq(res.project.links.length, 6, 'дублирование пар создаёт новые связи');
  const single = duplicateClips(p, { clipIds: ['clip_bv'], at: 20 });
  checkEq(single.ok, true, 'дублирование одного клипа в позицию at');
  const one = single.project.tracks[0].clips.find((c) => Math.abs(c.timelineStart - 20) < 1e-9);
  check(!!one && Math.abs(clipTimelineDuration(one) - 3) < 1e-9, 'копия сохраняет длительность');
  check(single.project.links.length === 4, 'дублирование связанной пары создаёт новую связь');
}
{
  const p = buildProject();
  const copied = copyClips(p, { clipIds: ['clip_bv'] });
  checkEq(copied.ok, true, 'копирование в буфер');
  checkEq(copied.payload.clips.length, 2, 'буфер содержит обе половины связанной пары');
  checkEq(copied.payload.links.length, 1, 'буфер содержит связь');
  checkEq(p.tracks[0].clips.length, 3, 'copyClips не мутирует проект');
  const pasted = pasteClips(p, { payload: copied.payload, at: 20 });
  checkEq(pasted.ok, true, 'вставка из буфера');
  check(pasted.pastedClipIds.length === 2 && !pasted.pastedClipIds.includes('clip_bv'), 'вставленные объекты получили новые ID (п. 10.8)');
  const newV = pasted.project.tracks[0].clips.find((c) => Math.abs(c.timelineStart - 20) < 1e-9);
  checkEq(clipTimelineDuration(newV), 3, 'относительное расположение сохранено');
  const occupied = pasteClips(p, { payload: copied.payload, at: 1 });
  check(hasError(occupied, 'CLIP_OVERLAP'), 'вставка в занятую позицию отклонена');
  const remapped = pasteClips(p, { payload: copied.payload, at: 30, trackMap: { track_v1: 'track_v1' } });
  checkEq(remapped.ok, true, 'вставка с trackMap');
}

/* ─── 12. link / unlink ─── */

console.log('— link / unlink —');
{
  const p = buildProject();
  const un = unlinkClips(p, { clipId: 'clip_bv' });
  checkEq(un.ok, true, 'разъединение');
  checkEq(un.project.links.length, 2, 'удалён только объект связи (п. 9.1)');
  check(get(un.project, 'clip_bv') !== null && get(un.project, 'clip_ba') !== null, 'клипы сохранены');
  const relink = linkClips(un.project, { clipIds: ['clip_bv', 'clip_ba'] });
  checkEq(relink.ok, true, 'повторное связывание совпадающих границ');
  const multi = linkClips(p, { clipIds: ['clip_bv', 'clip_ba'] });
  check(hasError(multi, 'LINK_MULTI'), 'клип уже в связи → LINK_MULTI');
  const mismatch = buildProject();
  // Скорость B_v изменена (с пересчётом источника): границы совпадают, скорость нет.
  mismatch.tracks[0].clips[1].speed = 2;
  mismatch.tracks[0].clips[1].sourceIn = 5;
  mismatch.tracks[0].clips[1].sourceOut = 11;
  const unlinked = unlinkClips(mismatch, { clipId: 'clip_bv' });
  const bad = linkClips(unlinked.project, { clipIds: ['clip_bv', 'clip_ba'] });
  check(hasError(bad, 'LINK_INCONSISTENT'), 'несовместимая скорость → LINK_INCONSISTENT (п. 9.1)');
}

/* ─── 13. Немутабельность и детерминизм ─── */

console.log('— немутабельность / детерминизм —');
{
  const frozen = deepFreeze(buildProject());
  const results = [
    splitClip(frozen, { clipId: 'clip_av', time: 2 }),
    mergeClips(frozen, { clipIds: ['clip_av', 'clip_bv'] }),
    trimClip(frozen, { clipId: 'clip_bv', edge: 'out', to: 7 }),
    insertClip(frozen, { trackId: 'track_v1', clip: { kind: 'video', assetId: 'asset_001', streamId: 'stream_video_0', sourceIn: 40, sourceOut: 41 }, at: 20 }),
    deleteRange(frozen, { start: 4, end: 7 }),
    keepRange(frozen, { start: 3, end: 6 }),
    duplicateClips(frozen, { clipIds: ['clip_bv'], at: 20 }),
  ];
  check(results.every((r) => r.ok), 'все операции выполняются на deep-frozen входе (не мутируют)');
}
{
  let n = 0;
  setIdGenerator((prefix) => `${prefix}_d${++n}`);
  const p = buildProject();
  const res = splitClip(p, { clipId: 'clip_av', time: 2, idLeft: 'clip_L', idRight: 'clip_R' });
  checkEq(res.ok, true, 'split с явными idLeft/idRight');
  const parts = res.project.tracks[0].clips.map((c) => c.id).filter((id) => id === 'clip_L' || id === 'clip_R');
  checkEq(parts.sort(), ['clip_L', 'clip_R'], 'ID частей взяты из аргументов (п. 10.1)');
  setIdGenerator(null);
}

/* ─── Итог ─── */

console.log(`\nИтого: ${passed} ok, ${failed} failed`);
if (failed > 0) {
  console.log('Провалы:');
  for (const f of failures) console.log(' - ' + f);
  process.exit(1);
}
console.log('ALL CORE-02 TESTS PASSED');
