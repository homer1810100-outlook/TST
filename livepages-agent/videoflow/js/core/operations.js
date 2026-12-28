/**
 * VideoFlow — монтажные операции (контракт, раздел 10; STAGE 02, CORE-02).
 * Логическая форма каждой операции: (project, arguments) → newProject (п. 10.1).
 *
 * Правила:
 * — входной проект не изменяется (работа ведётся на клоне);
 * — без DOM, агента, файловых операций и воспроизведения;
 * — результат — валидное состояние либо структурированная ошибка;
 * — новые ID — через контролируемую фабрику project.js (п. 10.1);
 * — составная операция атомарна: либо применяется целиком, либо отклоняется;
 * — дорожка locked: true запрещает изменение клипов, удаление, разрезание,
 *   перемещение и сдвиг вследствие Ripple (п. 8.4).
 *
 * Связанные клипы (п. 9.1): перемещение/разрезание/удаление/трим/склейка
 * выполняются согласованно для всей пары; при блокировке связанной дорожки
 * операция отклоняется целиком.
 */

import { cloneProject, nextId, createAsset, createClip, createStream, createTrack } from './project.js?v=vf20261226f';
import { validateProject, SPEED_MIN, SPEED_MAX } from './validate.js?v=vf20261226f';
import {
  EPS,
  MIN_CLIP_DURATION,
  clipTimelineDuration,
  clipTimelineEnd,
  envelopeValueAt,
} from './time.js?v=vf20261226f';

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/* ─── Служебные функции ─── */

function fail(code, message, path = '') {
  return { ok: false, errors: [{ code, path, message }] };
}

/** Результат операции проверяется валидатором: невалидное состояние не выдаётся. */
function finish(project) {
  const { valid, errors, warnings } = validateProject(project);
  if (!valid) return { ok: false, errors };
  return { ok: true, project, warnings };
}

function findTrack(project, trackId) {
  return (project.tracks || []).find((t) => t.id === trackId) || null;
}

function findClip(project, clipId) {
  for (const track of project.tracks || []) {
    const index = (track.clips || []).findIndex((c) => c.id === clipId);
    if (index >= 0) return { track, clip: track.clips[index], index };
  }
  return null;
}

function trackAccepts(track, kind) {
  return (track.type === 'audio') === (kind === 'audio');
}

function sortClips(track) {
  track.clips.sort((a, b) => a.timelineStart - b.timelineStart);
}

/** Расширение выделения связанными компонентами (п. 9.1). */
function expandWithLinks(project, clipIds) {
  const result = new Set(clipIds);
  for (const link of project.links || []) {
    const ids = link.clipIds || [];
    if (ids.some((id) => result.has(id))) {
      for (const id of ids) result.add(id);
    }
  }
  return result;
}

/** Блокировка дорожек запрещает операции над их клипами (п. 8.4). */
function assertUnlocked(project, clipIds) {
  for (const id of clipIds) {
    const found = findClip(project, id);
    if (found && found.track.locked) {
      return fail('TRACK_LOCKED', `дорожка «${found.track.name || found.track.id}» заблокирована; операция отклонена (п. 8.4)`);
    }
  }
  return null;
}

function linkOfClip(project, clipId) {
  return (project.links || []).find((l) => (l.clipIds || []).includes(clipId)) || null;
}

function linkedPartnerId(project, clipId) {
  const link = linkOfClip(project, clipId);
  if (!link) return null;
  return link.clipIds.find((id) => id !== clipId) || null;
}

/** Пары «левый|правый», для которых существует переход (контролируемые перекрытия).
 *  Перекрытие связанных партнёров повторяет перекрытие участников перехода (п. 9.1):
 *  оно допустимо, пока существует переход для исходной пары. */
function transitionPairs(project) {
  const set = new Set();
  const partner = new Map();
  for (const l of project.links || []) {
    const ids = (l.clipIds || []).filter(Boolean);
    if (ids.length === 2) {
      partner.set(ids[0], ids[1]);
      partner.set(ids[1], ids[0]);
    }
  }
  for (const tr of project.transitions || []) {
    set.add(`${tr.leftClipId}|${tr.rightClipId}`);
    set.add(`${tr.rightClipId}|${tr.leftClipId}`);
    const pl = partner.get(tr.leftClipId);
    const pr = partner.get(tr.rightClipId);
    if (pl && pr) {
      set.add(`${pl}|${pr}`);
      set.add(`${pr}|${pl}`);
    }
  }
  return set;
}

function isTransitionOverlap(pairs, aId, bId) {
  return pairs.has(`${aId}|${bId}`);
}

/** Перекрытия на одной дорожке без контролирующего перехода запрещены (п. 8.3). */
function hasIllegalOverlap(clips, pairs) {
  const sorted = [...clips].sort((a, b) => a.timelineStart - b.timelineStart);
  for (let i = 0; i < sorted.length; i += 1) {
    for (let j = i + 1; j < sorted.length; j += 1) {
      const a = sorted[i];
      const b = sorted[j];
      if (clipTimelineEnd(a) - b.timelineStart <= EPS) break;
      if (!isTransitionOverlap(pairs, a.id, b.id)) return true;
    }
  }
  return false;
}

/** Объединение пересекающихся и соседних интервалов. */
function mergeIntervals(intervals) {
  const sorted = intervals.map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    if (out.length && s <= out[out.length - 1][1] + EPS) {
      out[out.length - 1][1] = Math.max(out[out.length - 1][1], e);
    } else {
      out.push([s, e]);
    }
  }
  return out;
}

/** Разность интервалов: из intervals вычитается покрытие subtract. */
function subtractIntervals(intervals, subtract) {
  const holes = mergeIntervals([...intervals]);
  const subs = mergeIntervals([...subtract]);
  const out = [];
  for (const hole of holes) {
    let [s, e] = hole;
    for (const [bs, be] of subs) {
      if (be <= s + EPS || bs >= e - EPS) continue;
      if (bs > s + EPS) out.push([s, bs]);
      s = Math.max(s, be);
      if (s >= e - EPS) break;
    }
    if (e > s + EPS) out.push([s, e]);
  }
  return out;
}

/** Удаление связей и переходов, чьи участники удалены (необходимое следствие). */
function dropOrphanRelations(next) {
  const alive = new Set();
  for (const track of next.tracks) {
    for (const c of track.clips || []) alive.add(c.id);
  }
  next.links = (next.links || []).filter((l) => l.clipIds.every((id) => alive.has(id)));
  next.transitions = (next.transitions || []).filter((tr) => alive.has(tr.leftClipId) && alive.has(tr.rightClipId));
}

/**
 * Согласованный сдвиг: клип и его связанный партнёр получают одинаковое
 * смещение (п. 9.1). Блокировка — отказ целиком.
 */
function applyDeltas(next, deltas) {
  for (const [id, delta] of deltas) {
    const f = findClip(next, id);
    if (!f) continue;
    if (delta === 0) continue;
    if (f.track.locked) {
      return fail('TRACK_LOCKED', `дорожка «${f.track.name || f.track.id}» заблокирована: сдвиг запрещён (п. 8.4)`);
    }
    f.clip.timelineStart += delta;
    if (f.clip.timelineStart < -EPS) {
      return fail('CLIP_NEGATIVE_TIME', 'сдвиг за начало шкалы недопустим');
    }
  }
  for (const track of next.tracks) sortClips(track);
  return null;
}

/** Расширение карты смещений связанными партнёрами (одинаковое смещение). */
function syncPartnerDeltas(next, deltas) {
  for (const [id, delta] of [...deltas]) {
    const partnerId = linkedPartnerId(next, id);
    if (partnerId && !deltas.has(partnerId)) deltas.set(partnerId, delta);
  }
}

/* ─── Разделение обработки при разрезании (п. 10.3) ─── */

/** Интервалы эффектов разделяются с сохранением исходного результата. */
function splitEffects(effects, s, makeId) {
  const left = [];
  const right = [];
  for (const fx of effects || []) {
    if (fx.start < s - EPS) left.push({ ...fx, end: Math.min(fx.end, s) });
    if (fx.end > s + EPS) {
      right.push({ ...fx, id: makeId(fx), start: Math.max(0, fx.start - s), end: fx.end - s });
    }
  }
  return { left, right };
}

/**
 * Огибающая разделяется с вычислением промежуточного значения в точке
 * разрезания (п. 10.3): обе части получают точку с одинаковым значением.
 */
function splitEnvelope(envelope, s) {
  const env = Array.isArray(envelope) ? envelope : [];
  const mid = { time: s, value: envelopeValueAt(env, s) };
  const left = [];
  const right = [];
  for (const pt of env) {
    if (pt.time < s - EPS) left.push({ ...pt });
    else if (pt.time > s + EPS) right.push({ ...pt, time: pt.time - s });
  }
  left.push({ ...mid });
  right.unshift({ ...mid, time: 0 });
  const dedupe = (list) => list.filter((pt, i) => i === 0 || Math.abs(pt.time - list[i - 1].time) > EPS);
  return { left: dedupe(left), right: dedupe(right) };
}

/**
 * Внутреннее разрезание клипа «на месте» в координатах проекта (п. 10.3).
 * Связанная пара разрезается целиком: создаются две новые согласованные пары.
 * Новые внутренние границы не получают Fade In/Out автоматически.
 */
