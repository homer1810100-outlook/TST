/**
 * tests/contract.test.mjs — проверки операций основного контракта (CORE-04).
 *
 * Покрытие:
 *  1. Реестр операций соответствует таблице п. 10.2 контракта.
 *  2. Чек-лист: каждая операция п. 10.2 применяется к эталонному проекту
 *     с корректными аргументами, результат валиден (ID и ссылки согласованы).
 *  3. Неизменность входных данных: операции не мутируют переданный проект.
 *  4. Offline-клипы: removeAsset сохраняет клипы, relinkAsset восстанавливает.
 *  5. Сохранность неизвестных данных (п. 6.3) при операциях и round-trip.
 *  6. Эталонные фикстуры tests/fixtures/*.vproj.json.
 *
 * Запуск: node tests/contract.test.mjs
 */

import { readFileSync } from 'node:fs';
import {
  OPERATION_NAMES,
  importAssets, removeAsset, relinkAsset,
  addTrack, removeTrack, updateTrack, reorderTrack,
  appendClip, insertClip, moveClips, trimClip, splitClip,
  deleteClips, mergeClips, closeGap, duplicateClips, copyClips, pasteClips,
  deleteRange, keepRange, linkClips, unlinkClips,
  setClipEnabled, setClipSpeed, setClipVideo, setClipAudio, setEnvelope,
  addEffect, updateEffect, removeEffect,
  setTransition, removeTransition,
  addRegion, updateRegion, removeRegion,
  setProjectSettings, setExportSettings,
} from '../js/core/operations.js?v=vf20261220g';
import { loadProject, serializeProject, cloneProject } from '../js/core/project.js?v=vf20261220g';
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

function hasError(res, code) {
  return res && res.ok === false && Array.isArray(res.errors) && res.errors.some((e) => e.code === code);
}

