/**
 * VideoFlow — единое преобразование «время ↔ координаты» таймлайна (STAGE 03, TL-01;
 * используется уже в STAGE 01 для визуального фундамента).
 * Формулы времени берутся только из core/time.js.
 */

import { frameDuration, projectDuration, EPS } from '../../core/time.js?v=vf20261226f';

export function createGeometry() {
  const geo = {
    pxPerSec: 60,
    scrollX: 0, // смещение видимой области в пикселях
    scrollY: 0,

    t2x(t) {
      return t * geo.pxPerSec - geo.scrollX;
    },
    x2t(x) {
      return (x + geo.scrollX) / geo.pxPerSec;
    },

    /** Масштаб относительно курсора: позиция под курсором остаётся неподвижной (п. 19.8). */
    zoomAt(cursorX, factor, viewportW, project, playhead = 0) {
      const t = geo.x2t(cursorX);
      const min = geo.minZoom(viewportW, project);
      const max = geo.maxZoom(project);
      geo.pxPerSec = Math.min(max, Math.max(min, geo.pxPerSec * factor));
      geo.scrollX = t * geo.pxPerSec - cursorX;
      geo.clampScroll(viewportW, project, playhead);
    },

    /**
     * Минимальный масштаб (наибольшее отдаление) рассчитывается динамически:
     * любой проект (в т.ч. многочасовой) всегда вписывается (п. 19.8).
     * Граница никогда не превышает maxZoom — иначе короткие проекты
     * «залипают» между min и max.
     */
    minZoom(viewportW, project) {
      const duration = Math.max(projectDuration(project), 1);
      return Math.min(0.01, (viewportW * 0.8) / duration);
    },

    /** Максимальный масштаб позволяет различать интервалы порядка длительности кадра. */
    maxZoom(project) {
      const fd = frameDuration(project?.settings?.frameRate);
      return Math.min(12 / fd, 4000);
    },

    /**
     * Временны́й охват, отображаемый обзорной полосой и шириной контента:
     * покрывает проект, видимую область и позицию плейхеда с запасом.
     */
    spanT(viewportW, project, playhead = 0) {
      const duration = projectDuration(project);
      const visible = viewportW / Math.max(geo.pxPerSec, 1e-9);
      return Math.max(duration * 1.05, playhead + Math.max(5, visible * 0.25), visible * 1.02, 10);
    },

    /** Вписать проект целиком. */
    fitProject(viewportW, project, pad = 24) {
      const duration = Math.max(projectDuration(project), 5);
      const px = (viewportW - pad) / duration;
      geo.pxPerSec = Math.min(geo.maxZoom(project), Math.max(px, geo.minZoom(viewportW, project)));
      geo.scrollX = 0;
    },

    /** Вписать временной интервал. */
    fitRange(viewportW, start, end, project, pad = 24) {
      const span = Math.max(end - start, 0.1);
      const px = (viewportW - pad) / span;
      geo.pxPerSec = Math.min(geo.maxZoom(project), Math.max(px, geo.minZoom(viewportW, project)));
      geo.scrollX = Math.max(0, start * geo.pxPerSec - pad / 2);
    },

    /** Удерживать позицию в видимой области (автопрокрутка). */
    scrollToTime(t, viewportW, margin = 40) {
      const x = t * geo.pxPerSec;
      if (x < geo.scrollX + margin) geo.scrollX = Math.max(0, x - margin);
      else if (x > geo.scrollX + viewportW - margin) geo.scrollX = x - viewportW + margin;
    },

    clampScroll(viewportW, project, playhead = 0) {
      const contentW = geo.contentWidth(viewportW, project, playhead);
      const maxScroll = Math.max(0, contentW - viewportW);
      if (geo.scrollX < 0) geo.scrollX = 0;
      if (geo.scrollX > maxScroll) geo.scrollX = maxScroll;
    },

    /** Ширина контента в пикселях: охват spanT + небольшой запас справа. */
    contentWidth(viewportW, project, playhead = 0) {
      return geo.spanT(viewportW, project, playhead) * geo.pxPerSec + viewportW * 0.15;
    },

    /** Шаг сетки линейки: «красивое» значение секунд, читаемое при текущем масштабе. */
    rulerStep() {
      const candidates = [
        1 / 30, 1 / 25, 0.04, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600,
      ];
      for (const step of candidates) {
        if (step * geo.pxPerSec >= 64) return step;
      }
      return 3600;
    },

    nearEPS() {
      return EPS;
    },
  };
  return geo;
}