function splitClipAt(next, args) {
  const found = findClip(next, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  const time = args.time;
  if (typeof time !== 'number') return fail('ARG_TIME', 'time — позиция разрезания в координатах проекта');

  const partnerId = linkedPartnerId(next, args.clipId);
  const group = partnerId ? [args.clipId, partnerId] : [args.clipId];
  const locked = assertUnlocked(next, group);
  if (locked) return locked;

  // П. 14.5: разрез внутри области активного перехода не имеет однозначной
  // нормализации — отказ с предложением предварительно удалить переход.
  const groupSet = new Set(group);
  const affectedTransitions = [];
  for (const tr of next.transitions || []) {
    const inGroup = [tr.leftClipId, tr.rightClipId].filter((id) => groupSet.has(id));
    if (!inGroup.length) continue;
    affectedTransitions.push(tr);
    const left = findClip(next, tr.leftClipId);
    const right = findClip(next, tr.rightClipId);
    if (!left || !right) continue;
    const zoneStart = right.clip.timelineStart;
    const zoneEnd = clipTimelineEnd(left.clip);
    if (time > zoneStart + EPS && time < zoneEnd - EPS) {
      return fail('TRANSITION_CONFLICT', 'разрез попадает в область активного перехода; предварительно удалите переход (п. 14.5)');
    }
  }

  const makeFxId = () => nextId('effect');
  const partsByOld = new Map();

  for (const id of group) {
    const f = findClip(next, id);
    const clip = f.clip;
    const start = clip.timelineStart;
    const end = clipTimelineEnd(clip);
    if (time <= start + MIN_CLIP_DURATION - EPS || time >= end - MIN_CLIP_DURATION + EPS) {
      return fail('SPLIT_RANGE', `точка разрезания вне допустимого диапазона клипа «${id}»`);
    }
    const isImage = clip.kind === 'image';
    const speed = isImage ? 1 : (clip.speed > 0 ? clip.speed : 1);
    const s = time - start;
    const left = cloneProject(clip);
    const right = cloneProject(clip);
    left.id = id === args.clipId && args.idLeft ? args.idLeft : nextId('clip');
    right.id = id === args.clipId && args.idRight ? args.idRight : nextId('clip');

    if (isImage) {
      left.sourceOut = s;
      right.sourceOut = end - start - s;
    } else {
      const sourceSplit = clip.sourceIn + s * speed;
      left.sourceOut = sourceSplit;
      right.sourceIn = sourceSplit;
    }
    right.timelineStart = time;

    if (clip.audio) {
      const { left: envL, right: envR } = splitEnvelope(clip.audio.envelope, s);
      left.audio = { ...clip.audio, envelope: envL, fadeOut: 0 };
      right.audio = { ...clip.audio, envelope: envR, fadeIn: 0 };
    }
    if (clip.video) {
      left.video = { ...clip.video, fadeOut: { duration: 0, color: clip.video.fadeOut?.color || '#000000' } };
      right.video = { ...clip.video, fadeIn: { duration: 0, color: clip.video.fadeIn?.color || '#000000' } };
    }
    const { left: fxL, right: fxR } = splitEffects(clip.effects, s, makeFxId);
    left.effects = fxL;
    right.effects = fxR;

    const index = f.track.clips.findIndex((c) => c.id === id);
    f.track.clips.splice(index, 1, left, right);
    sortClips(f.track);
    partsByOld.set(id, { left, right });
  }

  // Старые связи группы заменяются двумя новыми согласованными парами (п. 9.1).
  if (partnerId) {
    next.links = next.links.filter((l) => !l.clipIds.includes(args.clipId) && !l.clipIds.includes(partnerId));
    const a = partsByOld.get(args.clipId);
    const b = partsByOld.get(partnerId);
    next.links.push({ id: nextId('link'), clipIds: [a.left.id, b.left.id], ext: {} });
    next.links.push({ id: nextId('link'), clipIds: [a.right.id, b.right.id], ext: {} });
  } else {
    next.links = next.links.filter((l) => !l.clipIds.includes(args.clipId));
  }

  // Переходы участников следуют за куском, сохранившим перекрытие (п. 14.3–14.5).
  for (const tr of affectedTransitions) {
    for (const key of ['leftClipId', 'rightClipId']) {
      const parts = partsByOld.get(tr[key]);
      if (!parts) continue;
      const otherId = tr[key === 'leftClipId' ? 'rightClipId' : 'leftClipId'];
      const other = findClip(next, otherId);
      // Зона перекрытия: [старт правого, конец левого] — в исходных координатах.
      const zoneStart = key === 'rightClipId'
        ? parts.left.timelineStart
        : (other ? other.clip.timelineStart : parts.left.timelineStart);
      tr[key] = time <= zoneStart + EPS ? parts.right.id : parts.left.id;
    }
  }
  return { ok: true, partsByOld };
}

/**
 * Вырезание интервалов из указанных дорожек «на месте». Клипы, попавшие в
 * интервал целиком, удаляются; пересечённые — разрезаются на части.
 * Возвращает { ok, piecesByOld } — карта частей для пересоздания связей.
 */
function cutRangeOnTracks(next, trackIds, intervals) {
  const pairs = transitionPairs(next);
  const piecesByOld = new Map();
  for (const track of next.tracks) {
    if (!trackIds.includes(track.id)) continue;
    if (track.locked) return fail('TRACK_LOCKED', `дорожка «${track.name || track.id}» заблокирована (п. 8.4)`);
    const kept = [];
    for (const clip of track.clips || []) {
      const cs = clip.timelineStart;
      const ce = clipTimelineEnd(clip);
      let pieces = [[cs, ce]];
      for (const [s, e] of intervals) {
        const nextPieces = [];
        for (const [ps, pe] of pieces) {
          if (pe <= s + EPS || ps >= e - EPS) nextPieces.push([ps, pe]);
          else {
            if (ps < s - EPS) nextPieces.push([ps, s]);
            if (pe > e + EPS) nextPieces.push([e, pe]);
          }
        }
        pieces = nextPieces;
      }
      if (pieces.length === 0) {
        piecesByOld.set(clip.id, []);
        continue;
      }
      const intact = pieces.length === 1
        && Math.abs(pieces[0][0] - cs) <= EPS && Math.abs(pieces[0][1] - ce) <= EPS;
      if (intact) {
        kept.push(clip);
        continue;
      }
      const speed = clip.kind === 'image' ? 1 : (clip.speed > 0 ? clip.speed : 1);
      const parts = [];
      for (let i = 0; i < pieces.length; i += 1) {
        const [ps, pe] = pieces[i];
        const piece = cloneProject(clip);
        piece.id = pieces.length === 1 ? clip.id : nextId('clip');
        const localS = ps - cs;
        const localE = pe - cs;
        if (clip.kind === 'image') piece.sourceOut = pe - ps;
        else {
          piece.sourceIn = clip.sourceIn + localS * speed;
          piece.sourceOut = clip.sourceIn + localE * speed;
        }
        piece.timelineStart = ps;
        if (piece.video) {
          piece.video = {
            ...piece.video,
            fadeIn: i === 0 ? cloneProject(clip.video.fadeIn) : { duration: 0, color: '#000000' },
            fadeOut: i === pieces.length - 1 ? cloneProject(clip.video.fadeOut) : { duration: 0, color: '#000000' },
          };
        }
        if (piece.audio) {
          piece.audio = {
            ...piece.audio,
            fadeIn: i === 0 ? clip.audio.fadeIn : 0,
            fadeOut: i === pieces.length - 1 ? clip.audio.fadeOut : 0,
            envelope: (clip.audio.envelope || [])
              .filter((pt) => pt.time >= localS - EPS && pt.time <= localE + EPS)
              .map((pt) => ({ time: pt.time - localS, value: pt.value })),
          };
        }
        piece.effects = (clip.effects || [])
          .filter((fx) => fx.end > localS + EPS && fx.start < localE - EPS)
          .map((fx) => ({
            ...fx,
            id: pieces.length === 1 ? fx.id : nextId('effect'),
            start: Math.max(0, fx.start - localS),
            end: Math.min(localE - localS, fx.end - localS),
          }));
        kept.push(piece);
        parts.push(piece);
      }
      piecesByOld.set(clip.id, parts);
    }
    track.clips = kept;
    sortClips(track);
    if (hasIllegalOverlap(track.clips, pairs)) {
      return fail('CLIP_OVERLAP', `вырезание создало бы недопустимое перекрытие на дорожке «${track.name || track.id}» (п. 8.3)`);
    }
  }
  return { ok: true, piecesByOld };
}

/**
 * Пересоздание связей после разрезания клипов и отказ от операций,
 * разрезающих активный переход (п. 14.5: явное ограничение предпочтительнее
 * скрытой порчи проекта).
 */
function rebuildLinksAfterCut(next, piecesByOld) {
  // Переходы, участники которых разрезаны или удалены, делают операцию
  // невозможной — предварительно удалите переход.
  for (const tr of next.transitions || []) {
    const lCut = piecesByOld.has(tr.leftClipId);
    const rCut = piecesByOld.has(tr.rightClipId);
    if (lCut || rCut) {
      return fail('TRANSITION_CONFLICT', `переход «${tr.id}» пересекается с вырезаемым диапазоном; предварительно удалите переход (п. 14.5)`);
    }
  }
  for (const [oldId, parts] of [...piecesByOld]) {
    if (parts.length <= 1) continue; // одиночная часть сохранила ID и связи
    const link = linkOfClip(next, oldId);
    if (!link) continue;
    const partnerId = link.clipIds.find((id) => id !== oldId);
    const partnerParts = piecesByOld.get(partnerId);
    if (!partnerParts || partnerParts.length !== parts.length) {
      return fail('LINK_INCONSISTENT', 'разрезание не смогло согласовать связанную пару; операция отклонена');
    }
    next.links = next.links.filter((l) => l.id !== link.id);
    for (let i = 0; i < parts.length; i += 1) {
      next.links.push({ id: nextId('link'), clipIds: [parts[i].id, partnerParts[i].id], ext: {} });
    }
    piecesByOld.set(partnerId, []); // партнёр уже обработан
  }
  return null;
}

/**
 * Сжатие шкалы после вырезания интервалов: каждый клип сдвигается на суммарную
 * длину интервалов, заканчивающихся до его начала.
 */
function compressAfterCut(next, intervals) {
  for (const track of next.tracks) {
    for (const clip of track.clips) {
      const originalStart = clip.timelineStart;
      let before = 0;
      for (const [s, e] of intervals) {
        if (e <= originalStart + EPS) before += e - s;
      }
      clip.timelineStart = originalStart - before;
    }
    sortClips(track);
  }
}

/**
 * Преобразование регионов той же картой временного сдвига, что и материал
 * (п. 11.3): полностью попавший в вырезанный участок регион удаляется.
 */
function remapRegions(next, intervals) {
  const out = [];
  for (const rg of next.regions || []) {
    let start = rg.start;
    let end = rg.end;
    let deleted = false;
    for (const [s, e] of intervals) {
      const len = e - s;
      if (end <= s + EPS) continue;
      if (start >= e - EPS) {
        start -= len;
        end -= len;
        continue;
      }
      if (start >= s - EPS && end <= e + EPS) {
        deleted = true;
        break;
      }
      if (start < s - EPS && end > e + EPS) {
        end -= len;
        continue;
      }
      if (start < s - EPS) {
        end = s;
        continue;
      }
      // start внутри интервала, end за его правым краем
      start = s;
      end -= len;
    }
    if (deleted) continue;
    if (end - start > EPS) out.push({ ...rg, start, end });
  }
  next.regions = out;
}

/* ═══════════════════════════════════════════════════════════
   Операции
   ═══════════════════════════════════════════════════════════ */

/** appendClip — добавление клипа в конец дорожки (п. 10.2). */
export function appendClip(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
  const desc = args.clip || {};
  if (!trackAccepts(track, desc.kind)) {
    return fail('CLIP_TRACK_COMPAT', `клип «${desc.kind}» несовместим с дорожкой типа «${track.type}» (п. 8.2)`);
  }
  const next = cloneProject(project);
  const nextTrack = findTrack(next, args.trackId);
  const clip = createClip({ ...desc, id: args.clipId || desc.id || nextId('clip') });
  clip.timelineStart = nextTrack.clips.reduce((m, c) => Math.max(m, clipTimelineEnd(c)), 0);
  if (clipTimelineDuration(clip) < MIN_CLIP_DURATION - EPS) {
    return fail('CLIP_MIN_DURATION', `длительность клипа меньше минимальной (${MIN_CLIP_DURATION} с)`);
  }
  nextTrack.clips.push(clip);
  sortClips(nextTrack);
  const result = finish(next);
  return result.ok ? { ...result, clipId: clip.id } : result;
}

/**
 * insertClip — вставка со сдвигом (п. 10.6): разрезание пересечённого
 * материала, сдвиг последующего, создание клипа или связанной пары,
 * проверка целостности, атомарный результат.
 * args: { trackId, clip, at, clipId?, link?: { trackId, clip, clipId? } }
 */
export function insertClip(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
  const at = args.at;
  if (typeof at !== 'number' || at < -EPS) return fail('ARG_AT', 'at — неотрицательное время позиции вставки');
  const desc = args.clip || {};
  if (!trackAccepts(track, desc.kind)) {
    return fail('CLIP_TRACK_COMPAT', `клип «${desc.kind}» несовместим с дорожкой типа «${track.type}» (п. 8.2)`);
  }
  const clipDur = desc.kind === 'image'
    ? (typeof desc.sourceOut === 'number' ? desc.sourceOut : (desc.duration || 5))
    : (desc.sourceOut - desc.sourceIn) / (desc.speed > 0 ? desc.speed : 1);
  if (clipDur < MIN_CLIP_DURATION - EPS) return fail('CLIP_MIN_DURATION', 'вставляемый клип короче минимальной длительности');

  let linkDesc = null;
  if (args.link) {
    const linkTrack = findTrack(project, args.link.trackId);
    if (!linkTrack) return fail('TRACK_NOT_FOUND', `дорожка связанного клипа «${args.link.trackId}» не найдена`);
    if (linkTrack.locked) return fail('TRACK_LOCKED', 'дорожка связанного клипа заблокирована (п. 8.4)');
    if (args.link.trackId === args.trackId) return fail('ARG_LINK', 'дорожки клипа и связанного клипа должны различаться');
    if (!trackAccepts(linkTrack, args.link.clip.kind)) {
      return fail('CLIP_TRACK_COMPAT', 'связанный клип несовместим с целевой дорожкой (п. 8.2)');
    }
    linkDesc = args.link;
  }

  const next = cloneProject(project);
  const tracksToShift = new Set([args.trackId, ...(linkDesc ? [linkDesc.trackId] : [])]);

  // 1. Разрезание клипов, содержащих точку вставки.
  for (const trackId of tracksToShift) {
    const t = findTrack(next, trackId);
    if (!t) continue;
    const host = t.clips.find((c) => c.timelineStart < at - EPS && clipTimelineEnd(c) > at + EPS);
    if (host) {
      const splitRes = splitClipAt(next, { clipId: host.id, time: at });
      if (!splitRes.ok) return splitRes;
    }
  }

  // 2. Сдвиг последующего материала и согласованных партнёров (один раз).
  // Правая часть разрезанного клипа начинается ровно в at и тоже сдвигается.
  const toShift = new Set();
  for (const trackId of tracksToShift) {
    const t = findTrack(next, trackId);
    if (!t) continue;
    for (const c of t.clips) {
      if (c.timelineStart >= at - EPS) toShift.add(c.id);
    }
  }
  const deltas = new Map([...toShift].map((id) => [id, clipDur]));
  syncPartnerDeltas(next, deltas);
  const shiftErr = applyDeltas(next, deltas);
  if (shiftErr) return shiftErr;

  // 3. Создание клипа или связанной пары.
  const clipA = createClip({ ...desc, id: args.clipId || desc.id || nextId('clip') });
  clipA.timelineStart = at;
  const tA = findTrack(next, args.trackId);
  tA.clips.push(clipA);
  sortClips(tA);
  let clipB = null;
  if (linkDesc) {
    clipB = createClip({ ...linkDesc.clip, id: args.link.clipId || linkDesc.clip.id || nextId('clip') });
    clipB.timelineStart = at;
    const tB = findTrack(next, linkDesc.trackId);
    tB.clips.push(clipB);
    sortClips(tB);
    next.links.push({ id: nextId('link'), clipIds: [clipA.id, clipB.id], ext: {} });
  }

  // 4. Проверка целостности — одним атомарным результатом (п. 10.6).
  const result = finish(next);
  return result.ok ? { ...result, clipIds: [clipA.id, clipB && clipB.id].filter(Boolean) } : result;
}

/**
 * moveClips — перемещение одного или нескольких клипов (п. 10.2).
 * args: { clipIds, delta?, toStart?, toTrackId? }
 * Связанные компоненты сдвигаются согласованно (п. 9.1); вертикальное
 * перемещение на совместимую дорожку связь не разрушает.
 */
export function moveClips(project, args = {}) {
  const ids = args.clipIds || [];
  if (!ids.length) return fail('ARG_CLIP_IDS', 'clipIds — непустой массив');
  for (const id of ids) {
    if (!findClip(project, id)) return fail('CLIP_NOT_FOUND', `клип «${id}» не найден`);
  }
  const selected = expandWithLinks(project, ids);
  const locked = assertUnlocked(project, selected);
  if (locked) return locked;

  let delta = typeof args.delta === 'number' ? args.delta : 0;
  if (args.toStart != null) {
    let minStart = Infinity;
    for (const id of ids) {
      const f = findClip(project, id);
      minStart = Math.min(minStart, f.clip.timelineStart);
    }
    delta = args.toStart - minStart;
  }

  if (args.toTrackId) {
    const target = findTrack(project, args.toTrackId);
    if (!target) return fail('TRACK_NOT_FOUND', `дорожка назначения «${args.toTrackId}» не найдена`);
    if (target.locked) return fail('TRACK_LOCKED', 'дорожка назначения заблокирована (п. 8.4)');
    for (const id of ids) {
      const f = findClip(project, id);
      if (!trackAccepts(target, f.clip.kind)) {
        return fail('CLIP_TRACK_COMPAT', `клип «${f.clip.kind}» несовместим с дорожкой назначения (п. 8.2)`);
      }
    }
  }

  const next = cloneProject(project);
  const pairs = transitionPairs(next);

  if (delta !== 0) {
    const deltas = new Map([...selected].map((id) => [id, delta]));
    const err = applyDeltas(next, deltas);
    if (err) return err;
  }

  if (args.toTrackId) {
    for (const id of ids) {
      const f = findClip(next, id);
      const index = f.track.clips.findIndex((c) => c.id === id);
      f.track.clips.splice(index, 1);
      findTrack(next, args.toTrackId).clips.push(f.clip);
    }
    for (const t of next.tracks) sortClips(t);
  }

  for (const track of next.tracks) {
    if (hasIllegalOverlap(track.clips, pairs)) {
      return fail('CLIP_OVERLAP', `перемещение создаёт недопустимое перекрытие на дорожке «${track.name || track.id}»; операция не фиксируется (п. 8.3)`);
    }
  }
  const result = finish(next);
  return result.ok ? { ...result, movedClipIds: [...selected] } : result;
}

/**
 * trimClip — трим границы (п. 10.2, 10.7).
 * args: { clipId, edge: 'in'|'out', to?, delta?, ripple: 'none'|'target'|'all' }
 * Трим граничный: 'in' двигает только начало (конец закреплён), 'out' — только
 * конец. Связанная пара корректируется согласованно (п. 9.1).
 */
export function trimClip(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  const { clip } = found;
  const edge = args.edge;
  if (edge !== 'in' && edge !== 'out') return fail('ARG_EDGE', "edge — 'in' или 'out'");
  const partnerId = linkedPartnerId(project, args.clipId);
  const group = partnerId ? [args.clipId, partnerId] : [args.clipId];
  const locked = assertUnlocked(project, group);
  if (locked) return locked;

  const oldStart = clip.timelineStart;
  const oldEnd = clipTimelineEnd(clip);
  let to = args.to;
  if (to == null) {
    if (typeof args.delta !== 'number') return fail('ARG_TRIM', 'нужен to или delta');
    to = (edge === 'in' ? oldStart : oldEnd) + args.delta;
  }

  const next = cloneProject(project);
  const pairs = transitionPairs(next);

  for (const id of group) {
    const f = findClip(next, id);
    const c = f.clip;
    const isImage = c.kind === 'image';
    const speed = isImage ? 1 : (c.speed > 0 ? c.speed : 1);
    let shiftT = 0;
    if (edge === 'in') {
      shiftT = to - c.timelineStart;
      if (!isImage) {
        const newSourceIn = c.sourceIn + shiftT * speed;
        if (newSourceIn < -EPS) return fail('SOURCE_LIMIT', 'трим выходит за начало исходного материала');
        c.sourceIn = newSourceIn;
      } else {
        const newDuration = c.sourceOut - shiftT;
        if (newDuration < MIN_CLIP_DURATION - EPS) return fail('CLIP_MIN_DURATION', 'трим уменьшил бы клип ниже минимальной длительности');
        c.sourceOut = newDuration;
      }
      c.timelineStart = to;
    } else {
      if (!isImage) {
        const newSourceOut = c.sourceIn + (to - c.timelineStart) * speed;
        if (newSourceOut <= c.sourceIn + EPS) return fail('SOURCE_LIMIT', 'трим выходит за пределы исходного материала');
        c.sourceOut = newSourceOut;
      } else {
        c.sourceOut = to - c.timelineStart;
      }
    }
    if (clipTimelineDuration(c) < MIN_CLIP_DURATION - EPS) {
      return fail('CLIP_MIN_DURATION', 'трим уменьшил бы клип ниже минимальной длительности');
    }
    // Параметры эффектов и огибающая сохраняются для оставшегося материала
    // с пересчётом локального времени (п. 12.2, 13.3).
    const newDur = clipTimelineDuration(c);
    if (c.effects) {
      c.effects = c.effects
        .map((fx) => ({ ...fx, start: fx.start - shiftT, end: fx.end - shiftT }))
        .filter((fx) => fx.end > EPS && fx.start < newDur - EPS)
        .map((fx) => ({ ...fx, start: Math.max(0, fx.start), end: Math.min(newDur, fx.end) }));
    }
    if (c.audio && Array.isArray(c.audio.envelope)) {
      c.audio.envelope = c.audio.envelope
        .map((pt) => ({ ...pt, time: pt.time - shiftT }))
        .filter((pt) => pt.time >= -EPS && pt.time <= newDur + EPS)
        .map((pt) => ({ ...pt, time: Math.min(Math.max(0, pt.time), newDur) }));
      // схлопывание точек после зажима к границе — убрать дубли времени
      const seen = new Set();
      c.audio.envelope = c.audio.envelope.filter((pt) => {
        if (seen.has(pt.time)) return false;
        seen.add(pt.time);
        return true;
      });
    }
    sortClips(f.track);
  }

  // Ripple: последующий материал сдвигается на изменение конца клипа (п. 10.7).
  const ripple = args.ripple || 'none';
  const endDelta = edge === 'out' ? (to - oldEnd) : 0;
  if (ripple !== 'none' && endDelta !== 0) {
    const affectedIds = new Set(group);
    const deltas = new Map();
    for (const track of next.tracks) {
      const inTarget = ripple === 'all' || [...affectedIds].some((id) => (project.tracks.find((t) => t.id === track.id)?.clips || []).some((c) => c.id === id));
      if (!inTarget) continue;
      for (const c of track.clips) {
        if (c.timelineStart >= oldEnd + EPS && !affectedIds.has(c.id)) deltas.set(c.id, endDelta);
      }
    }
    syncPartnerDeltas(next, deltas);
    const err = applyDeltas(next, deltas);
    if (err) return err;
  }

  for (const track of next.tracks) {
    if (hasIllegalOverlap(track.clips, pairs)) {
      return fail('CLIP_OVERLAP', 'трим создаёт недопустимое перекрытие; операция не фиксируется (п. 8.3)');
    }
  }
  return finish(next);
}

/**
 * splitClip — разрезание в координатах проекта (п. 10.3).
 * args: { clipId, time, idLeft?, idRight? }
 */
export function splitClip(project, args = {}) {
  const next = cloneProject(project);
  const res = splitClipAt(next, args);
  if (!res.ok) return res;
  const result = finish(next);
  return result.ok
    ? { ...result, splitInto: [...res.partsByOld.values()].map((p) => [p.left.id, p.right.id]) }
    : result;
}

/**
 * mergeClips — склейка соседних клипов (п. 10.4). Условия: одна дорожка,
 * один ассет и поток, совпадающая скорость, соседние временные границы и
 * соседние выборки источника, отсутствие перехода, объединимая обработка.
 * Связанные пары склеиваются согласованно одним шагом.
 * args: { clipIds }
 */
export function mergeClips(project, args = {}) {
  const ids = args.clipIds || [];
  if (ids.length < 2) return fail('ARG_CLIP_IDS', 'нужно минимум два клипа для склейки');
  for (const id of ids) {
    if (!findClip(project, id)) return fail('CLIP_NOT_FOUND', `клип «${id}» не найден`);
  }
  const group = [...expandWithLinks(project, ids)];
  const locked = assertUnlocked(project, group);
  if (locked) return locked;

  const next = cloneProject(project);
  const pairs = transitionPairs(next);
  const byTrack = new Map();
  for (const id of group) {
    const f = findClip(next, id);
    if (!byTrack.has(f.track.id)) byTrack.set(f.track.id, []);
    byTrack.get(f.track.id).push(f.clip);
  }

  const mergedByTrack = new Map();
  for (const [trackId, clips] of byTrack) {
    const track = findTrack(next, trackId);
    const sorted = [...clips].sort((a, b) => a.timelineStart - b.timelineStart);
    for (let i = 1; i < sorted.length; i += 1) {
      const a = sorted[i - 1];
      const b = sorted[i];
      if (isTransitionOverlap(pairs, a.id, b.id)) {
        return fail('MERGE_TRANSITION', `между клипами «${a.id}» и «${b.id}» есть переход; предварительно удалите переход (п. 10.4)`);
      }
      if (Math.abs(clipTimelineEnd(a) - b.timelineStart) > EPS) {
        return fail('MERGE_TIME_ADJACENT', `клипы «${a.id}» и «${b.id}» не состыкованы по времени таймлайна`);
      }
      if (a.assetId !== b.assetId || a.streamId !== b.streamId) {
        return fail('MERGE_ASSET', 'склейка требует один ассет и один поток');
      }
      const speedA = a.kind === 'image' ? 1 : a.speed;
      const speedB = b.kind === 'image' ? 1 : b.speed;
      if (Math.abs(speedA - speedB) > EPS) return fail('MERGE_SPEED', 'склейка требует совпадающей скорости');
      if (a.kind === 'image' || b.kind === 'image') {
        return fail('MERGE_IMAGE', 'изображения не склеиваются с материалом источника');
      }
      if (Math.abs(a.sourceOut - b.sourceIn) > EPS) {
        return fail('MERGE_SOURCE_ADJACENT', 'выборки источника должны быть соседними');
      }
      const va = a.video;
      const vb = b.video;
      if ((va || vb) && (!va || !vb || va.fit !== vb.fit || va.rotation !== vb.rotation || va.flipX !== vb.flipX || va.flipY !== vb.flipY)) {
        return fail('MERGE_PARAMS', 'видеопараметры клипов различаются — склейка изменила бы результат');
      }
      const aa = a.audio;
      const ab = b.audio;
      if ((aa || ab) && (!aa || !ab || Math.abs(aa.gain - ab.gain) > EPS || aa.muted !== ab.muted)) {
        return fail('MERGE_PARAMS', 'аудиопараметры клипов различаются — склейка изменила бы результат');
      }
      const fadeOutA = va ? (va.fadeOut?.duration || 0) : (aa ? aa.fadeOut || 0 : 0);
      const fadeInB = vb ? (vb.fadeIn?.duration || 0) : (ab ? ab.fadeIn || 0 : 0);
      if (fadeOutA > EPS || fadeInB > EPS) {
        return fail('MERGE_FADE', 'на внутренней границе есть Fade — склейка удалила бы пользовательскую обработку (п. 10.4)');
      }
      if (aa && ab) {
        const va1 = envelopeValueAt(aa.envelope, clipTimelineDuration(a));
        const vb1 = envelopeValueAt(ab.envelope, 0);
        if (Math.abs(va1 - vb1) > EPS) {
          return fail('MERGE_ENVELOPE', 'значения огибающей в точке стыка различаются — склейка изменила бы результат');
        }
      }
    }

    const head = sorted[0];
    const tail = sorted[sorted.length - 1];
    const merged = cloneProject(head);
    merged.sourceOut = tail.sourceOut;
    if (merged.video && tail.video) merged.video = { ...merged.video, fadeOut: cloneProject(tail.video.fadeOut) };
    if (merged.audio && tail.audio) {
      merged.audio = { ...merged.audio, fadeOut: tail.audio.fadeOut, envelope: mergeEnvelopes(sorted) };
    }
    merged.effects = mergeEffects(sorted);
    for (const c of sorted) {
      const i = track.clips.findIndex((x) => x.id === c.id);
      if (i >= 0) track.clips.splice(i, 1);
    }
    track.clips.push(merged);
    sortClips(track);
    mergedByTrack.set(trackId, merged);
  }

  // Пересоздание связей между склеенными компонентами.
  next.links = next.links.filter((l) => !l.clipIds.some((id) => group.includes(id)));
  const mergedClips = [...mergedByTrack.values()];
  const videoMerged = mergedClips.find((c) => c.kind === 'video');
  const audioMerged = mergedClips.find((c) => c.kind === 'audio');
  if (videoMerged && audioMerged) {
    next.links.push({ id: nextId('link'), clipIds: [videoMerged.id, audioMerged.id], ext: {} });
  }

  const result = finish(next);
  return result.ok ? { ...result, mergedClipIds: mergedClips.map((c) => c.id) } : result;
}

function mergeEnvelopes(sorted) {
  const out = [];
  let offset = 0;
  for (const clip of sorted) {
    for (const pt of (clip.audio && clip.audio.envelope) || []) {
      const t = pt.time + offset;
      if (out.length && Math.abs(out[out.length - 1].time - t) <= EPS) continue;
      out.push({ time: t, value: pt.value });
    }
    offset += clipTimelineDuration(clip);
  }
  return out;
}

function mergeEffects(sorted) {
  const out = [];
  let offset = 0;
  for (const clip of sorted) {
    for (const fx of clip.effects || []) {
      out.push({ ...fx, start: fx.start + offset, end: fx.end + offset });
    }
    offset += clipTimelineDuration(clip);
  }
  return out;
}

/**
 * deleteClips — удаление клипов (п. 10.2, 10.5).
 * ripple: 'none' — оставить промежутки; 'target' — закрыть промежутки на
 * затронутых дорожках; 'all' — вырезать соответствующие интервалы из всех
 * дорожек. Связанные компоненты удаляются вместе (п. 9.1).
 * args: { clipIds, ripple = 'target' }
 */
export function deleteClips(project, args = {}) {
  const ids = args.clipIds || [];
  if (!ids.length) return fail('ARG_CLIP_IDS', 'clipIds — непустой массив');
  for (const id of ids) {
    if (!findClip(project, id)) return fail('CLIP_NOT_FOUND', `клип «${id}» не найден`);
  }
  const selected = expandWithLinks(project, ids);
  const locked = assertUnlocked(project, selected);
  if (locked) return locked;
  const ripple = args.ripple || 'target';
  return removeClipsWithRipple(project, [...selected], ripple);
}

function removeClipsWithRipple(project, removeIds, ripple) {
  const next = cloneProject(project);
  const removeSet = new Set(removeIds);

  // Интервалы, освобождаемые удалёнными клипами, — по дорожкам.
  const removedByTrack = new Map();
  for (const track of next.tracks) {
    const spans = [];
    for (const c of track.clips || []) {
      if (removeSet.has(c.id)) spans.push([c.timelineStart, clipTimelineEnd(c)]);
    }
    if (spans.length) removedByTrack.set(track.id, mergeIntervals(spans));
  }

  for (const track of next.tracks) {
    track.clips = (track.clips || []).filter((c) => !removeSet.has(c.id));
  }
  dropOrphanRelations(next); // связи/переходы удалённых клипов — атомарно

  if (ripple === 'none') return finish(next);

  if (ripple === 'all') {
    // Вырезание интервалов из всех дорожек с последующим сжатием (п. 10.5).
    const union = mergeIntervals([...removedByTrack.values()].flat());
    const cut = cutRangeOnTracks(next, next.tracks.map((t) => t.id), union);
    if (!cut.ok) return cut;
    const rebuilt = rebuildLinksAfterCut(next, cut.piecesByOld);
    if (rebuilt) return rebuilt;
    compressAfterCut(next, union);
    remapRegions(next, union);
    return finish(next);
  }

  // ripple === 'target': закрытие промежутков на дорожках удалённых клипов.
  // Пробел — удалённый интервал за вычетом материала, оставшегося под ним
  // (переходные перекрытия, п. 8.3): сдвигается только освободившееся место.
  const deltas = new Map();
  for (const [trackId, intervals] of removedByTrack) {
    const track = findTrack(next, trackId);
    const remain = (track.clips || []).map((c) => [c.timelineStart, clipTimelineEnd(c)]);
    const holes = subtractIntervals(intervals, remain);
    for (const c of track.clips) {
      let before = 0;
      for (const [s, e] of holes) {
        if (s < c.timelineStart - EPS) before += Math.min(e, c.timelineStart) - s;
      }
      if (before > 0) deltas.set(c.id, -before);
    }
  }
  syncPartnerDeltas(next, deltas);
  const err = applyDeltas(next, deltas);
  if (err) return err;
  return finish(next);
}

/**
 * deleteRange — удаление временного диапазона (аргументы операций, п. 10.5).
 * args: { start, end, ripple = 'all', trackIds? }
 */
export function deleteRange(project, args = {}) {
  const { start, end } = args;
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start + EPS) {
    return fail('ARG_RANGE', 'start < end — полуоткрытый интервал [start, end)');
  }
  const ripple = args.ripple || 'all';
  const next = cloneProject(project);
  const intervals = [[start, end]];

  if (ripple === 'all') {
    const cut = cutRangeOnTracks(next, next.tracks.map((t) => t.id), intervals);
    if (!cut.ok) return cut;
    const rebuilt = rebuildLinksAfterCut(next, cut.piecesByOld);
    if (rebuilt) return rebuilt;
    compressAfterCut(next, intervals);
    remapRegions(next, intervals);
    return finish(next);
  }

  // Дорожки по умолчанию — дорожки попавших в диапазон клипов, расширенные
  // связанными партнёрами (п. 9.1). Явный аргумент trackIds имеет приоритет.
  let trackIds;
  if (Array.isArray(args.trackIds)) {
    trackIds = [...new Set(args.trackIds)];
  } else {
    const auto = new Set();
    for (const track of next.tracks) {
      for (const c of track.clips || []) {
        const overlaps = clipTimelineEnd(c) > start + EPS && c.timelineStart < end - EPS;
        if (!overlaps) continue;
        auto.add(track.id);
        const partnerId = linkedPartnerId(next, c.id);
        if (partnerId) {
          const f = findClip(next, partnerId);
          if (f) auto.add(f.track.id);
        }
      }
    }
    trackIds = [...auto];
    if (trackIds.length === 0) return fail('RANGE_EMPTY', 'в диапазоне нет материала');
  }

  const cut = cutRangeOnTracks(next, trackIds, intervals);
  if (!cut.ok) return cut;
  const rebuilt = rebuildLinksAfterCut(next, cut.piecesByOld);
  if (rebuilt) return rebuilt;

  if (ripple === 'target') {
    const deltas = new Map();
    for (const track of next.tracks) {
      if (!trackIds.includes(track.id)) continue;
      for (const c of track.clips) {
        if (c.timelineStart >= end - EPS) deltas.set(c.id, -(end - start));
      }
    }
    syncPartnerDeltas(next, deltas);
    const err = applyDeltas(next, deltas);
    if (err) return err;
  }
  return finish(next);
}

