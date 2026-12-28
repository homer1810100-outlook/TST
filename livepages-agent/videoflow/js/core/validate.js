/**
 * VideoFlow — валидация модели проекта (контракт, разделы 6–15; STAGE 02, CORE-01).
 * Только чистые функции: вход не мутируется, DOM и агент не используются.
 * Результат — структурированные ошибки и предупреждения:
 * — ошибка: проект структурно не соответствует модели v1;
 * — предупреждение: данные сохраняемы и неопасны, но не считаются поддержанными
 *   (неизвестные типы эффектов и переходов, п. 13.4).
 */

import { EPS, MIN_CLIP_DURATION, clipTimelineDuration, clipTimelineEnd } from './time.js?v=vf20261226f';

const ASSET_KINDS = new Set(['video', 'audio', 'image']);
const SOURCE_TYPES = new Set(['local', 'browser', 'host']);
const STREAM_TYPES = new Set(['video', 'audio']);
const TRACK_TYPES = new Set(['video', 'audio']);
const CLIP_KINDS = new Set(['video', 'audio', 'image']);
const TRANSITION_TYPES = new Set(['dissolve', 'dip_black', 'dip_white', 'wipe', 'slide']);
const VIDEO_FITS = new Set(['contain', 'cover']);
const ROTATIONS = new Set([0, 90, 180, 270]);
const FADE_COLORS = new Set(['#000000', '#ffffff']);

export const SPEED_MIN = 0.25;
export const SPEED_MAX = 8;
export const GAIN_MIN = 0;
export const GAIN_MAX = 2;

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isInt = (v) => Number.isInteger(v);
const isStr = (v) => typeof v === 'string';
const isBool = (v) => typeof v === 'boolean';

function err(errors, code, path, message) {
  errors.push({ code, path, message });
}
function warn(warnings, code, path, message) {
  warnings.push({ code, path, message });
}

function checkExt(obj, path, warnings) {
  if (obj && typeof obj === 'object' && obj.ext !== undefined && (typeof obj.ext !== 'object' || obj.ext === null || Array.isArray(obj.ext))) {
    warn(warnings, 'EXT_SHAPE', `${path}.ext`, 'ext должен быть объектом; содержимое сохраняется как есть');
  }
}

/* ─── Уникальность идентификаторов ─── */

function collectId(map, id, path, errors) {
  if (!isStr(id) || id.length === 0) {
    err(errors, 'ID_INVALID', path, 'идентификатор должен быть непустой строкой');
    return;
  }
  if (map.has(id)) {
    err(errors, 'ID_DUPLICATE', path, `дубликат идентификатора «${id}» (первое вхождение: ${map.get(id)})`);
    return;
  }
  map.set(id, path);
}

/* ─── Настройки проекта ─── */

function validateSettings(settings, errors, warnings) {
  const p = 'settings';
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    err(errors, 'SETTINGS_MISSING', p, 'в проекте отсутствуют settings');
    return;
  }
  const canvas = settings.canvas;
  if (!canvas || !isInt(canvas.width) || canvas.width <= 0 || !isInt(canvas.height) || canvas.height <= 0) {
    err(errors, 'CANVAS_SIZE', `${p}.canvas`, 'width/height — положительные целые числа');
  }
  const fr = settings.frameRate;
  if (!fr || !isInt(fr.num) || fr.num <= 0 || !isInt(fr.den) || fr.den <= 0) {
    err(errors, 'FRAMERATE', `${p}.frameRate`, 'num/den — положительные целые числа');
  }
  if (!isNum(settings.sampleRate) || settings.sampleRate <= 0) {
    err(errors, 'SAMPLE_RATE', `${p}.sampleRate`, 'sampleRate — положительное число');
  }
  if (!isStr(settings.background)) {
    err(errors, 'BACKGROUND', `${p}.background`, 'background — строка цвета');
  }
  checkExt(settings, p, warnings);
}

/* ─── Ассеты и потоки ─── */

