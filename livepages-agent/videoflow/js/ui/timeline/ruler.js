/**
 * VideoFlow — временная линейка (canvas, ограничение количества элементов, п. 3.5).
 */

import { formatTimecode } from '../../core/time.js?v=vf20261226f';

export function createRuler(canvas, geo, getState) {
  const ctx = canvas.getContext('2d');

  function resize() {
    const parent = canvas.parentElement;
    const dpr = window.devicePixelRatio || 1;
    // Клампы исключают петлю «canvas растит родителя, родитель растит canvas»
    // и защищают от чрезмерных битмапов.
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
    const theme = state.theme === 'light' ? 'light' : 'dark';
    const colors =
      theme === 'light'
        ? { bg: '#ECEEF1', text: '#687586', major: '#B7BEC8', minor: '#D2D7DD', accent: '#2786BE' }
        : { bg: '#26282B', text: '#A0A7B0', major: '#4B4E52', minor: '#3A3D41', accent: '#2786BE' };

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = colors.bg;
    ctx.fillRect(0, 0, w, h);

    const step = geo.rulerStep();
    const startT = Math.max(0, geo.x2t(0));
    const endT = geo.x2t(w);
    const minor = step / (step >= 1 ? 5 : 2);

    ctx.lineWidth = 1;
    // Минорные засечки.
    ctx.strokeStyle = colors.minor;
    ctx.beginPath();
    const firstMinor = Math.floor(startT / minor) * minor;
    if (minor * geo.pxPerSec >= 5) {
      for (let t = firstMinor; t <= endT; t += minor) {
        const x = Math.round(geo.t2x(t)) + 0.5;
        if (x < -1 || x > w + 1) continue;
        ctx.moveTo(x, h - 5);
        ctx.lineTo(x, h);
      }
    }
    ctx.stroke();

    // Основные засечки и подписи.
    ctx.strokeStyle = colors.major;
    ctx.fillStyle = colors.text;
    ctx.font = '10px "Segoe UI", Tahoma, sans-serif';
    ctx.textBaseline = 'top';
    ctx.beginPath();
    const firstMajor = Math.floor(startT / step) * step;
    for (let t = firstMajor; t <= endT; t += step) {
      const x = Math.round(geo.t2x(t)) + 0.5;
      if (x < -60 || x > w + 60) continue;
      ctx.moveTo(x, h - 11);
      ctx.lineTo(x, h);
      const label = formatTimecode(t + 1e-6);
      ctx.fillText(label, x + 3, 3);
    }
    ctx.stroke();

    // Линия текущего времени (акцентная засечка).
    const px = Math.round(geo.t2x(state.playhead)) + 0.5;
    if (px >= 0 && px <= w) {
      ctx.strokeStyle = colors.accent;
      ctx.beginPath();
      ctx.moveTo(px, h - 12);
      ctx.lineTo(px, h);
      ctx.stroke();
    }
  }

  return { draw };
}