/**
 * keepRange — сохранение только диапазона (п. 10.2). Всё вне [start, end)
 * удаляется; содержимое диапазона сдвигается к нулю. Атомарно.
 * args: { start, end }
 */
export function keepRange(project, args = {}) {
  const { start, end } = args;
  if (typeof start !== 'number' || typeof end !== 'number' || end <= start + EPS || start < -EPS) {
    return fail('ARG_RANGE', 'start >= 0 и end > start — полуоткрытый интервал [start, end)');
  }
  const next = cloneProject(project);
  for (const track of next.tracks) {
    if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
    const kept = [];
    for (const clip of track.clips || []) {
      const cs = clip.timelineStart;
      const ce = clipTimelineEnd(clip);
      const ns = Math.max(cs, start);
      const ne = Math.min(ce, end);
      if (ne - ns <= EPS) continue;
      const speed = clip.kind === 'image' ? 1 : (clip.speed > 0 ? clip.speed : 1);
      const piece = cloneProject(clip);
      const localS = ns - cs;
      const localE = ne - cs;
      if (clip.kind === 'image') piece.sourceOut = ne - ns;
      else {
        piece.sourceIn = clip.sourceIn + localS * speed;
        piece.sourceOut = clip.sourceIn + localE * speed;
      }
      piece.timelineStart = ns - start;
      if (piece.video) {
        piece.video = {
          ...piece.video,
          fadeIn: ns === cs ? cloneProject(clip.video.fadeIn) : { duration: 0, color: '#000000' },
          fadeOut: ne === ce ? cloneProject(clip.video.fadeOut) : { duration: 0, color: '#000000' },
        };
      }
      if (piece.audio) {
        piece.audio = {
          ...piece.audio,
          fadeIn: ns === cs ? clip.audio.fadeIn : 0,
          fadeOut: ne === ce ? clip.audio.fadeOut : 0,
          envelope: (clip.audio.envelope || [])
            .filter((pt) => pt.time >= localS - EPS && pt.time <= localE + EPS)
            .map((pt) => ({ time: pt.time - localS, value: pt.value })),
        };
      }
      // Эффекты следуют за материалом с пересчётом локального времени (п. 13.3).
      piece.effects = (clip.effects || [])
        .filter((fx) => fx.end > localS + EPS && fx.start < localE - EPS)
        .map((fx) => ({
          ...fx,
          start: Math.max(0, fx.start - localS),
          end: Math.min(localE - localS, fx.end - localS),
        }));
      kept.push(piece);
    }
    track.clips = kept;
    sortClips(track);
  }
  // Регионы: только пересечения с диапазоном переживают операцию (п. 11.3).
  next.regions = (next.regions || [])
    .map((rg) => {
      const ns = Math.max(rg.start, start);
      const ne = Math.min(rg.end, end);
      if (ne - ns <= EPS) return null;
      return { ...rg, start: ns - start, end: ne - start };
    })
    .filter(Boolean);
  dropOrphanRelations(next);
  return finish(next);
}