function fixtureText(name) {
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function base() {
  const res = loadProject(fixtureText('reference-project.vproj.json'));
  if (!res.ok) throw new Error(`фикстура reference-project не загрузилась: ${JSON.stringify(res.errors)}`);
  return res.project;
}

function extended() {
  const res = loadProject(fixtureText('extended-project.vproj.json'));
  if (!res.ok) throw new Error(`фикстура extended-project не загрузилась: ${JSON.stringify(res.errors)}`);
  return res.project;
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

/* ═══ 1. Реестр операций = таблице п. 10.2 ═══ */

console.log('— 1. Реестр операций (п. 10.2) —');
const CONTRACT_OPS = [
  'importAssets', 'removeAsset', 'relinkAsset',
  'addTrack', 'removeTrack', 'updateTrack', 'reorderTrack',
  'appendClip', 'insertClip', 'moveClips', 'trimClip', 'splitClip',
  'deleteClips', 'mergeClips', 'closeGap', 'duplicateClips', 'pasteClips',
  'deleteRange', 'keepRange', 'linkClips', 'unlinkClips',
  'setClipEnabled', 'setClipSpeed', 'setClipVideo', 'setClipAudio', 'setEnvelope',
  'addEffect', 'updateEffect', 'removeEffect',
  'setTransition', 'removeTransition',
  'addRegion', 'updateRegion', 'removeRegion',
  'setProjectSettings', 'setExportSettings',
];
const EXTRA_OPS = ['copyClips']; // не таблица п. 10.2, но требуется операции pasteClips (буфер)
const missing = CONTRACT_OPS.filter((name) => !OPERATION_NAMES.includes(name));
checkEq(missing, [], 'каждая операция таблицы п. 10.2 есть в реестре');
const unexpected = OPERATION_NAMES.filter((name) => !CONTRACT_OPS.includes(name) && !EXTRA_OPS.includes(name));
checkEq(unexpected, [], 'реестр не содержит операций вне таблицы (кроме служебного copyClips)');

/* ═══ 2. Чек-лист операций на эталонном проекте ═══ */

console.log('— 2. Чек-лист операций —');
const CHECKLIST = [
  ['importAssets', (p) => importAssets(p, {
    assets: [{
      kind: 'audio', name: 'test.wav', source: { type: 'local', path: 'C:/Media/test.wav' },
      duration: 5, streams: [{ id: 'stream_test_0', index: 0, type: 'audio', codec: 'pcm', sampleRate: 48000, channels: 2 }],
    }],
  })],
  ['removeAsset', (p) => removeAsset(p, { assetId: 'asset_image' })],
  ['relinkAsset', (p) => relinkAsset(p, { assetId: 'asset_video', source: { type: 'local', path: 'D:/Media/example.mp4' } })],
  ['addTrack', (p) => addTrack(p, { type: 'audio', name: 'A3' })],
  ['removeTrack', (p) => removeTrack(p, { trackId: 'track_v2' })],
  ['updateTrack', (p) => updateTrack(p, { trackId: 'track_v2', patch: { name: 'Врезки', gain: 0.5 } })],
  ['reorderTrack', (p) => reorderTrack(p, { trackId: 'track_v2', order: 0 })],
  ['appendClip', (p) => appendClip(p, {
    trackId: 'track_v2',
    clip: { kind: 'video', assetId: 'asset_video', streamId: 'stream_video_0', sourceIn: 80, sourceOut: 82 },
  })],
  ['insertClip', (p) => insertClip(p, {
    trackId: 'track_v2', at: 7,
    clip: { kind: 'video', assetId: 'asset_video', streamId: 'stream_video_0', sourceIn: 70, sourceOut: 72 },
  })],
  ['moveClips', (p) => moveClips(p, { clipIds: ['clip_cv'], delta: 3 })],
  ['trimClip', (p) => trimClip(p, { clipId: 'clip_cv', edge: 'out', to: 2.5 })],
  ['splitClip', (p) => splitClip(p, { clipId: 'clip_cv', time: 2 })],
  ['deleteClips', (p) => deleteClips(p, { clipIds: ['clip_bv'] })],
  ['mergeClips', (p) => {
    const s = splitClip(p, { clipId: 'clip_cv', time: 2 });
    return mergeClips(s.project, { clipIds: s.splitInto[0] });
  }],
  ['closeGap', (p) => closeGap(p, { trackId: 'track_v1', at: 7.5 })],
  ['duplicateClips', (p) => duplicateClips(p, { clipIds: ['clip_cv'] })],
  ['copyClips', (p) => copyClips(p, { clipIds: ['clip_av'] })],
  ['pasteClips', (p) => pasteClips(p, { payload: copyClips(p, { clipIds: ['clip_av'] }).payload, at: 20 })],
  ['deleteRange', (p) => {
    // П. 14.5: вырезание диапазона, пересекающего переход, требует
    // предварительного удаления перехода.
    const noTr = removeTransition(p, { transitionId: 'transition_av_bv' });
    return deleteRange(noTr.project, { start: 3, end: 6, ripple: 'none' });
  }],
  ['keepRange', (p) => keepRange(p, { start: 3, end: 6 })],
  ['linkClips', (p) => {
    const noTr = removeTransition(p, { transitionId: 'transition_av_bv' });
    const u = unlinkClips(noTr.project, { clipId: 'clip_av' });
    return linkClips(u.project, { clipIds: ['clip_av', 'clip_aa'] });
  }],
  ['unlinkClips', (p) => {
    const noTr = removeTransition(p, { transitionId: 'transition_av_bv' });
    return unlinkClips(noTr.project, { clipId: 'clip_av' });
  }],
  ['setClipEnabled', (p) => setClipEnabled(p, { clipId: 'clip_cv', enabled: false })],
  ['setClipSpeed', (p) => setClipSpeed(p, { clipId: 'clip_cv', speed: 1.5 })],
  ['setClipVideo', (p) => setClipVideo(p, { clipId: 'clip_iv', patch: { rotation: 90, fit: 'cover' } })],
  ['setClipAudio', (p) => setClipAudio(p, { clipId: 'clip_aa', patch: { gain: 0.5, fadeIn: 0.2 } })],
  ['setEnvelope', (p) => setEnvelope(p, { clipId: 'clip_m', envelope: [{ time: 0, value: 0.6 }, { time: 12, value: 0.9 }] })],
  ['addEffect', (p) => addEffect(p, { clipId: 'clip_iv', type: 'blur', start: 0.5, end: 1.5, params: { radius: 3 } })],
  ['updateEffect', (p) => updateEffect(p, { clipId: 'clip_av', effectId: 'fx_blur', patch: { end: 2.5 } })],
  ['removeEffect', (p) => removeEffect(p, { clipId: 'clip_av', effectId: 'fx_blur' })],
  ['setTransition', (p) => setTransition(p, { trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv', duration: 1, type: 'dip_black' })],
  ['removeTransition', (p) => removeTransition(p, { transitionId: 'transition_av_bv' })],
  ['addRegion', (p) => addRegion(p, { name: 'Тест', color: '#FF8800', start: 0.5, end: 1.5 })],
  ['updateRegion', (p) => updateRegion(p, { regionId: 'region_intro', patch: { name: 'Интро' } })],
  ['removeRegion', (p) => removeRegion(p, { regionId: 'region_outro' })],
  ['setProjectSettings', (p) => setProjectSettings(p, { patch: { background: '#101014', canvas: { width: 1280, height: 720 } } })],
  ['setExportSettings', (p) => setExportSettings(p, { patch: { preset: 'mp4_h264_aac' } })],
];
checkEq(CHECKLIST.map(([n]) => n).sort(), [...CONTRACT_OPS, ...EXTRA_OPS].sort(), 'чек-лист покрывает все операции реестра');

for (const [name, run] of CHECKLIST) {
  const p = base();
  const before = JSON.stringify(p);
  const res = run(p);
  check(res && res.ok === true, `${name}: операция принята`);
  if (res && res.ok && res.project) {
    const v = validateProject(res.project);
    check(v.valid === true, `${name}: результат валиден (ID и ссылки согласованы)`);
  } else if (res && res.ok) {
    check(true, `${name}: результат валиден (ID и ссылки согласованы)`);
  } else if (res) {
    console.log(`      ошибки: ${JSON.stringify(res.errors)}`);
  }
  check(JSON.stringify(p) === before, `${name}: вход не мутирован`);
}

/* ═══ 3. Неизменность входа: глубокая заморозка ═══ */

console.log('— 3. Глубокая заморозка входа —');
{
  const frozen = deepFreeze(base());
  const before = JSON.stringify(frozen);
  let threw = false;
  try {
    for (const [name, run] of CHECKLIST) {
      const res = run(frozen);
      if (res && res.ok) validateProject(res.project);
    }
  } catch (e) {
    threw = true;
    console.log(`      исключение: ${e.message}`);
  }
  check(!threw, 'операции выполняются над замороженным входом без исключений');
  check(JSON.stringify(frozen) === before, 'замороженный вход байт-в-байт не изменился');
}

/* ═══ 4. Offline-клипы (п. 10.2: removeAsset/relinkAsset) ═══ */

console.log('— 4. Offline-клипы —');
{
  const p = base();
  const removed = removeAsset(p, { assetId: 'asset_video' });
  checkEq(removed.ok, true, 'removeAsset принят');
  const v1 = validateProject(removed.project);
  checkEq(v1.valid, true, 'проект с offline-клипами остаётся валидным');
  check(v1.warnings.some((w) => w.code === 'CLIP_OFFLINE'), 'клипы offline → предупреждение CLIP_OFFLINE');
  checkEq(removed.project.tracks[0].clips.map((c) => c.id), ['clip_av', 'clip_bv', 'clip_iv'], 'клипы сохранены после удаления ассета');
  checkEq(removed.project.tracks[0].clips[0].timelineStart, 0, 'геометрия offline-клипа сохранена');
  // relinkAsset восстанавливает описание под прежним ID (п. 6.5)
  const restored = relinkAsset(removed.project, {
    assetId: 'asset_video', kind: 'video', name: 'example.mp4',
    source: { type: 'host', path: 'https://media.local/example.mp4' }, duration: 120.5,
    streams: [
      { id: 'stream_video_0', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } },
      { id: 'stream_audio_1', index: 1, type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 },
    ],
  });
  checkEq(restored.ok, true, 'relinkAsset восстанавливает offline-ассет');
  const v2 = validateProject(restored.project);
  checkEq(v2.valid, true, 'проект после relink валиден');
  checkEq(v2.warnings.filter((w) => w.code === 'CLIP_OFFLINE').length, 0, 'после relink предупреждений offline нет');
  checkEq(restored.project.tracks[0].clips[0].streamId, 'stream_video_0', 'ссылки клипов не изменены (п. 6.5)');
  // relinkAsset уточняет источник, не трогая клипы и неизвестные данные
  const ext = extended();
  const patched = relinkAsset(ext, {
    assetId: 'asset_video',
    source: { type: 'local', path: 'E:/Media/example_v2.mp4' },
    streams: [
      { id: 'stream_video_0', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } },
      { id: 'stream_audio_1', index: 1, type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 },
    ],
  });
  checkEq(patched.ok, true, 'relinkAsset (уточнение источника) принят');
  checkEq(patched.project.assets[0].source.path, 'E:/Media/example_v2.mp4', 'источник заменён');
  checkEq(patched.project.assets[0].ext, { 'x-proxy': 'done' }, 'неизвестные данные ассета сохранены');
  checkEq(patched.project.tracks[0].clips[0].streamId, 'stream_video_0', 'ссылки клипов не изменены');
  // отклонение: relink ломает ссылки клипов
  const bad = relinkAsset(p, {
    assetId: 'asset_video',
    streams: [{ id: 'stream_other', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } }],
  });
  check(hasError(bad, 'CLIP_STREAM_REF'), 'relink, ломающий ссылки потоков клипов, отклонён');
}

/* ═══ 4а. Разрезание участника перехода (п. 14.3–14.5) ═══ */

console.log('— 4а. Разрезание и переходы —');
{
  // Разрез ВНЕ области перехода: переход следует за куском с перекрытием.
  const p = base();
  const res = splitClip(p, { clipId: 'clip_av', time: 2 });
  checkEq(res.ok, true, 'разрез участника перехода вне области перекрытия принят');
  if (res.ok) {
    const tr = res.project.transitions[0];
    const rightPiece = res.project.tracks[0].clips.find((c) => Math.abs(c.timelineStart - 2) < 1e-9);
    checkEq(tr.leftClipId, rightPiece.id, 'переход перенесён на кусок с перекрытием');
    checkEq(tr.duration, 1, 'длительность перехода сохранена');
    const v = validateProject(res.project);
    checkEq(v.valid, true, 'проект после разреза валиден');
  }
  // Разрез внутри области перехода [4,5) → отказ (п. 14.5).
  const bad = splitClip(base(), { clipId: 'clip_av', time: 4.5 });
  check(hasError(bad, 'TRANSITION_CONFLICT'), 'разрез внутри области перехода отклонён (п. 14.5)');
  // Связанная пара разрезается атомарно (п. 9.1).
  const pair = splitClip(base(), { clipId: 'clip_av', time: 2 });
  if (pair.ok) {
    checkEq(pair.splitInto.length, 2, 'разрез связанной пары даёт две пары кусков');
    checkEq(validateProject(pair.project).valid, true, 'связи пересозданы согласованно');
  }
}

/* ═══ 4б. Дорожки и переносы (TL-03, п. 8.1–8.4, 9.1) ═══ */

console.log('— 4б. Дорожки и переносы —');
{
  // addTrack: order уникален в пределах типа (п. 8.1).
  const add = addTrack(base(), { type: 'video', name: 'V3' });
  checkEq(add.ok, true, 'addTrack принят');
  if (add.ok) {
    const orders = add.project.tracks.filter((t) => t.type === 'video').map((t) => t.order);
    checkEq(new Set(orders).size, orders.length, 'order новой дорожки уникален в пределах типа');
    checkEq(validateProject(add.project).valid, true, 'проект с новой дорожкой валиден');
  }
  // removeTrack: клипы и связи удаляются атомарно (п. 8.1).
  const rm = removeTrack(base(), { trackId: 'track_a1' });
  checkEq(rm.ok, true, 'removeTrack принят');
  if (rm.ok) {
    checkEq(rm.project.links.map((l) => l.id), [], 'связи с клипами удалённой дорожки сняты атомарно');
    checkEq(rm.project.transitions.map((t) => t.id), ['transition_av_bv'], 'переходы на других дорожках сохранены');
    checkEq(validateProject(rm.project).valid, true, 'проект после удаления дорожки валиден');
  }
  // Блокировка (п. 8.4): изменение клипа заблокированной дорожки отклоняется.
  const lockedSrc = updateTrack(base(), { trackId: 'track_v2', patch: { locked: true } }).project;
  const fromLocked = moveClips(lockedSrc, { clipIds: ['clip_cv'], toStart: 9 });
  check(hasError(fromLocked, 'TRACK_LOCKED'), 'перемещение клипа с заблокированной дорожки отклонено (п. 8.4)');
  const toLocked = moveClips(lockedSrc, { clipIds: ['clip_iv'], toTrackId: 'track_v2' });
  check(hasError(toLocked, 'TRACK_LOCKED'), 'перенос на заблокированную дорожку отклонён (п. 8.4)');
  // Перенос между совместимыми дорожками (п. 8.2).
  const incompat = moveClips(base(), { clipIds: ['clip_av'], toTrackId: 'track_a1' });
  check(hasError(incompat, 'CLIP_TRACK_COMPAT'), 'видеоклип не переносится на аудиодорожку (п. 8.2)');
  const img = moveClips(base(), { clipIds: ['clip_iv'], toTrackId: 'track_v2' });
  checkEq(img.ok, true, 'изображение переносится на видеодорожку (п. 8.2)');
  if (img.ok) {
    const on = img.project.tracks.find((t) => t.clips.some((c) => c.id === 'clip_iv'));
    checkEq(on.id, 'track_v2', 'clip_iv сменил дорожку');
  }
  // Участника перехода нельзя перенести на другую дорожку (п. 14.3).
  const noCv = deleteClips(base(), { clipIds: ['clip_cv'] }).project;
  const trMove = moveClips(noCv, { clipIds: ['clip_av'], toTrackId: 'track_v2' });
  check(hasError(trMove, 'TRANSITION_CLIPS_TRACK'), 'участник перехода не переносится между дорожками (п. 14.3)');
  // Связь сохраняется при вертикальном переносе; партнёр догоняет по горизонтали (п. 9.1).
  const aligned = moveClips(trimClip(base(), { clipId: 'clip_m', edge: 'out', to: 2 }).project, { clipIds: ['clip_cv'], toStart: 0 });
  const linked = linkClips(aligned.project, { clipIds: ['clip_cv', 'clip_m'] });
  checkEq(linked.ok, true, 'linkClips выровненной пары принят (п. 9.1)');
  if (linked.ok) {
    const add2 = addTrack(linked.project, { type: 'video', name: 'V3' });
    const moved = moveClips(add2.project, { clipIds: ['clip_cv'], toTrackId: add2.trackId, delta: 5 });
    checkEq(moved.ok, true, 'перенос + сдвиг — одна операция');
    if (moved.ok) {
      const cv = moved.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_cv');
      const m = moved.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_m');
      checkEq(cv.timelineStart, 5, 'clip_cv перенесён и сдвинут');
      checkEq(m.timelineStart, 5, 'связанный партнёр сдвинулся согласованно — рассинхрона нет (п. 9.1)');
      checkEq(moved.project.links.some((l) => l.clipIds.includes('clip_cv') && l.clipIds.includes('clip_m')), true, 'связь не разрушена вертикальным переносом');
      // closeGap: закрытие разрыва догоняет связанного партнёра (п. 9.1).
      const closed = closeGap(moved.project, { trackId: 'track_a2', at: 2 });
      checkEq(closed.ok, true, 'closeGap принят');
      if (closed.ok) {
        const cv2 = closed.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_cv');
        const m2 = closed.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_m');
        checkEq(m2.timelineStart, 0, 'разрыв на дорожке закрыт');
        checkEq(cv2.timelineStart, 0, 'связанный партнёр закрылся согласованно — звук не рассинхронизирован (п. 9.1)');
        checkEq(validateProject(closed.project).valid, true, 'проект после закрытия разрыва валиден');
      }
    }
  }
  // Отказ атомарен: входной проект не изменяется.
  const input = base();
  const snap = JSON.stringify(input);
  moveClips(input, { clipIds: ['clip_av'], toTrackId: 'track_a1' });
  checkEq(JSON.stringify(input), snap, 'отклонённая операция не изменяет исходный проект');
}

/* ═══ 4в. Ripple и разрывы (TL-03b, п. 10.5, 10.7) ═══ */

console.log('— 4в. Ripple и разрывы —');
{
  // Ripple target при удалении участника перехода: закрывается только
  // освободившееся место; материал под переходным перекрытием учитывается (п. 8.3).
  const rt = deleteClips(base(), { clipIds: ['clip_av'], ripple: 'target' });
  checkEq(rt.ok, true, 'удаление участника перехода со сдвигом принято');
  if (rt.ok) {
    const bv = rt.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_bv');
    const iv = rt.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_iv');
    const m = rt.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_m');
    const cv = rt.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_cv');
    const ba = rt.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_ba');
    checkEq(bv.timelineStart, 0, 'клип после удалённого сдвинут на освободившийся пробел (0, а не остался на 4)');
    checkEq(iv.timelineStart, 4, 'последующие клипы сдвинуты на тот же пробел (4)');
    checkEq(Math.abs((iv.timelineStart - bv.timelineStart) - 4) < 1e-9, true, 'относительный промежуток между клипами сохранён');
    checkEq(m.timelineStart, 0, 'ripple target не трогает другие дорожки (музыка)');
    checkEq(cv.timelineStart, 1, 'ripple target не трогает другие дорожки (видео)');
    checkEq(ba.timelineStart, 0, 'связанный партнёр сдвинулся согласованно (п. 9.1)');
    checkEq(validateProject(rt.project).valid, true, 'проект после удаления со сдвигом валиден');
  }
  // Ripple all: интервалы удалённых клипов вырезаются со всех дорожек (п. 10.5).
  const ra = deleteClips(base(), { clipIds: ['clip_av'], ripple: 'all' });
  checkEq(ra.ok, true, 'удаление с междорожковым сжатием принято');
  if (ra.ok) {
    checkEq(ra.project.tracks.find((t) => t.id === 'track_v2').clips.length, 0, 'клип, целиком попавший в вырезаемый интервал, удалён (п. 10.5)');
    const m = ra.project.tracks.find((t) => t.id === 'track_a2').clips[0];
    checkEq(m.timelineStart, 0, 'клип, захватываемый интервалом, обрезан и сжат к нулю');
    checkEq(Math.abs((m.sourceOut - m.sourceIn) / (m.speed || 1) - 7) < 1e-9, true, 'длительность захваченного клипа уменьшена на ширину интервала (12→7)');
  }
  // Без Ripple разрывы остаются на месте.
  const rn = deleteClips(base(), { clipIds: ['clip_bv'], ripple: 'none' });
  checkEq(rn.ok, true, 'удаление с разрывом принято');
  if (rn.ok) {
    const iv = rn.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_iv');
    checkEq(iv.timelineStart, 8, 'без Ripple последующие клипы не сдвигаются');
  }
  // closeGap: позиция внутри клипа — не промежуток.
  const input = base();
  const snap = JSON.stringify(input);
  const ng = closeGap(input, { trackId: 'track_v2', at: 2 });
  check(hasError(ng, 'NOT_A_GAP'), 'закрытие «разрыва» внутри клипа отклонено (NOT_A_GAP)');
  checkEq(JSON.stringify(input), snap, 'отклонённое закрытие разрыва не изменяет исходный проект');
}

/* ═══ 4г. Регионы (TL-04, п. 11) ═══ */

console.log('— 4г. Регионы —');
{
  // addRegion: значения по умолчанию, regionId в результате (п. 11.1).
  const a = addRegion(base(), { start: 1, end: 3 });
  checkEq(a.ok, true, 'addRegion принят');
  if (a.ok) {
    const rg = a.project.regions.find((r) => r.id === a.regionId);
    checkEq(rg.name, 'Регион', 'имя по умолчанию');
    checkEq(rg.color, '#3B82F6', 'цвет по умолчанию');
    checkEq(validateProject(a.project).valid, true, 'проект с регионом валиден');
  }
  // Пересечение регионов разрешено (п. 11.2).
  const two = addRegion(base(), { start: 3, end: 9, name: 'Пересечение' });
  checkEq(two.ok, true, 'регион, пересекающийся с существующими, разрешён (п. 11.2)');
  if (two.ok) checkEq(two.project.regions.length, 3, 'оба исходных региона сохранены');
  // updateRegion: patch name/color/start/end; end <= start отклоняется.
  const upd = updateRegion(base(), { regionId: 'region_intro', patch: { name: 'Интро', color: '#22C55E', end: 7 } });
  checkEq(upd.ok, true, 'updateRegion patch принят');
  if (upd.ok) {
    const rg = upd.project.regions.find((r) => r.id === 'region_intro');
    checkEq([rg.name, rg.color, rg.end], ['Интро', '#22C55E', 7], 'поля региона обновлены');
  }
  const badEnd = updateRegion(base(), { regionId: 'region_intro', patch: { end: 1 } });
  check(hasError(badEnd, 'REGION_END'), 'граница end <= start отклонена (п. 11.2)');
  // removeRegion: материал не удаляется (п. 11.2).
  const rm = removeRegion(base(), { regionId: 'region_intro' });
  checkEq(rm.ok, true, 'removeRegion принят');
  if (rm.ok) {
    checkEq(rm.project.tracks.flatMap((t) => t.clips).length, 7, 'удаление региона не удаляет материал (п. 11.2)');
    checkEq(rm.project.regions.map((r) => r.id), ['region_outro'], 'регион удалён');
  }
  // П. 11.3: изменения отдельных дорожек не двигают регионы.
  const moved = moveClips(base(), { clipIds: ['clip_cv'], delta: 2 });
  checkEq(moved.ok, true, 'moveClips принят');
  if (moved.ok) {
    const rg = moved.project.regions.find((r) => r.id === 'region_intro');
    checkEq([rg.start, rg.end], [2, 6], 'регионы сохраняют абсолютное положение при монтаже дорожек (п. 11.3)');
  }
  // П. 11.3: глобальное вырезание преобразует границы регионов той же картой сдвига.
  const a2 = addRegion(base(), { start: 9, end: 10, name: 'Внутри вырезки' });
  const cut = deleteRange(a2.project, { start: 8.5, end: 10.5, ripple: 'all' });
  checkEq(cut.ok, true, 'глобальное вырезание диапазона принято');
  if (cut.ok) {
    const outro = cut.project.regions.find((r) => r.id === 'region_outro');
    checkEq([outro.start, outro.end], [8, 9], 'частично попавший регион сжат картой сдвига');
    checkEq(cut.project.regions.some((r) => r.name === 'Внутри вырезки'), false,
      'регион, полностью попавший в вырезанный участок, удалён в составе операции (п. 11.3)');
  }
  // Регион, созданный из временного выделения — путь R (п. 22).
  const fromRange = addRegion(base(), { start: 0, end: 4, name: 'Из выделения' });
  checkEq(fromRange.ok, true && fromRange.project.regions.some((r) => r.name === 'Из выделения'),
    'addRegion по start/end создаёт регион из диапазона (путь R, п. 22)');
}

/* ═══ 4д. Монтаж временного диапазона (TL-04, п. 10.5) ═══ */

console.log('— 4д. Монтаж диапазона —');
{
  // Вырезание с разрывом: материал удалён, разрывы остаются (п. 10.5).
  const none = deleteRange(base(), { start: 10, end: 11, ripple: 'none' });
  checkEq(none.ok, true, 'вырезание диапазона с разрывом принято');
  if (none.ok) {
    const iv = none.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_iv');
    const mClips = none.project.tracks.find((t) => t.id === 'track_a2').clips;
    checkEq([iv.timelineStart, Math.round((iv.sourceOut - iv.sourceIn) / (iv.speed || 1))], [8, 2], 'захваченный клип обрезан, позиция не изменилась');
    checkEq(mClips.length, 2, 'клип, разрезанный диапазоном, разорван на два (склейка — только явная, п. 10.5)');
    checkEq(mClips.map((c) => c.timelineStart), [0, 11], 'разрыв [10,11) сохранён без сдвига');
  }
  // Вырезание со сдвигом (target/all): разрыв закрывается сжатием.
  const target = deleteRange(base(), { start: 10, end: 11, ripple: 'target' });
  checkEq(target.ok, true, 'вырезание диапазона со сдвигом принято');
  if (target.ok) {
    const mClips = target.project.tracks.find((t) => t.id === 'track_a2').clips;
    checkEq(mClips.map((c) => c.timelineStart), [0, 10], 'разрыв закрыт сжатием на затронутой дорожке');
    const cv = target.project.tracks.find((t) => t.id === 'track_v2').clips[0];
    checkEq(cv.timelineStart, 1, 'незатронутая дорожка не двигается (ripple target)');
  }
  const all = deleteRange(base(), { start: 10, end: 11, ripple: 'all' });
  checkEq(all.ok, true, 'вырезание диапазона (ripple all) принят');
  if (all.ok) {
    const iv = all.project.tracks.flatMap((t) => t.clips).find((c) => c.id === 'clip_iv');
    checkEq(iv.timelineStart, 8, 'ripple all: клипы, начинающиеся раньше вырезки, сохраняют позицию');
    const mClips = all.project.tracks.find((t) => t.id === 'track_a2').clips;
    checkEq(mClips.map((c) => c.timelineStart), [0, 10], 'ripple all: сжатие после вырезки');
  }
  // Оставить только диапазон: вне диапазона удаляется, содержимое сдвигается к нулю.
  const keep = keepRange(base(), { start: 10, end: 11 });
  checkEq(keep.ok, true, 'keepRange принят');
  if (keep.ok) {
    checkEq(keep.project.tracks.flatMap((t) => t.clips).map((c) => c.timelineStart), [0, 0], 'содержимое диапазона сдвинуто к нулю');
    checkEq(keep.project.tracks.flatMap((t) => t.clips).length, 2, 'вне диапазона материал удалён');
    const outro = keep.project.regions.find((r) => r.id === 'region_outro');
    checkEq([outro.start, outro.end], [0, 1], 'границы региона преобразованы картой сдвига (п. 11.3)');
    checkEq(keep.project.regions.some((r) => r.id === 'region_intro'), false, 'регион вне диапазона удалён (п. 11.3)');
    checkEq(validateProject(keep.project).valid, true, 'проект после keepRange валиден');
  }
  // Ограничение v1: диапазон, режущий участника перехода, отклоняется атомарно.
  const input = base();
  const snap = JSON.stringify(input);
  const tr = keepRange(input, { start: 4, end: 7 });
  check(tr.ok !== true, 'keepRange через зону перехода отклонён (п. 14.5)');
  checkEq(JSON.stringify(input), snap, 'отклонённый keepRange не изменяет исходный проект');
}

/* ═══ 5. Сохранность неизвестных данных (п. 6.3) ═══ */

console.log('— 5. Неизвестные данные (п. 6.3) —');
{
  const p = extended();
  const roundTripped = loadProject(serializeProject(p)).project;
  checkEq(roundTripped['x-plugin-state'], { tool: 'demo', version: 3 }, 'неизвестное поле проекта переживает round-trip');
  checkEq(roundTripped.settings.ext, { 'x-canvas-grid': true }, 'неизвестное поле settings переживает round-trip');
  checkEq(roundTripped.tracks[0].clips[0].ext, { 'x-note': 'сомнительный переход' }, 'неизвестное поле клипа переживает round-trip');
  checkEq(roundTripped.tracks[3].clips[0].effects[1].ext, { 'x-params-raw': 'AAA' }, 'неизвестные данные эффекта переживают round-trip');
  // операция над другой сущностью не трогает неизвестные данные
  const res = updateTrack(p, { trackId: 'track_v2', patch: { name: 'Новое имя' } });
  checkEq(res.ok, true, 'updateTrack принят');
  checkEq(res.project['x-plugin-state'], { tool: 'demo', version: 3 }, 'операция сохранила неизвестное поле проекта');
  checkEq(res.project.tracks[0].clips[0].ext, { 'x-note': 'сомнительный переход' }, 'операция сохранила неизвестное поле клипа');
  // предупреждения расширенного проекта
  const v = validateProject(p);
  checkEq(v.valid, true, 'расширенный проект валиден');
  checkEq(v.warnings.filter((w) => w.code === 'EFFECT_TYPE_UNKNOWN').length, 2, 'неизвестные эффекты → ровно два предупреждения EFFECT_TYPE_UNKNOWN');
}

/* ═══ 6. Эталонные фикстуры ═══ */

console.log('— 6. Эталонные фикстуры —');
{
  const ref = base();
  const v = validateProject(ref);
  checkEq(v.valid, true, 'reference-project.vproj.json валиден');
  checkEq(v.errors.concat(v.warnings), [], 'эталонный проект без ошибок и предупреждений');
  checkEq(ref.links.length, 2, 'эталон содержит связанные пары');
  checkEq(ref.transitions.length, 1, 'эталон содержит переход');
  checkEq(ref.regions.length, 2, 'эталон содержит регионы');
  checkEq(ref.assets.map((a) => a.kind), ['video', 'audio', 'image'], 'эталон содержит все виды ассетов');
  const same = loadProject(fixtureText('reference-project.vproj.json')).project;
  checkEq(same, ref, 'фикстура детерминирована: повторная загрузка идентична');
  const clones = cloneProject(ref);
  checkEq(clones, ref, 'cloneProject даёт идентичную копию');
}

console.log(`\ncontract: ${total - failed} ok, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
