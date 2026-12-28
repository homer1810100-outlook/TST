/**
 * VideoFlow — транспорт: воспроизведение/пауза, перемещение, время, громкость монитора.
 * STAGE 05 (PLAY-01): воспроизведение ведёт плеер (js/playback/player.js) —
 * единые часы проекта (п. 24.4); транспорт только посылает команды и отображает
 * состояние. Громкость монитора — только прослушивание (п. 12.3), в экспорт не входит.
 */

import { el, clear } from './dom.js?v=vf20261226f';
import { icon } from './icons.js?v=vf20261226f';
import { formatTimecode, frameDuration, projectDuration } from '../core/time.js?v=vf20261226f';

export function createTransport(ctx) {
  const playBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Play/Pause (Space)' }, [icon('play', 14)]);
  const homeBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'В начало (Home)' }, [icon('skipStart', 14)]);
  const endBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'В конец (End)' }, [icon('skipEnd', 14)]);
  const stepBackBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Шаг назад на кадр (,)' }, [icon('stepBack', 14)]);
  const stepFwdBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Шаг вперёд на кадр (.)' }, [icon('stepFwd', 14)]);
  const backSecBtn = el('button', { class: 'vf-btn', title: 'Шаг −1 секунда (←)' }, [icon('stepBack', 12), el('span', { class: 'vf-btn-label', text: '1с' })]);
  const fwdSecBtn = el('button', { class: 'vf-btn', title: 'Шаг +1 секунда (→)' }, [el('span', { class: 'vf-btn-label', text: '1с' }), icon('stepFwd', 12)]);

  // Зацикливание диапазона/проекта (PLAY-04).
  const loopBtn = el('button', {
    class: 'vf-btn vf-btn-icon',
    title: 'Зацикливание диапазона или проекта',
    html: '<svg width="14" height="14" viewBox="0 0 16 16"><path stroke="currentColor" fill="none" stroke-width="1.25" stroke-linecap="round" d="M4 5h6.5a2.5 2.5 0 0 1 0 5H5.5a2.5 2.5 0 0 0 0 5H12"/><path stroke="currentColor" fill="none" stroke-width="1.25" stroke-linecap="round" d="M10.6 2.8 12.8 5 10.6 7.2M5.4 13.2 3.2 11l2.2-2.2"/></svg>',
  });
  loopBtn.addEventListener('click', () => ctx.api.toggleLoop());
  ctx.bus.on('loop', (l) => loopBtn.classList.toggle('vf-active', !!l));

  const timeEl = el('div', { class: 'vf-time-display vf-mono', text: '00:00:00.000' });
  const durationEl = el('div', { class: 'vf-time-duration', text: '/ 00:00:00.000' });

  const volBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Mute монитора (не влияет на экспорт)' }, [icon('volume', 14)]);
  const volSlider = el('input', { class: 'vf-slider', type: 'range', min: 0, max: 100, value: 80, style: { width: '80px' }, title: 'Громкость монитора' });

  // Индикатор уровня монитора (PLAY-03): RMS сигнала графа.
  const levelFill = el('div', { class: 'vf-level-fill' });
  const levelEl = el('div', { class: 'vf-level', title: 'Уровень звука монитора' }, [levelFill]);
  ctx.bus.on('level', (v) => {
    levelFill.style.width = `${Math.min(100, Math.round((Number(v) || 0) * 250))}%`;
  });

  let muted = false;
  function emitVolume() {
    ctx.bus.emit('monitorVolume', {
      volume: Number(volSlider.value) / 100,
      muted,
    });
  }
  volBtn.addEventListener('click', () => {
    muted = !muted;
    clear(volBtn).appendChild(icon(muted ? 'volumeMute' : 'volume', 14));
    volSlider.disabled = muted;
    ctx.bus.emit('status', muted ? 'Монитор: звук отключён' : 'Монитор: звук включён');
    emitVolume();
  });
  volSlider.addEventListener('input', emitVolume);

  function setPlayIcon(playing) {
    clear(playBtn).appendChild(icon(playing ? 'pause' : 'play', 14));
    playBtn.title = playing ? 'Pause (Space)' : 'Play (Space)';
  }

  function togglePlay() {
    ctx.api.togglePlayback();
  }

  playBtn.addEventListener('click', togglePlay);
  homeBtn.addEventListener('click', () => {
    if (ctx.api.isPlaying()) ctx.api.pause();
    ctx.api.setPlayhead(0);
  });
  endBtn.addEventListener('click', () => {
    if (ctx.api.isPlaying()) ctx.api.pause();
    ctx.api.setPlayhead(projectDuration(ctx.state.project));
  });
  const fd = () => frameDuration(ctx.state.project.settings?.frameRate);
  stepBackBtn.addEventListener('click', () => ctx.api.setPlayhead(Math.max(0, ctx.state.playhead - fd())));
  stepFwdBtn.addEventListener('click', () => ctx.api.setPlayhead(ctx.state.playhead + fd()));
  backSecBtn.addEventListener('click', () => ctx.api.setPlayhead(Math.max(0, ctx.state.playhead - 1)));
  fwdSecBtn.addEventListener('click', () => ctx.api.setPlayhead(ctx.state.playhead + 1));

  function updateTime() {
    timeEl.textContent = formatTimecode(ctx.state.playhead, { forceHours: true });
    durationEl.textContent = `/ ${formatTimecode(projectDuration(ctx.state.project), { forceHours: true })}`;
  }

  ctx.bus.on('playhead', updateTime);
  ctx.bus.on('project', updateTime);
  ctx.bus.on('selection', updateTime);
  ctx.bus.on('playback', (data) => setPlayIcon(!!(data && data.playing)));

  const element = el('div', { class: 'vf-transport' }, [
    homeBtn,
    backSecBtn,
    stepBackBtn,
    playBtn,
    stepFwdBtn,
    fwdSecBtn,
    endBtn,
    loopBtn,
    timeEl,
    durationEl,
    el('div', { class: 'vf-spacer' }),
    levelEl,
    volBtn,
    volSlider,
  ]);

  updateTime();
  setPlayIcon(false);
  emitVolume();

  return {
    element,
    togglePlay,
    pause: () => ctx.api.pause(),
    isPlaying: () => ctx.api.isPlaying(),
    destroy() {
      element.remove();
    },
  };
}
