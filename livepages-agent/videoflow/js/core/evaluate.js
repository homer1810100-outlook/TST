/**
 * VideoFlow — оценка активного состояния проекта (STAGE 02, CORE-03).
 * Чистая функция состояния проекта в момент времени: активные клипы,
 * преобразование времени источника (п. 7.3) и итоговая громкость (п. 12.3):
 *
 *   OutputGain = clipGain × trackGain × envelopeValue
 *              × fadeInFactor × fadeOutFactor × transitionFactor
 *
 * При отключённом клипе, дорожке или mute значение равно нулю.
 * Громкость монитора НЕ входит в оценку (п. 12.3) и применяется только
 * при прослушивании.
 */

import { clipTimelineDuration, clipTimelineEnd, envelopeValueAt, EPS } from './time.js?v=vf20261226f';

function fadeFactor(duration, elapsedFromEdge) {
  if (!duration || duration <= EPS) return 1;
  return Math.min(1, Math.max(0, elapsedFromEdge / duration));
}

/**
 * Коэффициент перехода для участника в момент time (п. 14.4):
 * аудиокроссфейд — линейный; без него переключение в середине перехода.
 * Связанные аудиокомпоненты получают тот же коэффициент, что и их видео
 * (перекрытие звука — производное от перехода, п. 14.3/14.4).
 */
function linkedTo(project, clipId, targetId) {
  if (clipId === targetId) return true;
  for (const link of project.links || []) {
    const ids = link.clipIds || [];
    if (ids.includes(clipId) && ids.includes(targetId)) return true;
  }
  return false;
}

function transitionFactor(project, clip, time) {
  for (const tr of project.transitions || []) {
    const isLeft = linkedTo(project, clip.id, tr.leftClipId);
    const isRight = linkedTo(project, clip.id, tr.rightClipId);
    if (!isLeft && !isRight) continue;
    const left = findClipById(project, tr.leftClipId);
    const right = findClipById(project, tr.rightClipId);
    if (!left || !right) continue;
    const tStart = right.timelineStart;
    const tEnd = tStart + tr.duration;
    if (time < tStart - EPS || time > tEnd + EPS) continue;
    const p = Math.min(1, Math.max(0, (time - tStart) / Math.max(tr.duration, EPS)));
    if (tr.audioCrossfade) return isLeft ? 1 - p : p;
    // Без аудиокроссфейда — переключение звука в середине перехода.
    const leftActive = p < 0.5;
    return (isLeft && leftActive) || (!isLeft && !leftActive) ? 1 : 0;
  }
  return 1;
}

function findClipById(project, clipId) {
  for (const track of project.tracks || []) {
    const clip = (track.clips || []).find((c) => c.id === clipId);
    if (clip) return clip;
  }
  return null;
}

/**
 * Итоговая громкость клипа в момент времени (п. 12.3).
 * Клип задаётся вместе с дорожкой; time — координата проекта.
 */
export function effectiveGain(project, track, clip, time, overrides) {
  if (track.enabled === false) return 0;
  if (clip.enabled === false) return 0;
  const audio = clip.audio || {};
  if (audio.muted === true) return 0;
  if (track.type === 'audio' && track.muted === true) return 0;

  const local = time - clip.timelineStart;
  const dur = clipTimelineDuration(clip);
  // Предпросмотр громкостей (без изменения проекта): overrides подменяют
  // входы формулы — сама формула п. 12.3 не меняется.
  const ovClip = overrides && overrides.clipGains && overrides.clipGains[clip.id];
  const ovTrack = overrides && overrides.trackGains && overrides.trackGains[track.id];
  const clipGain = typeof ovClip === 'number' ? ovClip
    : (typeof audio.gain === 'number' ? audio.gain : 1);
  const trackGain = track.type === 'audio'
    ? (typeof ovTrack === 'number' ? ovTrack
      : (typeof track.gain === 'number' ? track.gain : 1))
    : 1;
  const envelope = overrides && overrides.envelopes && overrides.envelopes[clip.id] !== undefined
    ? envelopeValueAt(overrides.envelopes[clip.id], local)
    : envelopeValueAt(audio.envelope || [], local);
  const ovFade = overrides && overrides.fades && overrides.fades[clip.id];
  const fadeIn = fadeFactor(ovFade && ovFade.fadeIn != null ? ovFade.fadeIn : (audio.fadeIn || 0), local);
  const fadeOut = fadeFactor(ovFade && ovFade.fadeOut != null ? ovFade.fadeOut : (audio.fadeOut || 0), dur - local);
  const transition = transitionFactor(project, clip, time);
  return clipGain * trackGain * envelope * fadeIn * fadeOut * transition;
}

/**
 * Оценка проекта в координате проекта time.
 * Возвращает активные по времени клипы каждой дорожки с преобразованным
 * временем источника и итоговой громкостью.
 */
export function evaluateProject(project, time, overrides) {
  const t = typeof time === 'number' ? time : 0;
  const tracks = (project.tracks || []).map((track) => {
    const active = [];
    for (const clip of track.clips || []) {
      const start = clip.timelineStart;
      const end = clipTimelineEnd(clip);
      // Полуоткрытый интервал [start, end) — п. 7.1.
      if (t < start - EPS || t >= end - EPS) continue;
      const local = t - start;
      const isImage = clip.kind === 'image';
      const speed = isImage ? 1 : (clip.speed > 0 ? clip.speed : 1);
      const sourceTime = isImage ? local : clip.sourceIn + local * speed;
      active.push({
        clip,
        timelineStart: start,
        timelineEnd: end,
        localTime: local,
        sourceTime,
        gain: effectiveGain(project, track, clip, t, overrides),
      });
    }
    return {
      id: track.id,
      type: track.type,
      name: track.name,
      enabled: track.enabled !== false,
      locked: track.locked === true,
      gain: track.type === 'audio' && typeof track.gain === 'number' ? track.gain : 1,
      muted: track.type === 'audio' && track.muted === true,
      active,
    };
  });
  return {
    time: t,
    tracks,
    /**
     * Активные видеоклипы сверху вниз: videoStack[0] — верхний (видимый) слой.
     * Выключенные дорожки/клипы (enabled === false) в вывод не попадают —
     * они не участвуют в композиции (в active остаются с gain 0, FIX-5).
     */
    videoStack: tracks
      .filter((tr) => tr.type === 'video' && tr.enabled !== false)
      .flatMap((tr) => tr.active.filter((item) => item.clip.enabled !== false))
      .reverse(),
  };
}