/**
 * closeGap — закрытие промежутка на дорожке (п. 10.2).
 * args: { trackId, at? | afterClipId? }
 */
export function closeGap(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
  const clips = [...(track.clips || [])].sort((a, b) => a.timelineStart - b.timelineStart);

  let gapStart = 0;
  let gapEnd = 0;
  if (args.afterClipId) {
    const f = clips.find((c) => c.id === args.afterClipId);
    if (!f) return fail('CLIP_NOT_FOUND', `клип «${args.afterClipId}» не найден на дорожке`);
    gapStart = clipTimelineEnd(f);
    const nextClip = clips.find((c) => c.timelineStart >= gapStart - EPS);
    gapEnd = nextClip ? nextClip.timelineStart : Infinity;
    if (gapEnd === Infinity) return fail('NO_GAP', 'после клипа нет материала для закрытия промежутка');
  } else if (typeof args.at === 'number') {
    const at = args.at;
    if (clips.some((c) => at > c.timelineStart + EPS && at < clipTimelineEnd(c) - EPS)) {
      return fail('NOT_A_GAP', 'позиция находится внутри клипа, а не в промежутке');
    }
    gapStart = 0;
    gapEnd = Infinity;
    for (const c of clips) {
      const e = clipTimelineEnd(c);
      if (e <= at + EPS) gapStart = Math.max(gapStart, e);
      if (c.timelineStart >= at - EPS && c.timelineStart < gapEnd) gapEnd = c.timelineStart;
    }
  } else {
    return fail('ARG_GAP', 'нужен at (время в промежутке) или afterClipId');
  }

  const gap = gapEnd - gapStart;
  if (!(gap > EPS) || gapEnd === Infinity) return fail('NO_GAP', 'промежуток не найден или пуст');

  const next = cloneProject(project);
  const nextTrack = findTrack(next, args.trackId);
  const deltas = new Map();
  for (const c of nextTrack.clips) {
    if (c.timelineStart >= gapEnd - EPS) deltas.set(c.id, -gap);
  }
  syncPartnerDeltas(next, deltas);
  const err = applyDeltas(next, deltas);
  if (err) return err;
  return finish(next);
}

