/**
 * VideoFlow — модель проекта (контракт, разделы 6–7; STAGE 02, CORE-01).
 * Создание проекта, константы, управляемая фабрика ID, фабрики сущностей,
 * сериализация/загрузка, явные миграции.
 * Только чистые функции: вход не мутируется, DOM и агент не используются.
 * Монтажные операции (раздел 10) появятся в CORE-02 и здесь не реализуются.
 */

import {
  projectDuration,
  clipTimelineDuration,
  clipTimelineEnd,
  EPS,
  MIN_CLIP_DURATION,
} from './time.js?v=vf20261226f';
import { validateProject } from './validate.js?v=vf20261226f';

/* ─── Константы модели ─── */

export const PROJECT_MODEL_VERSION = 1;
export const ASSET_KINDS = ['video', 'audio', 'image'];
export const SOURCE_TYPES = ['local', 'browser', 'host'];
export const TRACK_TYPES = ['video', 'audio'];
export const IMAGE_DEFAULT_DURATION = 5;
export const DEFAULT_EXPORT_PRESET = 'mp4_h264_aac';
export { EPS, MIN_CLIP_DURATION };

/* ─── Управляемая фабрика идентификаторов (п. 10.1) ─── */

let idCounter = 0;
let idGenerator = null;

/**
 * Подмена генератора ID — для детерминированных тестов и операций.
 * Передача null возвращает случайный штатный генератор.
 */
export function setIdGenerator(fn) {
  idGenerator = typeof fn === 'function' ? fn : null;
}

/** Контролируемая фабрика идентификаторов на границе приложения (п. 10.1). */
export function nextId(prefix) {
  if (idGenerator) return idGenerator(prefix);
  idCounter += 1;
  return `${prefix}_${idCounter}_${Math.random().toString(36).slice(2, 8)}`;
}

/* ─── Фабрики сущностей ─── */

function withExt(value) {
  return value && typeof value === 'object' ? value : {};
}

/** Поток исходного ассета (п. 6.5). video: width/height/frameRate; audio: sampleRate/channels. */
export function createStream(input = {}) {
  const type = input.type;
  if (type !== 'video' && type !== 'audio') {
    throw new Error(`createStream: type должен быть video|audio, получено «${type}»`);
  }
  const index = Number.isInteger(input.index) ? input.index : 0;
  const stream = {
    id: input.id || `stream_${type}_${index}`,
    index,
    type,
    ext: withExt(input.ext),
  };
  if (input.codec !== undefined) stream.codec = input.codec;
  if (type === 'video') {
    stream.width = input.width;
    stream.height = input.height;
    stream.frameRate = input.frameRate ? { ...input.frameRate } : { num: 30, den: 1 };
  } else {
    stream.sampleRate = input.sampleRate;
    stream.channels = input.channels;
  }
  return stream;
}

/**
 * Ассет — описание медиаисточника (п. 6.4).
 * fingerprint не заполняется вымышленными значениями: если источник не позволяет
 * его достоверно определить, поле остаётся неизвестным (отсутствует).
 */
export function createAsset(input = {}) {
  const kind = input.kind;
  if (!ASSET_KINDS.includes(kind)) {
    throw new Error(`createAsset: kind должен быть video|audio|image, получено «${kind}»`);
  }
  const sourceInput = input.source || {};
  const asset = {
    id: input.id || nextId('asset'),
    kind,
    name: input.name || '',
    source: {
      type: sourceInput.type || 'local',
      path: sourceInput.path != null ? sourceInput.path : null,
      ext: withExt(sourceInput.ext),
    },
    streams: (input.streams || []).map((s) => (s && typeof s === 'object' ? s : createStream(s))),
    metadata: input.metadata && typeof input.metadata === 'object' ? input.metadata : {},
    ext: withExt(input.ext),
  };
  if (input.duration !== undefined) asset.duration = input.duration;
  if (input.fingerprint !== undefined) asset.fingerprint = { ...input.fingerprint };
  return asset;
}

/** Дорожка (п. 8.1). order уникален в пределах типа; для video выше order — выше визуальный слой. */
export function createTrack(input = {}) {
  const type = input.type;
  if (!TRACK_TYPES.includes(type)) {
    throw new Error(`createTrack: type должен быть video|audio, получено «${type}»`);
  }
  const track = {
    id: input.id || nextId('track'),
    type,
    name: input.name || (type === 'video' ? 'Видео' : 'Аудио'),
    order: Number.isInteger(input.order) ? input.order : 0,
    enabled: input.enabled !== false,
    locked: input.locked === true,
    clips: input.clips ? [...input.clips] : [],
    ext: withExt(input.ext),
  };
  if (type === 'audio') {
    track.gain = typeof input.gain === 'number' ? input.gain : 1;
    track.muted = input.muted === true;
  }
  return track;
}

