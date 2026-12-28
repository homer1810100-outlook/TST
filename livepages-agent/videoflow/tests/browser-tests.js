/**
 * tests/browser-tests.js — независимый раннер автотестов ядра (CORE-04, п. 4.3).
 *
 * Работает в двух средах без изменений:
 *  — браузер: tests/index.html под tools/serve.py:8080 (результат в DOM);
 *  — Node: node tests/browser-tests.js (результат в консоль, exitCode 1 при провале).
 *
 * Покрытие: константы и время, фабрики проекта, валидация, чек-лист операций
 * п. 10.2, история, монитор, эталонные фикстуры, неизменность входа.
 */

import {
  EPS, MIN_CLIP_DURATION,
  clipSourceDuration, clipTimelineDuration, clipTimelineEnd,
} from '../js/core/time.js?v=vf20261220g';
import {
  PROJECT_MODEL_VERSION,
  createEmptyProject, createAsset, createStream, createClip,
  cloneProject, loadProject, serializeProject,
} from '../js/core/project.js?v=vf20261220g';
import { validateProject } from '../js/core/validate.js?v=vf20261220g';
import {
  OPERATION_NAMES, appendClip, splitClip, deleteClips, moveClips,
  setClipSpeed, addRegion, removeAsset, relinkAsset,
} from '../js/core/operations.js?v=vf20261220g';
import { createHistory, applyOperation } from '../js/core/history.js?v=vf20261220g';
import { evaluateProject } from '../js/core/evaluate.js?v=vf20261220g';

const isBrowser = typeof document !== 'undefined';
const results = []; // { suite, name, ok, detail }

function check(suite, cond, name, detail) {
  results.push({ suite, name, ok: !!cond, detail: cond ? '' : (detail || '') });
  return !!cond;
}

function checkEq(suite, a, b, name) {
  const ja = JSON.stringify(a);
  const jb = JSON.stringify(b);
  const cut = (s) => (s && s.length > 100 ? `${s.slice(0, 97)}...` : s);
  return check(suite, ja === jb, name, `получено ${cut(ja)}, ожидалось ${cut(jb)}`);
}

async function loadFixtureText(name) {
  if (isBrowser) {
    const res = await fetch(`fixtures/${name}`);
    return res.text();
  }
  const { readFileSync } = await import('node:fs');
  return readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj);
    for (const v of Object.values(obj)) deepFreeze(v);
  }
  return obj;
}

function baseProject() {
  // Тот же контур, что в эталонной фикстуре, но собранный фабриками.
  const p = createEmptyProject('Автотесты');
  const asset = createAsset({
    id: 'asset_v', kind: 'video', name: 'test.mp4',
    source: { type: 'local', path: 'test.mp4' }, duration: 60,
    streams: [
      createStream({ id: 'stream_video_0', index: 0, type: 'video', width: 1280, height: 720, frameRate: { num: 30, den: 1 } }),
      createStream({ id: 'stream_audio_1', index: 1, type: 'audio', sampleRate: 48000, channels: 2 }),
    ],
  });
  p.assets = [asset];
  p.tracks[0].clips = [createClip({ id: 'clip_v', kind: 'video', assetId: 'asset_v', streamId: 'stream_video_0', timelineStart: 0, sourceIn: 0, sourceOut: 5 })];
  p.tracks[1].clips = [createClip({ id: 'clip_a', kind: 'audio', assetId: 'asset_v', streamId: 'stream_audio_1', timelineStart: 0, sourceIn: 0, sourceOut: 5 })];
  p.links = [{ id: 'link_1', clipIds: ['clip_v', 'clip_a'], ext: {} }];
  return p;
}

/* ─── Сюиты ─── */