/**
 * copyClips — описание выделения для буфера монтажа (п. 10.8). Буфер является
 * состоянием сессии и в проект не попадает. Входной проект не изменяется.
 * args: { clipIds }
 */
export function copyClips(project, args = {}) {
  const ids = args.clipIds || [];
  if (!ids.length) return fail('ARG_CLIP_IDS', 'clipIds — непустой массив');
  for (const id of ids) {
    if (!findClip(project, id)) return fail('CLIP_NOT_FOUND', `клип «${id}» не найден`);
  }
  const selected = [...expandWithLinks(project, ids)];
  const clips = [];
  let minStart = Infinity;
  for (const id of selected) {
    const f = findClip(project, id);
    clips.push({ trackId: f.track.id, clip: cloneProject(f.clip) });
    minStart = Math.min(minStart, f.clip.timelineStart);
  }
  const idSet = new Set(selected);
  const links = (project.links || [])
    .filter((l) => l.clipIds.every((id) => idSet.has(id)))
    .map((l) => cloneProject(l));
  const transitions = (project.transitions || [])
    .filter((tr) => idSet.has(tr.leftClipId) && idSet.has(tr.rightClipId))
    .map((tr) => cloneProject(tr));
  return { ok: true, payload: { minStart, clips, links, transitions } };
}