/**
 * Клип (п. 6.2, 6.6, 12, 13).
 * image: streamId null, sourceIn 0, sourceOut — длительность показа (по умолчанию 5 с), speed 1.
 */
export function createClip(input = {}) {
  const kind = input.kind;
  if (!['video', 'audio', 'image'].includes(kind)) {
    throw new Error(`createClip: kind должен быть video|audio|image, получено «${kind}»`);
  }
  const clip = {
    id: input.id || nextId('clip'),
    kind,
    assetId: input.assetId,
    streamId: kind === 'image' ? null : input.streamId,
    timelineStart: typeof input.timelineStart === 'number' ? input.timelineStart : 0,
    speed: 1,
    enabled: input.enabled !== false,
    effects: input.effects ? [...input.effects] : [],
    ext: withExt(input.ext),
  };
  if (kind === 'image') {
    clip.sourceIn = 0;
    clip.sourceOut = typeof input.sourceOut === 'number'
      ? input.sourceOut
      : (typeof input.duration === 'number' ? input.duration : IMAGE_DEFAULT_DURATION);
    clip.video = videoDefaults(input.video);
  } else {
    clip.sourceIn = typeof input.sourceIn === 'number' ? input.sourceIn : 0;
    clip.sourceOut = typeof input.sourceOut === 'number' ? input.sourceOut : 0;
    if (typeof input.speed === 'number' && input.speed > 0) clip.speed = input.speed;
    if (kind === 'video') {
      clip.video = videoDefaults(input.video);
    } else {
      clip.audio = audioDefaults(input.audio);
    }
  }
  return clip;
}

function videoDefaults(v) {
  const input = v && typeof v === 'object' ? v : {};
  return {
    fit: input.fit || 'contain',
    rotation: input.rotation != null ? input.rotation : 0,
    flipX: input.flipX === true,
    flipY: input.flipY === true,
    fadeIn: input.fadeIn ? { duration: input.fadeIn.duration || 0, color: input.fadeIn.color || '#000000' } : { duration: 0, color: '#000000' },
    fadeOut: input.fadeOut ? { duration: input.fadeOut.duration || 0, color: input.fadeOut.color || '#000000' } : { duration: 0, color: '#000000' },
    ext: withExt(input.ext),
  };
}

function audioDefaults(a) {
  const input = a && typeof a === 'object' ? a : {};
  return {
    gain: typeof input.gain === 'number' ? input.gain : 1,
    muted: input.muted === true,
    fadeIn: typeof input.fadeIn === 'number' ? input.fadeIn : 0,
    fadeOut: typeof input.fadeOut === 'number' ? input.fadeOut : 0,
    envelope: Array.isArray(input.envelope) ? [...input.envelope] : [],
    ext: withExt(input.ext),
  };
}

/* ─── Создание проекта ─── */

/** Новый пустой проект: V1 + A1, без демонстрационных данных (п. 8.1). */
export function createEmptyProject(name = 'Новый проект') {
  return {
    version: PROJECT_MODEL_VERSION,
    id: nextId('project'),
    name,
    settings: {
      canvas: { width: 1920, height: 1080 },
      frameRate: { num: 30, den: 1 },
      sampleRate: 48000,
      background: '#000000',
      ext: {},
    },
    assets: [],
    tracks: [
      createTrack({ type: 'video', name: 'Видео 1', order: 0 }),
      createTrack({ type: 'audio', name: 'Аудио 1', order: 0 }),
    ],
    links: [],
    transitions: [],
    regions: [],
    export: { preset: DEFAULT_EXPORT_PRESET, ext: {} },
    ext: {},
  };
}

export function cloneProject(project) {
  return typeof structuredClone === 'function'
    ? structuredClone(project)
    : JSON.parse(JSON.stringify(project));
}

/* ─── Нормализация, миграции, загрузка и сохранение ─── */

/**
 * Нормализация проекта без мутации входа:
 * — недостающие массивы получают пустое значение;
 * — неизвестные поля и ext сохраняются как есть (п. 6.3).
 * Проверка структуры выполняется отдельно (validateProject).
 */