function validateAssetStreams(streams, assetPath, errors, warnings) {
  const seenIndex = new Map();
  streams.forEach((st, i) => {
    const sp = `${assetPath}.streams[${i}]`;
    if (!st || typeof st !== 'object' || Array.isArray(st)) {
      err(errors, 'STREAM_SHAPE', sp, 'поток должен быть объектом');
      return;
    }
    if (!STREAM_TYPES.has(st.type)) {
      err(errors, 'STREAM_TYPE', `${sp}.type`, `type должен быть video|audio, получено «${st.type}»`);
      return;
    }
    if (!isInt(st.index) || st.index < 0) {
      err(errors, 'STREAM_INDEX', `${sp}.index`, 'index — целое неотрицательное');
    } else if (seenIndex.has(st.index)) {
      err(errors, 'STREAM_INDEX_DUPLICATE', `${sp}.index`, `индекс ${st.index} уже занят потоком ${seenIndex.get(st.index)}`);
    } else {
      seenIndex.set(st.index, sp);
    }
    if (st.type === 'video') {
      if (!isInt(st.width) || st.width <= 0 || !isInt(st.height) || st.height <= 0) {
        err(errors, 'STREAM_VIDEO_SIZE', sp, 'видеопоток: width/height — положительные целые');
      }
      const fr = st.frameRate;
      if (!fr || !isInt(fr.num) || fr.num <= 0 || !isInt(fr.den) || fr.den <= 0) {
        err(errors, 'STREAM_FRAMERATE', sp, 'видеопоток: frameRate.num/den — положительные целые');
      }
    } else {
      if (!isNum(st.sampleRate) || st.sampleRate <= 0) {
        err(errors, 'STREAM_SAMPLE_RATE', sp, 'аудиопоток: sampleRate — положительное число');
      }
      if (!isInt(st.channels) || st.channels <= 0) {
        err(errors, 'STREAM_CHANNELS', sp, 'аудиопоток: channels — положительное целое');
      }
    }
    checkExt(st, sp, warnings);
  });
}

function validateAssets(assets, idMap, errors, warnings) {
  const byId = new Map();
  assets.forEach((asset, i) => {
    const ap = `assets[${i}]`;
    if (!asset || typeof asset !== 'object' || Array.isArray(asset)) {
      err(errors, 'ASSET_SHAPE', ap, 'ассет должен быть объектом');
      return;
    }
    collectId(idMap, asset.id, `${ap}.id`, errors);
    byId.set(asset.id, asset);
    if (!ASSET_KINDS.has(asset.kind)) {
      err(errors, 'ASSET_KIND', `${ap}.kind`, `kind должен быть video|audio|image, получено «${asset.kind}»`);
    }
    const source = asset.source;
    if (!source || typeof source !== 'object' || Array.isArray(source)) {
      err(errors, 'ASSET_SOURCE', `${ap}.source`, 'source отсутствует или имеет неверную форму');
    } else {
      if (!SOURCE_TYPES.has(source.type)) {
        err(errors, 'SOURCE_TYPE', `${ap}.source.type`, `type должен быть local|browser|host, получено «${source.type}»`);
      }
      if (source.path != null && !isStr(source.path)) {
        err(errors, 'SOURCE_PATH', `${ap}.source.path`, 'path — строка или null');
      }
      checkExt(source, `${ap}.source`, warnings);
    }
    if (asset.duration != null && (!isNum(asset.duration) || asset.duration < 0)) {
      err(errors, 'ASSET_DURATION', `${ap}.duration`, 'duration — неотрицательное число или отсутствует');
    }
    const fp = asset.fingerprint;
    if (fp != null) {
      if (typeof fp !== 'object' || Array.isArray(fp)) {
        err(errors, 'FINGERPRINT_SHAPE', `${ap}.fingerprint`, 'fingerprint — объект {size, mtime}');
      } else {
        if (fp.size != null && (!isNum(fp.size) || fp.size < 0)) err(errors, 'FINGERPRINT_SIZE', `${ap}.fingerprint.size`, 'size — неотрицательное число');
        if (fp.mtime != null && !isNum(fp.mtime)) err(errors, 'FINGERPRINT_MTIME', `${ap}.fingerprint.mtime`, 'mtime — число (мс Unix UTC)');
      }
    }
    const streams = asset.streams;
    if (!Array.isArray(streams)) {
      err(errors, 'ASSET_STREAMS', `${ap}.streams`, 'streams — массив');
    } else {
      validateAssetStreams(streams, ap, errors, warnings);
      for (const st of streams) {
        if (st && typeof st === 'object') collectId(idMap, st.id, `${ap}.streams[].id`, errors);
      }
    }
    checkExt(asset, ap, warnings);
  });
  return byId;
}