/**
 * pasteClips — вставка из буфера монтажа (п. 10.8): новые ID у всех объектов.
 * args: { payload, at, trackMap? } — trackMap: { исходная дорожка: целевая }.
 */
export function pasteClips(project, args = {}) {
  const payload = args.payload;
  if (!payload || !Array.isArray(payload.clips) || !payload.clips.length) {
    return fail('ARG_PAYLOAD', 'payload — содержимое буфера монтажа');
  }
  const at = args.at;
  if (typeof at !== 'number' || at < -EPS) return fail('ARG_AT', 'at — неотрицательное время вставки');
  const trackMap = args.trackMap || {};
  const delta = at - payload.minStart;

  for (const item of payload.clips) {
    const targetId = trackMap[item.trackId] || item.trackId;
    const track = findTrack(project, targetId);
    if (!track) return fail('TRACK_NOT_FOUND', `дорожка назначения «${targetId}» не найдена`);
    if (track.locked) return fail('TRACK_LOCKED', 'дорожка назначения заблокирована (п. 8.4)');
    if (!trackAccepts(track, item.clip.kind)) {
      return fail('CLIP_TRACK_COMPAT', `клип «${item.clip.kind}» несовместим с дорожкой назначения (п. 8.2)`);
    }
  }

  const next = cloneProject(project);
  const idMap = new Map();
  for (const item of payload.clips) idMap.set(item.clip.id, nextId('clip'));

  for (const item of payload.clips) {
    const targetId = trackMap[item.trackId] || item.trackId;
    const track = findTrack(next, targetId);
    const clip = cloneProject(item.clip);
    clip.id = idMap.get(item.clip.id);
    clip.timelineStart = item.clip.timelineStart + delta;
    clip.effects = (clip.effects || []).map((fx) => ({ ...fx, id: nextId('effect') }));
    track.clips.push(clip);
    sortClips(track);
  }
  for (const link of payload.links || []) {
    const clipIds = link.clipIds.map((id) => idMap.get(id)).filter(Boolean);
    if (clipIds.length === 2) {
      next.links.push({ ...cloneProject(link), id: nextId('link'), clipIds });
    }
  }
  for (const tr of payload.transitions || []) {
    const left = idMap.get(tr.leftClipId);
    const right = idMap.get(tr.rightClipId);
    if (!left || !right) continue;
    next.transitions.push({ ...cloneProject(tr), id: nextId('transition'), leftClipId: left, rightClipId: right });
  }

  const pairs = transitionPairs(next);
  for (const track of next.tracks) {
    if (hasIllegalOverlap(track.clips, pairs)) {
      return fail('CLIP_OVERLAP', `вставка создаёт недопустимое перекрытие на дорожке «${track.name || track.id}» (п. 8.3)`);
    }
  }
  const result = finish(next);
  return result.ok ? { ...result, pastedClipIds: [...idMap.values()] } : result;
}

/**
 * duplicateClips — дублирование (п. 10.2, 10.8): копии со своими ID сразу
 * после исходного блока либо в позиции at; связи и обработка копируются.
 * args: { clipIds, at? }
 */
export function duplicateClips(project, args = {}) {
  const ids = args.clipIds || [];
  if (!ids.length) return fail('ARG_CLIP_IDS', 'clipIds — непустой массив');
  for (const id of ids) {
    if (!findClip(project, id)) return fail('CLIP_NOT_FOUND', `клип «${id}» не найден`);
  }
  const selected = [...expandWithLinks(project, ids)];
  const copied = copyClips(project, { clipIds: selected });
  if (!copied.ok) return copied;
  let maxEnd = -Infinity;
  for (const id of selected) {
    const f = findClip(project, id);
    maxEnd = Math.max(maxEnd, clipTimelineEnd(f.clip));
  }
  const at = args.at != null ? args.at : maxEnd;
  return pasteClips(project, { payload: copied.payload, at });
}

/**
 * linkClips — повторное связывание (п. 9.1): один видеоклип и один аудиоклип
 * с совпадающими границами и совместимой скоростью.
 * args: { clipIds: [videoClipId, audioClipId] }
 */
export function linkClips(project, args = {}) {
  const [aId, bId] = args.clipIds || [];
  if (!aId || !bId || aId === bId) return fail('ARG_CLIP_IDS', 'нужны два различных clipIds');
  const fa = findClip(project, aId);
  const fb = findClip(project, bId);
  if (!fa || !fb) return fail('CLIP_NOT_FOUND', 'клипы для связывания должны существовать');
  const kinds = new Set([fa.clip.kind, fb.clip.kind]);
  if (!(kinds.has('video') && kinds.has('audio'))) {
    return fail('LINK_KINDS', 'связь объединяет один видеоклип и один аудиоклип (п. 9)');
  }
  if (linkOfClip(project, aId) || linkOfClip(project, bId)) {
    return fail('LINK_MULTI', 'клип уже принадлежит связи; предварительно разъедините');
  }
  const speedA = fa.clip.kind === 'image' ? 1 : fa.clip.speed;
  const speedB = fb.clip.kind === 'image' ? 1 : fb.clip.speed;
  const aligned = Math.abs(fa.clip.timelineStart - fb.clip.timelineStart) <= EPS
    && Math.abs(clipTimelineDuration(fa.clip) - clipTimelineDuration(fb.clip)) <= EPS
    && Math.abs(speedA - speedB) <= EPS;
  if (!aligned) {
    return fail('LINK_INCONSISTENT', 'повторное связывание требует совпадающих временных границ и совместимой скорости (п. 9.1)');
  }
  const next = cloneProject(project);
  next.links.push({ id: nextId('link'), clipIds: [aId, bId], ext: {} });
  return finish(next);
}

/** unlinkClips — разъединение удаляет только объект связи (п. 9.1). */
export function unlinkClips(project, args = {}) {
  const link = args.linkId
    ? (project.links || []).find((l) => l.id === args.linkId)
    : linkOfClip(project, args.clipId);
  if (!link) return fail('LINK_NOT_FOUND', 'связь не найдена');
  const next = cloneProject(project);
  next.links = next.links.filter((l) => l.id !== link.id);
  return finish(next);
}

/* ═══════════════════════════════════════════════════════════
   Операции CORE-03: состояние клипов, обработка, переходы, регионы
   ═══════════════════════════════════════════════════════════ */

/** setClipEnabled — включение и отключение клипа (п. 10.2). */
export function setClipEnabled(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const next = cloneProject(project);
  findClip(next, args.clipId).clip.enabled = args.enabled !== false;
  return finish(next);
}

/**
 * setClipSpeed — изменение скорости (п. 10.7). Исходная выборка сохраняется,
 * изменяется длительность на таймлайне. Связанная пара меняет скорость
 * одинаково (п. 9.1); огибающая и интервалы эффектов масштабируются
 * пропорционально (п. 12.2). Ripple сдвигает последующие клипы на разницу
 * длительностей; без Ripple сокращение оставляет промежуток, увеличение
 * разрешается только при свободном пространстве.
 * args: { clipId, speed, ripple: 'none'|'target'|'all' }
 */
export function setClipSpeed(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  const speed = args.speed;
  if (!isNum(speed) || speed < SPEED_MIN - EPS || speed > SPEED_MAX + EPS) {
    return fail('CLIP_SPEED', `speed — в рабочем диапазоне v1: ${SPEED_MIN}..${SPEED_MAX} (п. 13.2)`);
  }
  const partnerId = linkedPartnerId(project, args.clipId);
  const group = partnerId ? [args.clipId, partnerId] : [args.clipId];
  const locked = assertUnlocked(project, group);
  if (locked) return locked;

  const next = cloneProject(project);
  const ripple = args.ripple || 'none';
  const deltas = new Map();
  let deltaDur = 0;
  const oldEnds = new Map();

  for (const id of group) {
    const f = findClip(next, id);
    const c = f.clip;
    if (c.kind === 'image') return fail('IMAGE_SPEED', 'изображение не имеет скорости (п. 6.6)');
    const oldDur = clipTimelineDuration(c);
    const newDur = (c.sourceOut - c.sourceIn) / speed;
    deltaDur = newDur - oldDur;
    oldEnds.set(id, c.timelineStart + oldDur);
    c.speed = speed;
    const k = newDur / oldDur;
    if (c.audio && Array.isArray(c.audio.envelope)) {
      c.audio.envelope = c.audio.envelope.map((pt) => ({ ...pt, time: pt.time * k }));
    }
    c.effects = (c.effects || []).map((fx) => ({ ...fx, start: fx.start * k, end: fx.end * k }));
  }

  if (ripple !== 'none') {
    const affectedTracks = ripple === 'all'
      ? new Set(next.tracks.map((t) => t.id))
      : new Set(group.map((id) => findClip(next, id).track.id));
    for (const track of next.tracks) {
      if (!affectedTracks.has(track.id)) continue;
      const groupOnTrack = [...oldEnds.entries()].find(([id]) => findClip(next, id).track.id === track.id);
      const after = groupOnTrack ? groupOnTrack[1] : Infinity;
      for (const c of track.clips) {
        if (c.timelineStart >= after - EPS && !group.includes(c.id)) deltas.set(c.id, deltaDur);
      }
    }
  } else if (deltaDur > EPS) {
    // Увеличение без Ripple требует свободного пространства (п. 10.7).
    for (const id of group) {
      const f = findClip(next, id);
      const newEnd = f.clip.timelineStart + clipTimelineDuration(f.clip);
      const nextClip = f.track.clips
        .filter((c) => c.id !== id && c.timelineStart > f.clip.timelineStart)
        .sort((a, b) => a.timelineStart - b.timelineStart)[0];
      if (nextClip && nextClip.timelineStart < newEnd - EPS) {
        return fail('SPEED_NO_SPACE', 'увеличение длительности без Ripple требует свободного пространства (п. 10.7)');
      }
    }
  }

  syncPartnerDeltas(next, deltas);
  const err = applyDeltas(next, deltas);
  if (err) return err;
  return finish(next);
}