export function normalizeProject(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Некорректное содержимое проекта');
  }
  if (raw.version !== PROJECT_MODEL_VERSION) {
    throw new Error(
      `Неподдерживаемая версия проекта: ${raw.version == null ? 'не указана' : raw.version}. Поддерживаемая версия: ${PROJECT_MODEL_VERSION}.`
    );
  }
  const project = cloneProject(raw);
  if (!Array.isArray(project.assets)) project.assets = [];
  if (!Array.isArray(project.links)) project.links = [];
  if (!Array.isArray(project.transitions)) project.transitions = [];
  if (!Array.isArray(project.regions)) project.regions = [];
  if (!Array.isArray(project.tracks)) project.tracks = [];
  for (const track of project.tracks) {
    if (track && typeof track === 'object' && !Array.isArray(track.clips)) track.clips = [];
  }
  if (!project.settings || typeof project.settings !== 'object') {
    throw new Error('В проекте отсутствуют settings');
  }
  return project;
}

/**
 * Реестр миграций: fromVersion → { to, migrate(raw) }.
 * Опубликованных старых версий нет (п. 6.1): ранняя демонстрационная реализация
 * не считается опубликованным форматом. Реестр готов к явным миграциям.
 */
export const MIGRATIONS = {};

/**
 * Явная миграция загруженных данных к текущей версии модели.
 * Более новая неподдерживаемая версия — явный отказ без перезаписи (п. 6.3).
 * Возвращает { ok, project, migrations } либо { ok: false, errors }.
 */
export function migrateProject(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: [{ code: 'PROJECT_SHAPE', path: '', message: 'проект должен быть объектом' }] };
  }
  const v = raw.version;
  if (v === PROJECT_MODEL_VERSION) {
    return { ok: true, project: raw, migrations: [] };
  }
  if (typeof v === 'number' && Number.isInteger(v) && v > PROJECT_MODEL_VERSION) {
    errors.push({
      code: 'VERSION_TOO_NEW',
      path: 'version',
      message: `проект создан в более новой версии модели (${v}); поддерживается ${PROJECT_MODEL_VERSION}. Проект не изменён.`,
    });
    return { ok: false, errors };
  }
  // Цепочка миграций с более старых поддерживаемых версий.
  let current = raw;
  const applied = [];
  let from = typeof v === 'number' && Number.isInteger(v) ? v : null;
  if (from == null) {
    errors.push({ code: 'VERSION_MISSING', path: 'version', message: 'поле version отсутствует или имеет неверный формат' });
    return { ok: false, errors };
  }
  while (from < PROJECT_MODEL_VERSION) {
    const step = MIGRATIONS[from];
    if (!step) {
      errors.push({ code: 'VERSION_UNSUPPORTED', path: 'version', message: `нет миграции с версии ${from} на ${PROJECT_MODEL_VERSION}` });
      return { ok: false, errors };
    }
    current = step.migrate(current);
    applied.push(`${from}→${step.to}`);
    from = step.to;
  }
  return { ok: true, project: current, migrations: applied };
}

/**
 * Разбор текста .vproj (UTF-8 JSON без бинарного наполнения, п. 6.1).
 * Возвращает { ok, project } либо { ok: false, errors }.
 */
export function parseProject(text) {
  try {
    const raw = JSON.parse(text);
    return { ok: true, project: raw };
  } catch (e) {
    return { ok: false, errors: [{ code: 'JSON_PARSE', path: '', message: `некорректный JSON: ${e.message}` }] };
  }
}

/**
 * Полная загрузка проекта: разбор → миграция → нормализация → валидация.
 * Возвращает { ok: true, project, migrations, warnings } либо { ok: false, errors }.
 * Неизвестные поля и ext сохраняются (п. 6.3).
 */
export function loadProject(text) {
  const parsed = parseProject(text);
  if (!parsed.ok) return parsed;
  const migrated = migrateProject(parsed.project);
  if (!migrated.ok) return migrated;
  const project = normalizeProject(migrated.project);
  const { valid, errors, warnings } = validateProject(project);
  if (!valid) return { ok: false, errors, warnings };
  return { ok: true, project, migrations: migrated.migrations, warnings };
}

/**
 * Сериализация проекта в текст .vproj. Вход не мутируется; исходные
 * (в том числе неизвестные) поля сохраняются как есть.
 */
export function serializeProject(project) {
  return JSON.stringify(project, null, 2);
}

/** Снимок длительности проекта через общий модуль времени. */
export { projectDuration, clipTimelineDuration, clipTimelineEnd };