function suiteConstants() {
  const s = 'Константы и время';
  checkEq(s, EPS, 0.000001, 'EPS = 0.000001');
  checkEq(s, MIN_CLIP_DURATION, 0.01, 'MIN_CLIP_DURATION = 0.01');
  checkEq(s, PROJECT_MODEL_VERSION, 1, 'версия модели проекта = 1');
  const c = { kind: 'video', timelineStart: 2, sourceIn: 10, sourceOut: 30, speed: 2 };
  checkEq(s, clipSourceDuration(c), 20, 'длительность выборки = sourceOut - sourceIn');
  checkEq(s, clipTimelineDuration(c), 10, 'длительность на таймлайне учитывает скорость');
  checkEq(s, clipTimelineEnd(c), 12, 'конец клипа');
}

function suiteProject() {
  const s = 'Фабрики проекта';
  const p = baseProject();
  const v = validateProject(p);
  check(s, v.valid === true, 'проект из фабрик валиден', JSON.stringify(v.errors));
  checkEq(s, p.tracks.length, 2, 'две дорожки по умолчанию');
  const frozen = deepFreeze(baseProject());
  const before = JSON.stringify(frozen);
  validateProject(frozen);
  cloneProject(frozen);
  checkEq(s, JSON.stringify(frozen), before, 'валидация и клонирование не мутируют вход');
}

function suiteValidate() {
  const s = 'Валидация';
  const bad = baseProject();
  bad.tracks[0].clips[0].streamId = 'stream_missing';
  const v1 = validateProject(bad);
  check(s, v1.valid === false && v1.errors.some((e) => e.code === 'CLIP_STREAM_REF'), 'битая ссылка на поток → ошибка');
  const offline = baseProject();
  offline.tracks[0].clips[0].assetId = 'asset_gone';
  const v2 = validateProject(offline);
  check(s, v2.valid === true && v2.warnings.some((w) => w.code === 'CLIP_OFFLINE'), 'offline-клип → предупреждение, не ошибка (п. 10.2)');
}

function suiteOperations() {
  const s = 'Операции (п. 10.2)';
  check(s, OPERATION_NAMES.length >= 36, 'реестр содержит все операции таблицы п. 10.2', `всего ${OPERATION_NAMES.length}`);
  const p = baseProject();
  const before = JSON.stringify(p);
  const appended = appendClip(p, { trackId: p.tracks[0].id, clip: { kind: 'video', assetId: 'asset_v', streamId: 'stream_video_0', sourceIn: 10, sourceOut: 12 } });
  check(s, appended.ok === true, 'appendClip принят');
  checkEq(s, JSON.stringify(p), before, 'appendClip не мутирует вход');
  const split = splitClip(p, { clipId: 'clip_v', time: 2 });
  check(s, split.ok === true && split.splitInto[0].length === 2, 'splitClip делит клип');
  const moved = moveClips(p, { clipIds: ['clip_v'], delta: 10 });
  check(s, moved.ok === true, 'moveClips сдвигает связанную пару');
  checkEq(s, moved.project.tracks[1].clips[0].timelineStart, 10, 'аудиопартнёр сдвинут согласованно (п. 9.1)');
  const deleted = deleteClips(p, { clipIds: ['clip_v'] });
  check(s, deleted.ok === true && deleted.project.tracks[1].clips.length === 0, 'deleteClips удаляет связанную пару');
  const sped = setClipSpeed(p, { clipId: 'clip_v', speed: 2 });
  check(s, sped.ok === true, 'setClipSpeed принят');
  const region = addRegion(p, { name: 'Маркер', start: 1, end: 3 });
  check(s, region.ok === true && region.project.regions.length === 1, 'addRegion добавляет регион');
  // Asset-операции и offline-модель
  const removed = removeAsset(p, { assetId: 'asset_v' });
  check(s, removed.ok === true && validateProject(removed.project).valid, 'removeAsset сохраняет клипы offline');
  const restored = relinkAsset(removed.project, {
    assetId: 'asset_v', kind: 'video', source: { type: 'local', path: 'test.mp4' }, duration: 60,
    streams: [
      { id: 'stream_video_0', index: 0, type: 'video', width: 1280, height: 720, frameRate: { num: 30, den: 1 } },
      { id: 'stream_audio_1', index: 1, type: 'audio', sampleRate: 48000, channels: 2 },
    ],
  });
  check(s, restored.ok === true && validateProject(restored.project).warnings.length === 0, 'relinkAsset восстанавливает offline-ассет');
}