/* ─── Клипы ─── */

function validateEnvelope(envelope, path, errors) {
  if (!Array.isArray(envelope)) {
    err(errors, 'ENVELOPE_SHAPE', path, 'envelope — массив точек {time, value}');
    return;
  }
  let prevTime = -Infinity;
  envelope.forEach((pt, i) => {
    const pp = `${path}[${i}]`;
    if (!pt || typeof pt !== 'object') {
      err(errors, 'ENVELOPE_POINT', pp, 'точка огибающей — объект {time, value}');
      return;
    }
    if (!isNum(pt.time) || pt.time < 0) {
      err(errors, 'ENVELOPE_TIME', `${pp}.time`, 'time — неотрицательное число (локальное время клипа)');
    } else if (pt.time <= prevTime + EPS) {
      err(errors, 'ENVELOPE_ORDER', `${pp}.time`, 'точки отсортированы, повторяющееся время запрещено');
    } else {
      prevTime = pt.time;
    }
    if (!isNum(pt.value) || pt.value < GAIN_MIN - EPS || pt.value > GAIN_MAX + EPS) {
      err(errors, 'ENVELOPE_VALUE', `${pp}.value`, `value — число в диапазоне ${GAIN_MIN}..${GAIN_MAX}`);
    }
  });
}

function validateEffects(effects, clipPath, clipDuration, errors, warnings, idMap) {
  if (!Array.isArray(effects)) {
    err(errors, 'EFFECTS_SHAPE', `${clipPath}.effects`, 'effects — массив');
    return;
  }
  effects.forEach((fx, i) => {
    const fp = `${clipPath}.effects[${i}]`;
    if (!fx || typeof fx !== 'object' || Array.isArray(fx)) {
      err(errors, 'EFFECT_SHAPE', fp, 'эффект должен быть объектом');
      return;
    }
    collectId(idMap, fx.id, `${fp}.id`, errors);
    if (!isStr(fx.type)) {
      err(errors, 'EFFECT_TYPE', `${fp}.type`, 'type — строка');
    } else if (fx.type !== 'blur') {
      // П. 13.4: неизвестный эффект сохраняется, но не считается поддержанным.
      warn(warnings, 'EFFECT_TYPE_UNKNOWN', `${fp}.type`, `неизвестный тип эффекта «${fx.type}» — сохранён, но не поддерживается`);
    }
    if (!isBool(fx.enabled)) err(errors, 'EFFECT_ENABLED', `${fp}.enabled`, 'enabled — boolean');
    if (!isNum(fx.start) || fx.start < 0 || !isNum(fx.end) || fx.end <= fx.start) {
      err(errors, 'EFFECT_INTERVAL', fp, 'интервал: start >= 0, end > start (локальное время клипа)');
    } else if (fx.end > clipDuration + EPS) {
      err(errors, 'EFFECT_INTERVAL_RANGE', fp, 'интервал эффекта выходит за пределы длительности клипа');
    }
    if (fx.type === 'blur' && fx.params && typeof fx.params === 'object') {
      const params = fx.params;
      if (params.radius != null && (!isNum(params.radius) || params.radius < 0 || params.radius > 100)) {
        err(errors, 'BLUR_RADIUS', `${fp}.params.radius`, 'radius — 0..100');
      }
      const rect = params.rect;
      if (rect != null && rect !== null) {
        if (typeof rect !== 'object') {
          err(errors, 'BLUR_RECT', `${fp}.params.rect`, 'rect — null или нормализованный прямоугольник');
        } else {
          const { x, y, width, height } = rect;
          const ok = isNum(x) && isNum(y) && isNum(width) && isNum(height)
            && x >= -EPS && y >= -EPS && width > 0 && height > 0
            && x + width <= 1 + EPS && y + height <= 1 + EPS;
          if (!ok) err(errors, 'BLUR_RECT', `${fp}.params.rect`, 'прямоугольник должен находиться внутри холста (0..1)');
        }
      }
    }
    checkExt(fx, fp, warnings);
  });
}

