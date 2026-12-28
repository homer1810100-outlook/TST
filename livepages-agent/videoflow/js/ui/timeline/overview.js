/**
 * VideoFlow — обзорная полоса проекта (п. 19.7).
 * Весь проект независимо от масштаба: материал, разрывы, регионы, плейхед, видимый диапазон.
 */

import { clipTimelineEnd } from '../../core/time.js?v=vf20261226f';

export function createOverview(canvas, geo, getState) {
  const ctx = canvas.getContext('2d');

  function resize() {
    const parent = canvas.parentElement;
    const dpr = window.devicePixelRatio || 1;
    // Клампы исключают петлю роста canvas ↔ родитель (см. ruler.js).
    const w = Math.min(parent.clientWidth, 16000);
    const h = Math.min(parent.clientHeight, 64);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { w, h };
  }

  function draw() {
    const { w, h } = resize();
    const state = getState();
    const project = state.project;
    const theme = state.theme === 'light' ? 'light' : 'dark';
    const colors =
      theme === 'light'
        ? { bg: '#ECEEF0', block: '#8FA3B5', blockA: '#7FB8A4', region: '#3B82F6', playhead: '#D94D48', view: 'rgba(39,134,190,0.25)', border: '#2786BE' }
        : { bg: '#1B1C1E', block: '#5C6B7A', blockA: '#4E8A78', region: '#3B82F6', playhead: '#FF7066', view: 'rgba(39,134,190,0.28)', border: '#2786BE' };

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, w, h);

    const spanT = geo.spanT(w, project, state.playhead);
    const sx = (t) => (t / spanT) * w;

    // Материал дорожек.
    const tracks = project.tracks || [];
    const rowH = Math.max(2, (h - 6) / Math.max(tracks.length, 1));
    tracks.forEach((track, i) => {
      const y = 3 + i * rowH;
      ctx.fillStyle = track.type === 'audio' ? colors.blockA : colors.block;
      for (const clip of track.clips || []) {
        const x0 = sx(clip.timelineStart);
        const x1 = sx(clipTimelineEnd(clip));
        ctx.fillRect(x0, y, Math.max(1, x1 - x0 - 0.5), Math.max(1, rowH - 1));
      }
    });

    // Регионы — цветная полоса снизу.
    for (const region of project.regions || []) {
      ctx.fillStyle = region.color || colors.region;
      ctx.globalAlpha = 0.8;
      ctx.fillRect(sx(region.start), h - 3, Math.max(1, sx(region.end) - sx(region.start)), 3);
      ctx.globalAlpha = 1;
    }

    // Видимый диапазон.
    const vw = canvas.clientWidth;
    const v0 = geo.scrollX / geo.pxPerSec;
    const v1 = geo.x2t(vw);
    const rx0 = sx(v0);
    const rx1 = sx(v1);
    ctx.fillStyle = colors.view;
    ctx.fillRect(rx0, 0, Math.max(2, rx1 - rx0), h);
    ctx.strokeStyle = colors.border;
    ctx.lineWidth = 1;
    ctx.strokeRect(rx0 + 0.5, 0.5, Math.max(2, rx1 - rx0) - 1, h - 1);

    // Плейхед.
    const px = sx(state.playhead);
    ctx.fillStyle = colors.playhead;
    ctx.fillRect(px, 0, 1, h);
  }

  return { draw };
}