/** setClipVideo — видеопараметры клипа (п. 13.1): fit, rotation, flip, fade. */
export function setClipVideo(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  if (!found.clip.video) return fail('CLIP_VIDEO_BLOCK', 'клип не содержит блока video');
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const patch = args.patch || {};
  const next = cloneProject(project);
  const v = findClip(next, args.clipId).clip.video;
  for (const key of ['fit', 'rotation', 'flipX', 'flipY']) {
    if (patch[key] !== undefined) v[key] = patch[key];
  }
  for (const side of ['fadeIn', 'fadeOut']) {
    if (patch[side] !== undefined) {
      v[side] = {
        duration: patch[side].duration ?? v[side].duration,
        color: patch[side].color ?? v[side].color,
      };
    }
  }
  return finish(next);
}

/** setClipAudio — аудиопараметры клипа (п. 12.1): gain, mute, fade. */
export function setClipAudio(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  if (!found.clip.audio) return fail('CLIP_AUDIO_BLOCK', 'клип не содержит блока audio');
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const patch = args.patch || {};
  const next = cloneProject(project);
  const a = findClip(next, args.clipId).clip.audio;
  for (const key of ['gain', 'muted', 'fadeIn', 'fadeOut']) {
    if (patch[key] !== undefined) a[key] = patch[key];
  }
  return finish(next);
}

/** setEnvelope — установка огибающей громкости (п. 12.2). */
export function setEnvelope(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  if (!found.clip.audio) return fail('CLIP_AUDIO_BLOCK', 'огибающая — только аудиоклип (п. 12.2)');
  const envelope = args.envelope;
  if (!Array.isArray(envelope)) return fail('ENVELOPE_SHAPE', 'envelope — массив точек {time, value}');
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const next = cloneProject(project);
  findClip(next, args.clipId).clip.audio.envelope = cloneProject(envelope);
  return finish(next);
}

/* ─── Интервалы эффектов ─── */

/** addEffect — добавление обработки к клипу (п. 10.2, 13.3). */
export function addEffect(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  if (!isNum(args.start) || !isNum(args.end) || args.end <= args.start) {
    return fail('EFFECT_INTERVAL', 'интервал эффекта: start >= 0, end > start (локальное время клипа)');
  }
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const next = cloneProject(project);
  const clip = findClip(next, args.clipId).clip;
  clip.effects.push({
    id: args.effectId || nextId('effect'),
    type: args.type,
    version: args.version != null ? args.version : 1,
    enabled: args.enabled !== false,
    start: args.start,
    end: args.end,
    params: cloneProject(args.params || {}),
    ext: cloneProject(args.ext || {}),
  });
  return finish(next);
}

/** updateEffect — изменение обработки (п. 10.2). */
export function updateEffect(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const next = cloneProject(project);
  const clip = findClip(next, args.clipId).clip;
  const fx = (clip.effects || []).find((x) => x.id === args.effectId);
  if (!fx) return fail('EFFECT_NOT_FOUND', `эффект «${args.effectId}» не найден у клипа`);
  const patch = args.patch || {};
  for (const key of ['type', 'enabled', 'start', 'end', 'version']) {
    if (patch[key] !== undefined) fx[key] = patch[key];
  }
  if (patch.params !== undefined) fx.params = cloneProject(patch.params);
  return finish(next);
}

/** removeEffect — удаление обработки (п. 10.2). */
export function removeEffect(project, args = {}) {
  const found = findClip(project, args.clipId);
  if (!found) return fail('CLIP_NOT_FOUND', `клип «${args.clipId}» не найден`);
  const locked = assertUnlocked(project, [args.clipId]);
  if (locked) return locked;
  const next = cloneProject(project);
  const clip = findClip(next, args.clipId).clip;
  const before = (clip.effects || []).length;
  clip.effects = (clip.effects || []).filter((x) => x.id !== args.effectId);
  if (clip.effects.length === before) return fail('EFFECT_NOT_FOUND', `эффект «${args.effectId}» не найден у клипа`);
  return finish(next);
}

/* ─── Регионы (п. 11) ─── */

/** addRegion — создание региона (start >= 0, end > start, п. 11.2). */
export function addRegion(project, args = {}) {
  const next = cloneProject(project);
  const region = {
    id: args.regionId || nextId('region'),
    name: args.name != null ? args.name : 'Регион',
    color: args.color != null ? args.color : '#3B82F6',
    start: args.start,
    end: args.end,
    ext: cloneProject(args.ext || {}),
  };
  next.regions.push(region);
  const result = finish(next);
  return result.ok ? { ...result, regionId: region.id } : result;
}

/** updateRegion — изменение региона (п. 10.2). */
export function updateRegion(project, args = {}) {
  const next = cloneProject(project);
  const rg = (next.regions || []).find((r) => r.id === args.regionId);
  if (!rg) return fail('REGION_NOT_FOUND', `регион «${args.regionId}» не найден`);
  const patch = args.patch || {};
  for (const key of ['name', 'color', 'start', 'end']) {
    if (patch[key] !== undefined) rg[key] = patch[key];
  }
  return finish(next);
}

/** removeRegion — удаление региона не удаляет материал (п. 11.2). */
export function removeRegion(project, args = {}) {
  const next = cloneProject(project);
  const before = (next.regions || []).length;
  next.regions = (next.regions || []).filter((r) => r.id !== args.regionId);
  if (next.regions.length === before) return fail('REGION_NOT_FOUND', `регион «${args.regionId}» не найден`);
  return finish(next);
}

/* ─── Геометрия переходов (п. 14) ─── */

/**
 * setTransition — создание и изменение перехода (п. 14.2, 14.3).
 * Перекрытие создаётся из существующего материала: правый клип и последующие
 * клипы затронутой последовательности сдвигаются влево; связанные аудио-
 * компоненты сдвигаются вместе с видео; независимые дорожки не изменяются.
 * args: { trackId, leftClipId, rightClipId, type?, duration, direction?, audioCrossfade? }
 */
export function setTransition(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  if (track.type !== 'video') return fail('TRANSITION_TRACK', 'переход создаётся на видеодорожке (п. 14.3)');
  if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
  const left = findClip(project, args.leftClipId);
  const right = findClip(project, args.rightClipId);
  if (!left || !right || left.track.id !== track.id || right.track.id !== track.id) {
    return fail('TRANSITION_CLIPS', 'оба участника — клипы указанной дорожки');
  }
  if (!(left.clip.timelineStart < right.clip.timelineStart)) {
    return fail('TRANSITION_ORDER', 'левый клип начинается раньше правого');
  }
  const duration = args.duration;
  if (!isNum(duration) || duration <= 0) return fail('TRANSITION_DURATION', 'duration — положительное число');

  const next = cloneProject(project);
  const existing = (next.transitions || []).find(
    (tr) => tr.leftClipId === args.leftClipId && tr.rightClipId === args.rightClipId
  );
  const occupied = (clipId) => (next.transitions || [])
    .filter((tr) => tr.id !== (existing && existing.id) && (tr.leftClipId === clipId || tr.rightClipId === clipId))
    .reduce((sum, tr) => sum + tr.duration, 0);
  const availLeft = clipTimelineDuration(left.clip) - MIN_CLIP_DURATION - occupied(left.clip.id);
  const availRight = clipTimelineDuration(right.clip) - MIN_CLIP_DURATION - occupied(right.clip.id);
  if (duration > availLeft + EPS || duration > availRight + EPS) {
    return fail('TRANSITION_AVAILABLE', 'длительность перехода превышает доступную длительность участника за вычетом минимальной и занятых перекрытий (п. 14.3)');
  }

  const leftEnd = clipTimelineEnd(left.clip);
  if (!existing && Math.abs(right.clip.timelineStart - leftEnd) > EPS) {
    return fail('TRANSITION_ADJACENT', 'переход создаётся между соседними стыкующимися клипами (п. 14.3)');
  }

  // Правый клип и последующие сдвигаются влево; связанные аудио — вместе (п. 14.3).
  const targetStart = leftEnd - duration;
  const shift = targetStart - right.clip.timelineStart;
  if (Math.abs(shift) > EPS) {
    const deltas = new Map();
    for (const c of track.clips) {
      if (c.timelineStart >= right.clip.timelineStart - EPS) deltas.set(c.id, shift);
    }
    syncPartnerDeltas(next, deltas);
    const err = applyDeltas(next, deltas);
    if (err) return err;
  }

  if (existing) {
    if (args.type !== undefined) existing.type = args.type;
    if (args.direction !== undefined) existing.direction = args.direction;
    if (args.audioCrossfade !== undefined) existing.audioCrossfade = args.audioCrossfade === true;
    existing.duration = duration;
  } else {
    next.transitions.push({
      id: nextId('transition'),
      trackId: track.id,
      leftClipId: args.leftClipId,
      rightClipId: args.rightClipId,
      type: args.type || 'dissolve',
      duration,
      direction: args.direction != null ? args.direction : 'left',
      audioCrossfade: args.audioCrossfade !== false,
      ext: {},
    });
  }
  return finish(next);
}