function validateClip(clip, track, path, errors, warnings, idMap, assetsById) {
  if (!clip || typeof clip !== 'object' || Array.isArray(clip)) {
    err(errors, 'CLIP_SHAPE', path, 'клип должен быть объектом');
    return;
  }
  collectId(idMap, clip.id, `${path}.id`, errors);

  // Совместимость клипа и дорожки (п. 8.2).
  const expectedTrack = clip.kind === 'audio' ? 'audio' : 'video';
  if (!CLIP_KINDS.has(clip.kind)) {
    err(errors, 'CLIP_KIND', `${path}.kind`, `kind должен быть video|audio|image, получено «${clip.kind}»`);
    return;
  }
  if (track.type !== expectedTrack) {
    err(errors, 'CLIP_TRACK_COMPAT', `${path}.kind`, `клип «${clip.kind}» несовместим с дорожкой типа «${track.type}»`);
  }

  // Ссылки на ассет и поток. Отсутствующий ассет — клип offline: removeAsset
  // сохраняет клипы offline (п. 10.2), геометрия остаётся валидной.
  const asset = assetsById.get(clip.assetId);
  if (!asset) {
    warn(warnings, 'CLIP_OFFLINE', `${path}.assetId`, `клип offline: ассет «${clip.assetId}» не найден; relinkAsset восстановит ссылку (п. 10.2)`);
  }
  if (clip.kind === 'image') {
    if (asset && asset.kind !== 'image') err(errors, 'CLIP_ASSET_KIND', `${path}.assetId`, 'клип image ссылается на ассет вида image');
    if (clip.streamId != null) err(errors, 'IMAGE_STREAM_ID', `${path}.streamId`, 'у клипа изображения streamId: null (п. 6.6)');
    if (!isNum(clip.sourceIn) || clip.sourceIn !== 0) err(errors, 'IMAGE_SOURCE_IN', `${path}.sourceIn`, 'у клипа изображения sourceIn: 0 (п. 6.6)');
    if (!isNum(clip.speed) || clip.speed !== 1) err(errors, 'IMAGE_SPEED', `${path}.speed`, 'у клипа изображения speed: 1 (п. 6.6)');
    if (!isNum(clip.sourceOut) || clip.sourceOut < MIN_CLIP_DURATION - EPS) {
      err(errors, 'IMAGE_DURATION', `${path}.sourceOut`, `sourceOut задаёт длительность показа (>= ${MIN_CLIP_DURATION} с)`);
    }
  } else {
    if (asset) {
      const stream = Array.isArray(asset.streams) ? asset.streams.find((s) => s && s.id === clip.streamId) : null;
      if (!stream) {
        err(errors, 'CLIP_STREAM_REF', `${path}.streamId`, `поток «${clip.streamId}» не найден в ассете «${clip.assetId}»`);
      } else {
        const want = clip.kind === 'audio' ? 'audio' : 'video';
        if (stream.type !== want) err(errors, 'CLIP_STREAM_TYPE', `${path}.streamId`, `клип «${clip.kind}» ссылается на поток типа «${stream.type}»`);
      }
    }
    if (!isNum(clip.sourceIn) || clip.sourceIn < 0) err(errors, 'CLIP_SOURCE_IN', `${path}.sourceIn`, 'sourceIn — неотрицательное число');
    if (!isNum(clip.sourceOut)) err(errors, 'CLIP_SOURCE_OUT', `${path}.sourceOut`, 'sourceOut — число');
    if (isNum(clip.sourceIn) && isNum(clip.sourceOut) && clip.sourceOut <= clip.sourceIn) {
      err(errors, 'CLIP_SOURCE_RANGE', `${path}.sourceOut`, 'sourceOut > sourceIn');
    }
    if (!isNum(clip.speed) || clip.speed < SPEED_MIN - EPS || clip.speed > SPEED_MAX + EPS) {
      err(errors, 'CLIP_SPEED', `${path}.speed`, `speed — в рабочем диапазоне v1: ${SPEED_MIN}..${SPEED_MAX} (п. 13.2)`);
    }
  }

  if (!isNum(clip.timelineStart) || clip.timelineStart < 0) {
    err(errors, 'CLIP_TIMELINE_START', `${path}.timelineStart`, 'timelineStart — неотрицательное число');
    return;
  }
  const duration = clipTimelineDuration(clip);
  if (duration < MIN_CLIP_DURATION - EPS) {
    err(errors, 'CLIP_MIN_DURATION', `${path}`, `длительность клипа меньше минимальной (${MIN_CLIP_DURATION} с)`);
  }
  if (!isBool(clip.enabled)) err(errors, 'CLIP_ENABLED', `${path}.enabled`, 'enabled — boolean');

  // Видеопараметры (п. 13.1).
  if (clip.kind === 'video' || clip.kind === 'image') {
    const v = clip.video;
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
      err(errors, 'CLIP_VIDEO_BLOCK', `${path}.video`, 'видеоклип содержит блок video');
    } else {
      if (!VIDEO_FITS.has(v.fit)) err(errors, 'VIDEO_FIT', `${path}.video.fit`, `fit — contain|cover, получено «${v.fit}»`);
      if (!ROTATIONS.has(v.rotation)) err(errors, 'VIDEO_ROTATION', `${path}.video.rotation`, 'rotation — 0|90|180|270');
      if (!isBool(v.flipX) || !isBool(v.flipY)) err(errors, 'VIDEO_FLIP', `${path}.video`, 'flipX/flipY — boolean');
      for (const side of ['fadeIn', 'fadeOut']) {
        const f = v[side];
        if (!f || typeof f !== 'object' || !isNum(f.duration) || f.duration < 0) {
          err(errors, 'FADE_SHAPE', `${path}.video.${side}`, 'fade — {duration >= 0, color}');
        } else {
          if (!isStr(f.color) || !FADE_COLORS.has(f.color.toLowerCase())) {
            err(errors, 'FADE_COLOR', `${path}.video.${side}.color`, 'поддерживаются чёрный и белый (п. 15)');
          }
        }
      }
      const sum = (v.fadeIn?.duration || 0) + (v.fadeOut?.duration || 0);
      if (sum > duration + EPS) {
        err(errors, 'FADE_SUM', `${path}.video`, 'сумма Fade In и Fade Out не превышает длительность клипа (п. 15)');
      }
      checkExt(v, `${path}.video`, warnings);
    }
  }

  // Аудиопараметры (п. 12).
  if (clip.kind === 'audio') {
    const a = clip.audio;
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      err(errors, 'CLIP_AUDIO_BLOCK', `${path}.audio`, 'аудиоклип содержит блок audio');
    } else {
      if (!isNum(a.gain) || a.gain < GAIN_MIN - EPS || a.gain > GAIN_MAX + EPS) {
        err(errors, 'AUDIO_GAIN', `${path}.audio.gain`, `gain — линейный коэффициент ${GAIN_MIN}..${GAIN_MAX} (п. 12.1)`);
      }
      if (!isBool(a.muted)) err(errors, 'AUDIO_MUTED', `${path}.audio.muted`, 'muted — boolean');
      if (!isNum(a.fadeIn) || a.fadeIn < 0 || !isNum(a.fadeOut) || a.fadeOut < 0) {
        err(errors, 'AUDIO_FADE', `${path}.audio`, 'audio.fadeIn/fadeOut — неотрицательные числа');
      }
      validateEnvelope(a.envelope || [], `${path}.audio.envelope`, errors);
      checkExt(a, `${path}.audio`, warnings);
    }
  }

  validateEffects(clip.effects || [], path, duration, errors, warnings, idMap);
  checkExt(clip, path, warnings);
}

