/**
 * Генератор эталонных фикстур tests/fixtures/*.vproj.json (CORE-04, п. 4.3).
 * Запуск из корня репозитория: node tests/fixtures/build-fixtures.mjs
 * Фикстуры детерминированы: явные ID, никакой случайности.
 */
import { writeFileSync } from 'node:fs';
import {
  createAsset, createStream, createClip, createTrack, createEmptyProject,
} from '../../js/core/project.js?v=build';
import { validateProject } from '../../js/core/validate.js?v=build';

const V = { id: 'stream_video_0', index: 0, type: 'video', codec: 'h264', width: 1920, height: 1080, frameRate: { num: 30, den: 1 } };
const A = { id: 'stream_audio_1', index: 1, type: 'audio', codec: 'aac', sampleRate: 48000, channels: 2 };

/* ── 1. Эталонный проект: полностью валиден, без предупреждений ── */
function buildReference() {
  const p = createEmptyProject('Эталонный проект');
  p.id = 'project_reference';
  p.assets = [
    createAsset({
      id: 'asset_video', kind: 'video', name: 'example.mp4',
      source: { type: 'local', path: 'C:/Media/example.mp4' }, duration: 120.5,
      streams: [createStream(V), createStream(A)],
    }),
    createAsset({
      id: 'asset_music', kind: 'audio', name: 'music.mp3',
      source: { type: 'local', path: 'C:/Media/music.mp3' }, duration: 30,
      streams: [createStream({ id: 'stream_audio_0', index: 0, type: 'audio', codec: 'mp3', sampleRate: 44100, channels: 2 })],
    }),
    createAsset({
      id: 'asset_image', kind: 'image', name: 'title.png',
      source: { type: 'local', path: 'C:/Media/title.png' }, duration: 0,
      streams: null,
    }),
  ];
  const v1 = createTrack({ id: 'track_v1', type: 'video', name: 'V1', order: 0, locked: false, muted: false, volume: 1 });
  const v2 = createTrack({ id: 'track_v2', type: 'video', name: 'V2', order: 1, locked: false, muted: false, volume: 1 });
  const a1 = createTrack({ id: 'track_a1', type: 'audio', name: 'A1', order: 0, locked: false, muted: false, volume: 1 });
  const a2 = createTrack({ id: 'track_a2', type: 'audio', name: 'A2', order: 1, locked: false, muted: false, volume: 0.8 });
  // V1: A[0,5) + B[4,7) с переходом (перекрытие ровно 1 с), затем изображение [8,11)
  const av = createClip({ id: 'clip_av', kind: 'video', assetId: 'asset_video', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 5, sourceOut: 10 });
  const bv = createClip({ id: 'clip_bv', kind: 'video', assetId: 'asset_video', streamId: 'stream_video_0', timelineStart: 4, sourceIn: 30, sourceOut: 33, video: { fadeIn: { duration: 0.5, color: '#000000' } } });
  const iv = createClip({ id: 'clip_iv', kind: 'image', assetId: 'asset_image', timelineStart: 8, sourceOut: 3, video: { fit: 'cover' } });
  v1.clips = [av, bv, iv];
  // V2: врезка C[1,3)
  const cv = createClip({ id: 'clip_cv', kind: 'video', assetId: 'asset_video', streamId: 'stream_video_0', timelineStart: 1, sourceIn: 60, sourceOut: 62, video: { rotation: 0 } });
  v2.clips = [cv];
  // A1: связанная пара к A и B
  const aa = createClip({ id: 'clip_aa', kind: 'audio', assetId: 'asset_video', streamId: 'stream_audio_1', timelineStart: 0, sourceIn: 5, sourceOut: 10 });
  const ba = createClip({ id: 'clip_ba', kind: 'audio', assetId: 'asset_video', streamId: 'stream_audio_1', timelineStart: 4, sourceIn: 30, sourceOut: 33, audio: { gain: 0.9, fadeOut: 1 } });
  a1.clips = [aa, ba];
  // A2: музыка с огибающей
  const m = createClip({
    id: 'clip_m', kind: 'audio', assetId: 'asset_music', streamId: 'stream_audio_0',
    timelineStart: 0, sourceIn: 0, sourceOut: 12,
    audio: { gain: 0.8, fadeIn: 0.5, envelope: [{ time: 0, value: 0.5 }, { time: 5, value: 1 }, { time: 12, value: 0.8 }] },
  });
  a2.clips = [m];
  p.tracks = [v1, v2, a1, a2];
  p.links = [
    { id: 'link_av_aa', clipIds: ['clip_av', 'clip_aa'], ext: {} },
    { id: 'link_bv_ba', clipIds: ['clip_bv', 'clip_ba'], ext: {} },
  ];
  p.transitions = [{
    id: 'transition_av_bv', trackId: 'track_v1', leftClipId: 'clip_av', rightClipId: 'clip_bv',
    type: 'dissolve', duration: 1, direction: 'left', audioCrossfade: true, ext: {},
  }];
  p.regions = [
    { id: 'region_intro', name: 'Вступление', color: '#3B82F6', start: 2, end: 6, ext: {} },
    { id: 'region_outro', name: 'Финал', color: '#22C55E', start: 8, end: 11, ext: {} },
  ];
  p.settings = { ...p.settings, autosaveIntervalMs: 15000 };
  p.export = { preset: 'webm_vp9_opus', ext: {} };
  // эффект на клипе A: поддерживаемый blur (п. 13.4)
  av.effects = [{ id: 'fx_blur', type: 'blur', version: 1, enabled: true, start: 1, end: 3, params: { radius: 5 }, ext: {} }];
  return p;
}

/* ── 2. Расширенный проект: неизвестные данные + предупреждения ── */
function buildExtended() {
  const p = buildReference();
  p.id = 'project_extended';
  p.name = 'Расширенный проект';
  // неизвестные поля верхнего уровня и сущностей (п. 6.3 — сохраняются)
  p['x-plugin-state'] = { tool: 'demo', version: 3 };
  p.settings.ext = { 'x-canvas-grid': true };
  p.tracks[0].ext = { 'x-track-marker': 'A' };
  p.tracks[0].clips[0].ext = { 'x-note': 'сомнительный переход' };
  p.tracks[0].clips[0].video.ext = { 'x-lut': 'warm' };
  p.assets[0].ext = { 'x-proxy': 'done' };
  // неизвестные типы эффектов → предупреждения EFFECT_TYPE_UNKNOWN, но валидно
  p.tracks[3].clips[0].effects.push(
    { id: 'fx_volume', type: 'std.volume', version: 1, enabled: true, start: 2, end: 4, params: { gain: -3 }, ext: {} },
    { id: 'fx_unknown', type: 'un:grain', version: 2, enabled: true, start: 0, end: 2, params: { amount: 0.4 }, ext: { 'x-params-raw': 'AAA' } },
  );
  return p;
}

for (const [name, project, strict] of [
  ['reference-project', buildReference(), true],
  ['extended-project', buildExtended(), false],
]) {
  const res = validateProject(project);
  console.log(`${name}: valid=${res.valid}, errors=[${res.errors.map((e) => e.code)}], warnings=[${res.warnings.map((w) => w.code)}]`);
  if (!res.valid || (strict && res.warnings.length > 0)) {
    console.log(JSON.stringify(res.errors, null, 2));
    process.exit(1);
  }
  writeFileSync(new URL(`./${name}.vproj.json`, import.meta.url), JSON.stringify(project, null, 2) + '\n');
  console.log(`записан tests/fixtures/${name}.vproj.json`);
}