/**
 * removeTransition — удаление перехода: исходный стык восстанавливается
 * с обратным сдвигом (п. 14.3).
 * args: { transitionId } либо { leftClipId, rightClipId }
 */
export function removeTransition(project, args = {}) {
  const tr = (project.transitions || []).find((t) => t.id === args.transitionId)
    || (project.transitions || []).find((t) => t.leftClipId === args.leftClipId && t.rightClipId === args.rightClipId);
  if (!tr) return fail('TRANSITION_NOT_FOUND', 'переход не найден');
  const next = cloneProject(project);
  const left = findClip(next, tr.leftClipId);
  const right = findClip(next, tr.rightClipId);
  if (left && right) {
    const deltas = new Map();
    for (const c of right.track.clips) {
      if (c.timelineStart >= right.clip.timelineStart - EPS) deltas.set(c.id, tr.duration);
    }
    syncPartnerDeltas(next, deltas);
    const err = applyDeltas(next, deltas);
    if (err) return err;
  }
  next.transitions = next.transitions.filter((t) => t.id !== tr.id);
  return finish(next);
}

/* ─── Дорожки и настройки проекта (п. 8.1, 10.2) ─── */

function renumberTrackOrder(tracksOfType, movedId, newOrder) {
  const sorted = [...tracksOfType].sort((a, b) => a.order - b.order);
  const moved = sorted.find((t) => t.id === movedId);
  const rest = sorted.filter((t) => t.id !== movedId);
  const pos = Math.max(0, Math.min(rest.length, newOrder));
  rest.splice(pos, 0, moved);
  rest.forEach((t, i) => { t.order = i; });
}

/** addTrack — добавление дорожки (order уникален в пределах типа, п. 8.1).
 * Имя по умолчанию — нумерованное («Видео 2»/«Аудио 2»): номер слоя
 * показывает пару V2↔A2 (п. 8.1 «N-я видео → N-я аудио»). */
export function addTrack(project, args = {}) {
  const type = args.type;
  if (type !== 'video' && type !== 'audio') return fail('TRACK_TYPE', 'type должен быть video|audio');
  const next = cloneProject(project);
  const count = next.tracks.filter((t) => t.type === type).length;
  const autoName = `${type === 'video' ? 'Видео' : 'Аудио'} ${count + 1}`;
  const track = createTrack({ type, name: args.name != null ? args.name : autoName, id: args.trackId || nextId('track') });
  next.tracks.push(track);
  const sameType = next.tracks.filter((t) => t.type === type);
  renumberTrackOrder(sameType, track.id, isNum(args.order) ? args.order : sameType.length - 1);
  const result = finish(next);
  return result.ok ? { ...result, trackId: track.id } : result;
}

/** removeTrack — удаление дорожки с её клипами; связи и переходы удаляются атомарно. */
export function removeTrack(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
  const next = cloneProject(project);
  next.tracks = next.tracks.filter((t) => t.id !== args.trackId);
  dropOrphanRelations(next);
  return finish(next);
}

/** updateTrack — имя, доступность, блокировка, громкость (п. 10.2). */
export function updateTrack(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  const next = cloneProject(project);
  const t = findTrack(next, args.trackId);
  const patch = args.patch || {};
  for (const key of ['name', 'enabled', 'locked', 'gain', 'muted']) {
    if (patch[key] !== undefined) t[key] = patch[key];
  }
  return finish(next);
}

/** reorderTrack — изменение порядка дорожки (п. 10.2). */
export function reorderTrack(project, args = {}) {
  const track = findTrack(project, args.trackId);
  if (!track) return fail('TRACK_NOT_FOUND', `дорожка «${args.trackId}» не найдена`);
  if (track.locked) return fail('TRACK_LOCKED', 'дорожка заблокирована (п. 8.4)');
  if (!isNum(args.order)) return fail('TRACK_ORDER', 'order — целое число');
  const next = cloneProject(project);
  const sameType = next.tracks.filter((t) => t.type === track.type);
  renumberTrackOrder(sameType, args.trackId, Math.round(args.order));
  return finish(next);
}

/** setProjectSettings — параметры проекта (п. 10.2): холст, частота кадров, фон. */
export function setProjectSettings(project, args = {}) {
  const next = cloneProject(project);
  const patch = args.patch || {};
  const s = next.settings;
  if (patch.canvas !== undefined) s.canvas = { ...s.canvas, ...patch.canvas };
  if (patch.frameRate !== undefined) s.frameRate = { ...patch.frameRate };
  if (patch.sampleRate !== undefined) s.sampleRate = patch.sampleRate;
  if (patch.background !== undefined) s.background = patch.background;
  return finish(next);
}

/** setExportSettings — параметры экспорта (п. 10.2). */
export function setExportSettings(project, args = {}) {
  const next = cloneProject(project);
  const patch = args.patch || {};
  if (patch.preset !== undefined) next.export.preset = patch.preset;
  return finish(next);
}

/* ─── Ассеты (п. 6.4, 6.5, 10.2) ─── */

/**
 * importAssets — добавление описаний источников (п. 10.2). Медиа не читаются:
 * операция переносит только описания; импорт файлов — STAGE 04.
 * args: { assets: [созданные createAsset или сырые описания] }
 */
export function importAssets(project, args = {}) {
  const list = args.assets;
  if (!Array.isArray(list) || list.length === 0) {
    return fail('ARG_ASSETS', 'assets — непустой массив описаний источников');
  }
  const next = cloneProject(project);
  if (!Array.isArray(next.assets)) next.assets = [];
  const ids = [];
  for (const desc of list) {
    if (!desc || typeof desc !== 'object' || !ASSET_KINDS_LOCAL.includes(desc.kind)) {
      return fail('ASSET_KIND', `kind должен быть video|audio|image, получено «${desc && desc.kind}»`);
    }
    const asset = createAsset({ ...desc, id: desc.id || nextId('asset') });
    if (next.assets.some((a) => a.id === asset.id)) {
      return fail('ASSET_EXISTS', `ассет «${asset.id}» уже существует`);
    }
    next.assets.push(asset);
    ids.push(asset.id);
  }
  const result = finish(next);
  return result.ok ? { ...result, assetIds: ids } : result;
}

/**
 * removeAsset — удаление ассета с сохранением клипов offline (п. 10.2).
 * Клипы сохраняют геометрию и ссылку assetId; валидатор помечает их
 * предупреждением CLIP_OFFLINE до relinkAsset.
 */
export function removeAsset(project, args = {}) {
  const next = cloneProject(project);
  const before = (next.assets || []).length;
  next.assets = (next.assets || []).filter((a) => a.id !== args.assetId);
  if (next.assets.length === before) {
    return fail('ASSET_NOT_FOUND', `ассет «${args.assetId}» не найден`);
  }
  return finish(next);
}

/**
 * relinkAsset — замена ссылки источника (п. 10.2, 6.5): описание источника
 * уточняется БЕЗ изменения существующих ссылок клипов. Если ассет отсутствует
 * (клипы offline), описание восстанавливается под прежним ID.
 * args: { assetId, kind?, name?, source?, streams?, duration?, fingerprint?, metadata? }
 */
export function relinkAsset(project, args = {}) {
  const next = cloneProject(project);
  let asset = (next.assets || []).find((a) => a.id === args.assetId);
  if (!asset) {
    // Восстановление offline-клипов: прежний ID, новое описание источника.
    if (!ASSET_KINDS_LOCAL.includes(args.kind)) {
      return fail('ASSET_NOT_FOUND', `ассет «${args.assetId}» отсутствует; для восстановления offline-клипов укажите kind`);
    }
    asset = createAsset({ ...args, id: args.assetId });
    if (!Array.isArray(next.assets)) next.assets = [];
    next.assets.push(asset);
  } else {
    // Частичное уточнение: неизвестные поля ассета сохраняются (п. 6.3).
    if (args.name !== undefined) asset.name = args.name;
    if (args.source !== undefined) {
      asset.source = {
        ...asset.source,
        ...args.source,
        ext: args.source.ext !== undefined ? cloneProject(args.source.ext) : asset.source.ext,
      };
    }
    if (args.streams !== undefined) {
      asset.streams = args.streams.map((s) => createStream({ ...s, id: s.id || undefined }));
    }
    if (args.duration !== undefined) asset.duration = args.duration;
    if (args.fingerprint !== undefined) asset.fingerprint = { ...args.fingerprint };
    if (args.metadata !== undefined) asset.metadata = args.metadata;
  }
  // Валидатор проверит ссылки потоков клипов: несовпадение потоков отклонит операцию.
  return finish(next);
}

const ASSET_KINDS_LOCAL = ['video', 'audio', 'image'];

/* ─── Составные операции (атомарно, одним шагом истории) ─── */

/**
 * runComposite — последовательное атомарное применение операций (п. 10.1):
 * либо все шаги выполняются, либо не выполняется ни один; вход не мутируется.
 * steps: [{ op, args }, ...]
 */
export function runComposite(project, steps = []) {
  if (!Array.isArray(steps) || steps.length === 0) {
    return fail('ARG_STEPS', 'steps — непустой массив шагов {op, args}');
  }
  let current = project;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    const res = runOperation(current, step.op, step.args);
    if (!res.ok) {
      return {
        ok: false,
        errors: res.errors.map((e) => ({ ...e, path: e.path ? `steps[${i}].${e.path}` : `steps[${i}]` })),
      };
    }
    if (!res.project) return fail('COMPOSITE_RESULT', `шаг «${step.op}» не возвращает проект`);
    current = res.project;
  }
  return { ok: true, project: current };
}

/* ─── Единая точка выполнения (п. 10.2) ─── */

const REGISTRY = {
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
  importAssets,
  removeAsset,
  relinkAsset,
};

export const OPERATION_NAMES = Object.keys(REGISTRY);

/**
 * Выполнение именованной операции: (project, arguments) → newProject
 * либо структурированная ошибка. Входной проект не изменяется.
 */
export function runOperation(project, name, args) {
  const op = REGISTRY[name];
  if (!op) return fail('OP_UNKNOWN', `неизвестная операция «${name}»`);
  return op(project, args || {});
}