function validateTracks(tracks, idMap, errors, warnings, assetsById) {
  const clipsById = new Map();
  const clipsByTrack = new Map();
  const orderSeen = new Map(); // `${type}:${order}` → path

  tracks.forEach((track, i) => {
    const tp = `tracks[${i}]`;
    if (!track || typeof track !== 'object' || Array.isArray(track)) {
      err(errors, 'TRACK_SHAPE', tp, 'дорожка должна быть объектом');
      return;
    }
    collectId(idMap, track.id, `${tp}.id`, errors);
    if (!TRACK_TYPES.has(track.type)) {
      err(errors, 'TRACK_TYPE', `${tp}.type`, `type должен быть video|audio, получено «${track.type}»`);
      return;
    }
    if (!isInt(track.order)) {
      err(errors, 'TRACK_ORDER', `${tp}.order`, 'order — целое число');
    } else {
      const key = `${track.type}:${track.order}`;
      if (orderSeen.has(key)) {
        err(errors, 'TRACK_ORDER_UNIQUE', `${tp}.order`, `order ${track.order} не уникален в пределах типа «${track.type}» (п. 8.1)`);
      } else {
        orderSeen.set(key, tp);
      }
    }
    if (!isStr(track.name)) err(errors, 'TRACK_NAME', `${tp}.name`, 'name — строка');
    if (!isBool(track.enabled) || !isBool(track.locked)) err(errors, 'TRACK_FLAGS', `${tp}`, 'enabled/locked — boolean');
    if (track.type === 'audio') {
      if (!isNum(track.gain) || track.gain < GAIN_MIN - EPS || track.gain > GAIN_MAX + EPS) {
        err(errors, 'TRACK_GAIN', `${tp}.gain`, `gain — ${GAIN_MIN}..${GAIN_MAX}`);
      }
      if (!isBool(track.muted)) err(errors, 'TRACK_MUTED', `${tp}.muted`, 'muted — boolean');
    }
    const clips = track.clips;
    if (!Array.isArray(clips)) {
      err(errors, 'TRACK_CLIPS', `${tp}.clips`, 'clips — массив');
      return;
    }
    const list = [];
    clips.forEach((clip, j) => {
      const cp = `${tp}.clips[${j}]`;
      validateClip(clip, track, cp, errors, warnings, idMap, assetsById);
      if (clip && typeof clip === 'object') {
        if (clipsById.has(clip.id)) {
          // дубликат уже зарегистрирован collectId — просто не индексируем повторно
        } else {
          clipsById.set(clip.id, clip);
          list.push(clip);
        }
      }
    });
    clipsByTrack.set(track.id, { track, clips: list });
    checkExt(track, tp, warnings);
  });
  return { clipsById, clipsByTrack };
}