function suiteHistory() {
  const s = 'История и монитор';
  const p = baseProject();
  const history = createHistory(p);
  check(s, history.canUndo === false && history.canRedo === false, 'новая история пуста');
  const r1 = applyOperation(history, p, 'addRegion', { name: 'X', start: 0, end: 1 });
  check(s, r1.ok && r1.changed === true, 'шаг истории применён');
  check(s, history.canUndo === true, 'шаг отменяем');
  checkEq(s, history.current().project.regions.length, 1, 'текущее состояние содержит регион');
  history.undo();
  checkEq(s, history.current().project.regions.length, 0, 'undo вернул исходное состояние');
  history.redo();
  checkEq(s, history.current().project.regions.length, 1, 'redo повторил шаг');
  const ev = evaluateProject(history.current().project, 1);
  check(s, ev && Array.isArray(ev.tracks) && ev.tracks.length === 2, 'монитор считает состояние в момент времени');
  check(s, ev.tracks[0].active.length === 1 && ev.tracks[0].active[0].clip.id === 'clip_v', 'активный клип найден');
  check(s, Array.isArray(ev.videoStack), 'videoStack рассчитан');
}

async function suiteFixtures() {
  const s = 'Эталонные фикстуры';
  const refText = await loadFixtureText('reference-project.vproj.json');
  const ref = loadProject(refText);
  check(s, ref.ok === true && validateProject(ref.project).valid, 'reference-project валиден');
  checkEq(s, validateProject(ref.project).errors.concat(validateProject(ref.project).warnings), [], 'эталон без ошибок и предупреждений');
  const extText = await loadFixtureText('extended-project.vproj.json');
  const ext = loadProject(extText);
  check(s, ext.ok === true && validateProject(ext.project).valid, 'extended-project валиден');
  check(s, ext.project['x-plugin-state'] !== undefined, 'неизвестные данные сохранены (п. 6.3)');
  const rt = loadProject(serializeProject(ref.project));
  check(s, rt.ok === true && JSON.stringify(rt.project) === JSON.stringify(ref.project), 'round-trip сериализации идентичен');
}

/* ─── Запуск ─── */

async function main() {
  suiteConstants();
  suiteProject();
  suiteValidate();
  suiteOperations();
  suiteHistory();
  await suiteFixtures();

  const failed = results.filter((r) => !r.ok);
  const summary = `${results.length - failed.length} ok, ${failed.length} failed`;

  if (isBrowser) {
    const box = document.getElementById('vf-tests-results');
    const el = document.getElementById('vf-tests-summary');
    let suite = '';
    let list = null;
    for (const r of results) {
      if (r.suite !== suite) {
        suite = r.suite;
        const head = document.createElement('div');
        head.className = 'vf-tests-suite';
        head.textContent = suite;
        box.appendChild(head);
        list = document.createElement('ul');
        list.className = 'vf-tests-list';
        box.appendChild(list);
      }
      const li = document.createElement('li');
      li.textContent = r.ok ? r.name : `${r.name} — ${r.detail}`;
      if (!r.ok) li.className = 'vf-tests-failed';
      list.appendChild(li);
    }
    el.textContent = `Итого: ${summary}`;
    el.classList.add(failed.length ? 'vf-tests-fail' : 'vf-tests-pass');
  } else {
    for (const r of results) {
      if (!r.ok) console.log(`FAIL ${r.suite}: ${r.name} — ${r.detail}`);
    }
    console.log(`browser-tests: ${summary}`);
    if (failed.length > 0) process.exitCode = 1;
  }
}

main();
