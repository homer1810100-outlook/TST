/**
 * VideoFlow — единый модуль временной математики (контракт, раздел 7).
 * Только чистые функции. Дублирование этих формул в UI/Playback/Adapters запрещено.
 */

export const EPS = 0.000001;
export const MIN_CLIP_DURATION = 0.01;

/** Длительность одного кадра проекта: den / num. */
export function frameDuration(frameRate) {
  const num = (frameRate && frameRate.num) || 30;
  const den = (frameRate && frameRate.den) || 1;
  return den / num;
}

/** Длительность выборки источника (для изображения — заданная длительность показа). */
export function clipSourceDuration(clip) {
  if (clip.kind === 'image') return clip.sourceOut;
  return clip.sourceOut - clip.sourceIn;
}

/** Длительность клипа на таймлайне с учётом скорости. */
export function clipTimelineDuration(clip) {
  if (clip.kind === 'image') return clip.sourceOut;
  const speed = clip.speed > 0 ? clip.speed : 1;
  return (clip.sourceOut - clip.sourceIn) / speed;
}

/** Конец клипа в координатах проекта: timelineStart + timelineDuration. */
export function clipTimelineEnd(clip) {
  return clip.timelineStart + clipTimelineDuration(clip);
}

/** Длительность проекта — максимальный timelineEnd всех клипов (регионы не учитываются). */
export function projectDuration(project) {
  let max = 0;
  const tracks = project && project.tracks ? project.tracks : [];
  for (const track of tracks) {
    const clips = track.clips || [];
    for (const clip of clips) {
      const end = clipTimelineEnd(clip);
      if (end > max) max = end;
    }
  }
  return max;
}

/** Локальное время клипа на таймлайне. */
export function localTime(clip, projectTime) {
  return projectTime - clip.timelineStart;
}

/** Время источника для позиции проекта: sourceIn + localTime × speed. */
export function sourceTime(clip, projectTime) {
  const lt = localTime(clip, projectTime);
  if (clip.kind === 'image') return lt;
  const speed = clip.speed > 0 ? clip.speed : 1;
  return clip.sourceIn + lt * speed;
}

/** Обратное преобразование: позиция проекта для времени источника. */
export function projectTimeForSource(clip, srcTime) {
  if (clip.kind === 'image') return clip.timelineStart + srcTime;
  const speed = clip.speed > 0 ? clip.speed : 1;
  return clip.timelineStart + (srcTime - clip.sourceIn) / speed;
}

/**
 * Значение огибающей громкости в локальном времени клипа (п. 12.2):
 * линейная интерполяция между точками; вне диапазона точек удерживается
 * ближайшее значение; пустая огибающая равна 1.
 * Единственная точка расчёта — дублирование формулы запрещено.
 */
export function envelopeValueAt(envelope, t) {
  if (!Array.isArray(envelope) || envelope.length === 0) return 1;
  const first = envelope[0];
  if (t <= first.time) return first.value;
  const last = envelope[envelope.length - 1];
  if (t >= last.time) return last.value;
  for (let i = 1; i < envelope.length; i += 1) {
    const a = envelope[i - 1];
    const b = envelope[i];
    if (t <= b.time) {
      const span = b.time - a.time;
      if (span <= EPS) return b.value;
      return a.value + ((b.value - a.value) * (t - a.time)) / span;
    }
  }
  return last.value;
}

function pad(n, width) {
  const s = String(Math.floor(n));
  return s.length >= width ? s : '0'.repeat(width - s.length) + s;
}

/**
 * Формат таймкода: 00:01:24.350
 * opts.forceHours — всегда показывать часы; иначе часы скрываются при нуле
 * (компактные индикаторы, раздел 23.4).
 */
export function formatTimecode(seconds, opts = {}) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  const ms = Math.round((s - Math.floor(s)) * 1000);
  let total = Math.floor(s);
  let msAdj = ms;
  if (msAdj >= 1000) { total += 1; msAdj -= 1000; }
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const time = `${pad(m, 2)}:${pad(sec, 2)}.${pad(msAdj, 3)}`;
  if (h > 0 || opts.forceHours) return `${pad(h, 2)}:${time}`;
  return time;
}

/**
 * Разбор ввода времени: таймкод «00:01:24.350» / «01:24.350» либо число секунд.
 * Возвращает null при некорректном вводе.
 */
export function parseTime(text) {
  if (text == null) return null;
  const raw = String(text).trim().replace(',', '.');
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return parseFloat(raw);
  const parts = raw.split(':');
  if (parts.length < 2 || parts.length > 3) return null;
  let total = 0;
  for (const part of parts) {
    if (!/^\d+(\.\d+)?$/.test(part.trim())) return null;
    total = total * 60 + parseFloat(part.trim());
  }
  return total;
}