/* ─── Связи, переходы, регионы ─── */

function validateLinks(links, clipsById, idMap, errors, warnings) {
  const linkOfClip = new Map();
  links.forEach((link, i) => {
    const lp = `links[${i}]`;
    if (!link || typeof link !== 'object' || Array.isArray(link)) {
      err(errors, 'LINK_SHAPE', lp, 'связь должна быть объектом');
      return;
    }
    collectId(idMap, link.id, `${lp}.id`, errors);
    const ids = link.clipIds;
    if (!Array.isArray(ids) || ids.length !== 2 || ids[0] === ids[1]) {
      err(errors, 'LINK_CLIP_IDS', `${lp}.clipIds`, 'v1: связь объединяет ровно два различных клипа (п. 9)');
      return;
    }
    const [a, b] = ids.map((cid) => clipsById.get(cid));
    if (!a || !b) {
      err(errors, 'LINK_CLIP_REF', `${lp}.clipIds`, 'связанные клипы должны существовать');
      return;
    }
    for (const cid of ids) {
      if (linkOfClip.has(cid)) {
        err(errors, 'LINK_MULTI', `${lp}.clipIds`, `клип «${cid}» уже принадлежит связи ${linkOfClip.get(cid)} (п. 9)`);
      } else {
        linkOfClip.set(cid, link.id);
      }
    }
    const kinds = new Set([a.kind, b.kind]);
    if (!(kinds.has('video') && kinds.has('audio') && kinds.size === 2)) {
      err(errors, 'LINK_KINDS', `${lp}.clipIds`, 'связь объединяет один видеоклип и один аудиоклип (п. 9)');
    }
    // Согласованность границ и скорости (п. 9.1).
    const speedA = a.kind === 'image' ? 1 : a.speed;
    const speedB = b.kind === 'image' ? 1 : b.speed;
    const boundsAligned =
      Math.abs(a.timelineStart - b.timelineStart) <= EPS &&
      Math.abs(clipTimelineDuration(a) - clipTimelineDuration(b)) <= EPS &&
      Math.abs(speedA - speedB) <= EPS;
    if (!boundsAligned) {
      err(errors, 'LINK_INCONSISTENT', `${lp}.clipIds`, 'границы или скорость связанной пары не согласованы (п. 9.1)');
    }
    checkExt(link, lp, warnings);
  });
  return linkOfClip;
}

function validateTransitions(transitions, clipsById, clipsByTrack, idMap, errors, warnings) {
  const transitionOfPair = new Map();
  transitions.forEach((tr, i) => {
    const tp = `transitions[${i}]`;
    if (!tr || typeof tr !== 'object' || Array.isArray(tr)) {
      err(errors, 'TRANSITION_SHAPE', tp, 'переход должен быть объектом');
      return;
    }
    collectId(idMap, tr.id, `${tp}.id`, errors);
    if (!isStr(tr.type)) {
      err(errors, 'TRANSITION_TYPE', `${tp}.type`, 'type — строка');
    } else if (!TRANSITION_TYPES.has(tr.type)) {
      warn(warnings, 'TRANSITION_TYPE_UNKNOWN', `${tp}.type`, `неизвестный тип перехода «${tr.type}» — сохранён, но не поддерживается`);
    }
    const entry = clipsByTrack.get(tr.trackId);
    if (!entry || entry.track.type !== 'video') {
      err(errors, 'TRANSITION_TRACK', `${tp}.trackId`, 'переход создаётся на существующей видеодорожке (п. 14.3)');
      return;
    }
    const left = clipsById.get(tr.leftClipId);
    const right = clipsById.get(tr.rightClipId);
    if (!left || !right) {
      err(errors, 'TRANSITION_CLIPS', tp, 'участники перехода должны существовать');
      return;
    }
    const onTrack = (c) => entry.clips.some((x) => x.id === c.id);
    if (!onTrack(left) || !onTrack(right)) {
      err(errors, 'TRANSITION_CLIPS_TRACK', tp, 'оба участника — клипы указанной дорожки');
      return;
    }
    if (!(left.timelineStart < right.timelineStart)) {
      err(errors, 'TRANSITION_ORDER', tp, 'левый клип начинается раньше правого');
      return;
    }
    const overlap = clipTimelineEnd(left) - right.timelineStart;
    if (overlap <= EPS) {
      err(errors, 'TRANSITION_OVERLAP', tp, 'участники должны перекрываться (переход использует перекрытие материала, п. 14.3)');
      return;
    }
    if (!isNum(tr.duration) || tr.duration <= 0) {
      err(errors, 'TRANSITION_DURATION', `${tp}.duration`, 'duration — положительное число');
      return;
    }
    if (Math.abs(tr.duration - overlap) > EPS) {
      err(errors, 'TRANSITION_GEOMETRY', `${tp}.duration`, `длительность перехода равна перекрытию участников (${overlap.toFixed(6)} с)`);
    }
    const maxByLeft = clipTimelineDuration(left) - MIN_CLIP_DURATION;
    const maxByRight = clipTimelineDuration(right) - MIN_CLIP_DURATION;
    if (tr.duration > maxByLeft + EPS || tr.duration > maxByRight + EPS) {
      err(errors, 'TRANSITION_AVAILABLE', `${tp}.duration`, 'длительность перехода превышает доступную длительность участника за вычетом минимальной (п. 14.3)');
    }
    if (!isBool(tr.audioCrossfade)) err(errors, 'TRANSITION_AUDIO', `${tp}.audioCrossfade`, 'audioCrossfade — boolean');
    transitionOfPair.set(`${tr.leftClipId}|${tr.rightClipId}`, tr.id);
    checkExt(tr, tp, warnings);
  });
  return transitionOfPair;
}

function validateRegions(regions, idMap, errors, warnings) {
  regions.forEach((rg, i) => {
    const rp = `regions[${i}]`;
    if (!rg || typeof rg !== 'object' || Array.isArray(rg)) {
      err(errors, 'REGION_SHAPE', rp, 'регион должен быть объектом');
      return;
    }
    collectId(idMap, rg.id, `${rp}.id`, errors);
    if (!isStr(rg.name)) err(errors, 'REGION_NAME', `${rp}.name`, 'name — строка');
    if (!isStr(rg.color)) err(errors, 'REGION_COLOR', `${rp}.color`, 'color — строка цвета');
    if (!isNum(rg.start) || rg.start < 0) err(errors, 'REGION_START', `${rp}.start`, 'start >= 0 (п. 11.2)');
    if (!isNum(rg.end) || rg.end <= rg.start) err(errors, 'REGION_END', `${rp}.end`, 'end > start (п. 11.2)');
    checkExt(rg, rp, warnings);
  });
}

/* ─── Перекрытия ─── */

function validateOverlaps(clipsByTrack, transitionOfPair, linkOfClip, clipsById, errors) {
  for (const { clips } of clipsByTrack.values()) {
    if (clips.length < 2) continue;
    const sorted = [...clips].sort((a, b) => a.timelineStart - b.timelineStart);
    for (let i = 0; i < sorted.length; i += 1) {
      for (let j = i + 1; j < sorted.length; j += 1) {
        const a = sorted[i];
        const b = sorted[j];
        const overlap = clipTimelineEnd(a) - b.timelineStart;
        if (overlap <= EPS) break; // дальше по отсортированному списку пересечений нет
        const direct = transitionOfPair.has(`${a.id}|${b.id}`) || transitionOfPair.has(`${b.id}|${a.id}`);
        // Производное перекрытие аудиопары от перехода видео (п. 14.3).
        const partnerA = linkedPartner(a.id, linkOfClip, clipsById);
        const partnerB = linkedPartner(b.id, linkOfClip, clipsById);
        const derived = partnerA && partnerB
          && (transitionOfPair.has(`${partnerA.id}|${partnerB.id}`) || transitionOfPair.has(`${partnerB.id}|${partnerA.id}`));
        if (!direct && !derived) {
          err(errors, 'CLIP_OVERLAP', `клипы «${a.id}» и «${b.id}»`,
            'клипы одной дорожки не могут перекрываться без контролируемого перекрытия перехода (п. 8.3)');
        }
      }
    }
    // Тройные перекрытия запрещены (п. 14.3): развёртка по границам.
    const events = [];
    for (const c of sorted) {
      events.push([c.timelineStart, 1]);
      events.push([clipTimelineEnd(c), -1]);
    }
    events.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
    let depth = 0;
    for (const [, delta] of events) {
      depth += delta;
      if (depth >= 3) {
        err(errors, 'TRIPLE_OVERLAP', 'дорожка', 'тройные перекрытия в v1 запрещены (п. 14.3)');
        break;
      }
    }
  }
}

function linkedPartner(clipId, linkOfClip, clipsById) {
  const linkId = linkOfClip.get(clipId);
  if (!linkId) return null;
  for (const [cid, lid] of linkOfClip) {
    if (lid === linkId && cid !== clipId) return clipsById.get(cid) || null;
  }
  return null;
}

/* ─── Точка входа ─── */

/**
 * Проверка структуры проекта модели v1.
 * Возвращает { valid, errors, warnings }; входной объект не изменяется.
 */
export function validateProject(project) {
  const errors = [];
  const warnings = [];
  if (!project || typeof project !== 'object' || Array.isArray(project)) {
    err(errors, 'PROJECT_SHAPE', '', 'проект должен быть объектом');
    return { valid: false, errors, warnings };
  }
  if (project.version !== 1) {
    err(errors, 'PROJECT_VERSION', 'version', `поддерживается version: 1, получено «${project.version}»`);
    return { valid: false, errors, warnings };
  }

  const idMap = new Map();
  collectId(idMap, project.id, 'id', errors);
  if (!isStr(project.name)) err(errors, 'PROJECT_NAME', 'name', 'name — строка');
  checkExt(project, '', warnings);

  validateSettings(project.settings, errors, warnings);

  for (const [field, label] of [['assets', 'ассеты'], ['tracks', 'дорожки'], ['links', 'связи'], ['transitions', 'переходы'], ['regions', 'регионы']]) {
    if (!Array.isArray(project[field])) {
      err(errors, 'PROJECT_ARRAY', field, `${label} — массив`);
      return { valid: false, errors, warnings };
    }
  }

  const assetsById = validateAssets(project.assets, idMap, errors, warnings);
  const { clipsById, clipsByTrack } = validateTracks(project.tracks, idMap, errors, warnings, assetsById);
  const linkOfClip = validateLinks(project.links, clipsById, idMap, errors, warnings);
  const transitionOfPair = validateTransitions(project.transitions, clipsById, clipsByTrack, idMap, errors, warnings);
  validateRegions(project.regions, idMap, errors, warnings);

  if (!project.export || typeof project.export !== 'object' || Array.isArray(project.export)) {
    err(errors, 'EXPORT_SETTINGS', 'export', 'export — объект {preset, ext}');
  } else if (!isStr(project.export.preset)) {
    err(errors, 'EXPORT_PRESET', 'export.preset', 'preset — строка');
  }

  validateOverlaps(clipsByTrack, transitionOfPair, linkOfClip, clipsById, errors);

  return { valid: errors.length === 0, errors, warnings };
}
