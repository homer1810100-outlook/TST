/**
 * VideoFlow — контекстный инспектор (п. 23).
 * Представление зависит от выбранной сущности: видео / аудио / регион / переход / нет выделения.
 * На STAGE 01 поля показывают данные только для чтения; редактирование — STAGE 02+.
 */

import { el, clear } from './dom.js?v=vf20261226f';
import { icon } from './icons.js?v=vf20261226f';
import { formatTimecode, clipTimelineDuration, clipTimelineEnd, envelopeValueAt } from '../core/time.js?v=vf20261226f';
import { SPEED_MIN, SPEED_MAX } from '../core/validate.js?v=vf20261226f';

function row(label, value, mono) {
  return el('div', { class: 'vf-insp-row' }, [
    el('span', { class: 'vf-insp-label', text: label }),
    el('span', { class: `vf-insp-value${mono ? ' vf-mono' : ''}`, text: value }),
  ]);
}

  function section(title) {
    return el('div', { class: 'vf-insp-section', text: title });
  }

  /** Движок громкости клипа (FIX-4): предпросмотр на ходу, фиксация — операция. */
  function gainRow(ctx, clip, audio) {
    const gain = typeof audio.gain === 'number' ? audio.gain : 1;
    const slider = el('input', {
      class: 'vf-slider vf-insp-slider',
      type: 'range',
      min: 0,
      max: 200,
      step: 1,
      value: String(Math.round(gain * 100)),
      title: 'Громкость клипа (0–200%): звук меняется сразу, значение фиксируется при отпускании',
    });
    // Числовой ввод громкости (п. 12.4).
    const numEl = el('input', {
      class: 'vf-input vf-insp-input vf-insp-gain-num',
      type: 'number',
      min: 0,
      max: 200,
      step: 1,
      value: String(Math.round(gain * 100)),
      title: 'Громкость клипа, % — числовой ввод (п. 12.4)',
    });
    slider.addEventListener('input', () => {
      numEl.value = slider.value;
      ctx.api.previewClipGain(clip.id, Number(slider.value) / 100);
    });
    slider.addEventListener('change', () => {
      ctx.api.setClipGain(clip.id, Number(slider.value) / 100);
    });
    numEl.addEventListener('input', () => {
      slider.value = String(Math.max(0, Math.min(200, Number(numEl.value) || 0)));
      ctx.api.previewClipGain(clip.id, (Number(numEl.value) || 0) / 100);
    });
    numEl.addEventListener('change', () => {
      ctx.api.setClipGain(clip.id, (Number(numEl.value) || 0) / 100);
    });
    return el('div', { class: 'vf-insp-row vf-insp-gain' }, [
      el('span', { class: 'vf-insp-label', text: 'Громкость' }),
      slider,
      numEl,
    ]);
  }

export function createInspector(ctx) {
  const titleEl = el('span', { class: 'vf-inspector-title', text: 'Свойства' });
  const closeBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Свернуть инспектор' }, []);
  closeBtn.innerHTML = '<svg class="vf-icon" width="14" height="14" viewBox="0 0 16 16"><path stroke="currentColor" fill="none" stroke-width="1.25" d="M9.8 3.2L5.4 8l4.4 4.8"/></svg>';
  closeBtn.addEventListener('click', () => ctx.api.setRightCollapsed(true));

  const head = el('div', { class: 'vf-inspector-head' }, [titleEl, closeBtn]);
  const body = el('div', { class: 'vf-panel-body' });

  function findSelection() {
    const sel = ctx.state.selection;
    const project = ctx.state.project;
    let clip = null;
    let track = null;
    if (sel.clipIds.length) {
      for (const t of project.tracks) {
        for (const c of t.clips || []) {
          if (c.id === sel.clipIds[0]) {
            clip = c;
            track = t;
          }
        }
      }
    }
    const region = sel.regionIds.length
      ? (project.regions || []).find((r) => r.id === sel.regionIds[0])
      : null;
    const transition = sel.transitionIds.length
      ? (project.transitions || []).find((t) => t.id === sel.transitionIds[0])
      : null;
    return { clip, track, region, transition };
  }

  function renderNone() {
    titleEl.textContent = 'Свойства';
    body.appendChild(
      el('div', { class: 'vf-empty-state' }, [
        el('div', { class: 'vf-empty-title', text: 'Нет выделения' }),
        el('div', {
          class: 'vf-empty-hint',
          text: 'Выберите клип, регион или переход, чтобы увидеть параметры.',
        }),
      ])
    );
  }

  function renderVideo(clip, track) {
    titleEl.textContent = 'Видеоклип';
    const asset = (ctx.state.project.assets || []).find((a) => a.id === clip.assetId);
    body.appendChild(section('Источник'));
    body.appendChild(row('Файл', asset ? asset.name : '—'));
    body.appendChild(row('Дорожка', track ? track.name : '—'));
    body.appendChild(section('Время'));
    body.appendChild(row('Начало выборки', formatTimecode(clip.sourceIn), true));
    body.appendChild(row('Конец выборки', formatTimecode(clip.sourceOut), true));
    body.appendChild(row('Позиция', formatTimecode(clip.timelineStart), true));
    body.appendChild(row('Длительность', formatTimecode(clipTimelineDuration(clip)), true));
    body.appendChild(row('Конец', formatTimecode(clipTimelineEnd(clip)), true));
    body.appendChild(section('Обработка'));
    const isImage = clip.kind === 'image';
    const v = clip.video || {};
    if (!isImage) {
      // Скорость (п. 13.2): быстрые значения + ввод; связанная пара — вместе.
      const speedVal = clip.speed != null ? clip.speed : 1;
      const speedInput = el('input', {
        class: 'vf-input vf-insp-input vf-insp-speed',
        type: 'number',
        min: String(SPEED_MIN),
        max: String(SPEED_MAX),
        step: '0.25',
        value: String(speedVal),
        title: 'Скорость (0.25…8, п. 13.2): длительность клипа пересчитывается, связанная пара меняется вместе (п. 10.7)',
      });
      const commitSpeed = (sp) => {
        if (!Number.isFinite(sp) || sp < SPEED_MIN || sp > SPEED_MAX) {
          ctx.bus.emit('status', `Скорость вне рабочего диапазона ${SPEED_MIN}…${SPEED_MAX} (п. 13.2)`);
          return;
        }
        const res = ctx.api.setClipSpeed(clip.id, sp, ctx.state.rippleMode);
        if (res.ok === false && res.errors) ctx.bus.emit('status', res.errors[0].message);
      };
      speedInput.addEventListener('change', () => commitSpeed(Number(speedInput.value)));
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: 'Скорость' }),
        speedInput,
      ]));
      const quick = el('div', { class: 'vf-insp-chips' });
      for (const s of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 4, 8]) {
        const b = el('button', {
          type: 'button',
          class: `vf-insp-chip${Math.abs(s - speedVal) < 1e-9 ? ' vf-active' : ''}`,
          title: `Скорость ${s}× (быстрое значение, п. 13.2)`,
          text: `${s}×`,
        });
        b.addEventListener('click', () => commitSpeed(s));
        quick.appendChild(b);
      }
      body.appendChild(el('div', { class: 'vf-insp-row' }, [el('span', { class: 'vf-insp-label', text: '' }), quick]));
      if (Math.abs(speedVal - SPEED_MIN) < 1e-9 || Math.abs(speedVal - SPEED_MAX) < 1e-9) {
        const speedHint = 'На крайних скоростях (0,25× и 8×) звук зависит от браузера; сохранение высоты тона поддерживается не всеми движками (п. 13.2).';
        const hintButton = el('button', {
          type: 'button',
          class: 'vf-speed-hint',
          title: speedHint,
          'aria-label': speedHint,
        }, [icon('info', 12)]);
        body.appendChild(el('div', { class: 'vf-insp-row vf-speed-hint-row' }, [
          el('span', { class: 'vf-insp-label', text: '' }),
          hintButton,
        ]));
      }
    }
    // Геометрия (п. 13.1): поворот, отражение, вписывание.
    const rotRow = el('div', { class: 'vf-insp-chips' });
    for (const rot of [0, 90, 180, 270]) {
      const b = el('button', {
        type: 'button',
        class: `vf-insp-chip${(v.rotation || 0) === rot ? ' vf-active' : ''}`,
        title: `Поворот ${rot}° (п. 13.1)`,
        text: `${rot}°`,
      });
      b.addEventListener('click', () => ctx.api.setClipVideo(clip.id, { rotation: rot }));
      rotRow.appendChild(b);
    }
    body.appendChild(el('div', { class: 'vf-insp-row' }, [el('span', { class: 'vf-insp-label', text: 'Поворот' }), rotRow]));
    const flipRow = el('div', { class: 'vf-insp-chips' });
    for (const [key, label] of [['flipX', 'X'], ['flipY', 'Y']]) {
      const b = el('button', {
        type: 'button',
        class: `vf-insp-chip${v[key] ? ' vf-active' : ''}`,
        title: `Отражение по ${key === 'flipX' ? 'горизонтали' : 'вертикали'} (п. 13.1)`,
        text: label,
      });
      b.addEventListener('click', () => ctx.api.setClipVideo(clip.id, { [key]: !v[key] }));
      flipRow.appendChild(b);
    }
    body.appendChild(el('div', { class: 'vf-insp-row' }, [el('span', { class: 'vf-insp-label', text: 'Отражение' }), flipRow]));
    const fitRow = el('div', { class: 'vf-insp-chips' });
    for (const [fit, label, title] of [
      ['contain', 'Вписать', 'Вписать без обрезки (contain, п. 13.1)'],
      ['cover', 'Заполнить', 'Заполнить холст с обрезкой (cover, п. 13.1)'],
    ]) {
      const b = el('button', {
        type: 'button',
        class: `vf-insp-chip${(v.fit || 'contain') === fit ? ' vf-active' : ''}`,
        title,
        text: label,
      });
      b.addEventListener('click', () => ctx.api.setClipVideo(clip.id, { fit }));
      fitRow.appendChild(b);
    }
    body.appendChild(el('div', { class: 'vf-insp-row' }, [el('span', { class: 'vf-insp-label', text: 'Вписывание' }), fitRow]));
    // Видео-fade (п. 13.1): длительность и цвет; цвет — только чёрный/белый (п. 15).
    for (const [side, label] of [['fadeIn', 'Fade In'], ['fadeOut', 'Fade Out']]) {
      const fade = v[side] || { duration: 0, color: '#000000' };
      const dIn = el('input', {
        class: 'vf-input vf-insp-input vf-insp-fade-dur',
        type: 'number',
        min: '0',
        step: '0.1',
        value: String(Number((fade.duration || 0).toFixed(3))),
        title: `${label}: длительность затухания, с (0 — нет)`,
      });
      const commitFade = (duration, color) => {
        const res = ctx.api.setVideoFade(clip.id, side, { duration, color });
        if (res.ok === false && res.errors) ctx.bus.emit('status', res.errors[0].message);
      };
      dIn.addEventListener('change', () => commitFade(Number(dIn.value) || 0, fade.color || '#000000'));
      const colorRow = el('div', { class: 'vf-insp-chips' });
      for (const [color, name] of [['#000000', 'Чёрный'], ['#ffffff', 'Белый']]) {
        const b = el('button', {
          type: 'button',
          class: `vf-insp-chip${(fade.color || '#000000').toLowerCase() === color ? ' vf-active' : ''}`,
          title: `${label}: затухание ${name.toLowerCase()}м (п. 15 — только чёрный и белый)`,
          text: name,
        });
        b.addEventListener('click', () => commitFade(fade.duration || 0, color));
        colorRow.appendChild(b);
      }
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: `${label}, с` }),
        dIn,
        colorRow,
      ]));
    }
    // Размытие (п. 13.3, FX-04): интервалы обработки, область на мониторе.
    body.appendChild(section('Размытие (13.3)'));
    const blurs = (clip.effects || []).filter((e) => e.type === 'blur');
    if (!blurs.length) {
      body.appendChild(row('Интервалов', 'нет'));
    }
    blurs.forEach((fx, i) => {
      const params = fx.params || {};
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: `Интервал ${i + 1}` }),
        el('span', { class: 'vf-insp-value vf-mono', text: `${(fx.start || 0).toFixed(2)}…${(fx.end || 0).toFixed(2)} с` }),
      ]));
      body.appendChild(editableRow('Начало, с', Number((fx.start || 0).toFixed(3)),
        (v) => ctx.api.updateBlurEffect(clip.id, fx.id, { start: Math.max(0, v) }), 'number'));
      body.appendChild(editableRow('Конец, с', Number((fx.end || 0).toFixed(3)),
        (v) => ctx.api.updateBlurEffect(clip.id, fx.id, { end: Math.max(0, v) }), 'number'));
      const radIn = el('input', {
        class: 'vf-input vf-insp-input vf-insp-blur-radius',
        type: 'number', min: '0', max: '100', step: '1',
        value: String(Math.round(Number(params.radius) || 0)),
        title: 'Интенсивность размытия, 0..100 (п. 13.3)',
      });
      radIn.addEventListener('change', () => {
        ctx.api.updateBlurEffect(clip.id, fx.id, {
          params: { radius: Math.min(100, Math.max(0, Number(radIn.value) || 0)) },
        });
      });
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: 'Интенсивность' }), radIn,
      ]));
      const areaRow = el('div', { class: 'vf-insp-chips' });
      const wholeBtn = el('button', {
        type: 'button',
        class: `vf-insp-chip${params.rect ? '' : ' vf-active'}`,
        title: 'Размытие всего изображения (rect: null, п. 13.3)',
        text: 'Весь кадр',
      });
      wholeBtn.addEventListener('click', () => {
        ctx.api.updateBlurEffect(clip.id, fx.id, { params: { rect: null } });
        ctx.api.setBlurEdit(clip.id, fx.id);
      });
      const rectBtn = el('button', {
        type: 'button',
        class: `vf-insp-chip${params.rect ? ' vf-active' : ''}`,
        title: 'Выбор и правка прямоугольной области непосредственно на мониторе (п. 13.3)',
        text: 'Область на мониторе',
      });
      rectBtn.addEventListener('click', () => {
        ctx.api.setBlurEdit(clip.id, fx.id);
        ctx.bus.emit('status', 'Область размытия: перетащите прямоугольник на мониторе (углы — размер)');
      });
      areaRow.appendChild(wholeBtn);
      areaRow.appendChild(rectBtn);
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: 'Область' }), areaRow,
      ]));
      const onRow = el('div', { class: 'vf-insp-chips' });
      for (const [on, label] of [[true, 'Вкл'], [false, 'Выкл']]) {
        const b = el('button', {
          type: 'button',
          class: `vf-insp-chip${(fx.enabled !== false) === on ? ' vf-active' : ''}`,
          title: on ? 'Обработка включена' : 'Обработка выключена (п. 13.3)',
          text: label,
        });
        b.addEventListener('click', () => ctx.api.updateBlurEffect(clip.id, fx.id, { enabled: on }));
        onRow.appendChild(b);
      }
      const delBtn = el('button', {
        type: 'button',
        class: 'vf-btn vf-btn-icon',
        title: 'Удалить интервал размытия',
        text: '×',
      });
      delBtn.addEventListener('click', () => ctx.api.removeBlurEffect(clip.id, fx.id));
      onRow.appendChild(delBtn);
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: 'Включение' }), onRow,
      ]));
    });
    const addBlurBtn = el('button', {
      type: 'button',
      class: 'vf-btn vf-insp-blur-add',
      text: '+ интервал размытия',
      title: 'Добавить интервал обработки: по временному выделению (I/O) или на весь клип (п. 13.3)',
    });
    addBlurBtn.addEventListener('click', () => ctx.api.addBlurEffect(clip.id));
    body.appendChild(el('div', { class: 'vf-insp-row' }, [addBlurBtn]));
    const link = (ctx.state.project.links || []).find((l) => (l.clipIds || []).includes(clip.id));
    body.appendChild(section('Связь'));
    body.appendChild(row('Связанный звук', link ? 'есть' : 'нет'));
  }

  function renderAudio(clip, track) {
    titleEl.textContent = 'Аудиоклип';
    const asset = (ctx.state.project.assets || []).find((a) => a.id === clip.assetId);
    body.appendChild(section('Источник'));
    body.appendChild(row('Файл', asset ? asset.name : '—'));
    body.appendChild(row('Дорожка', track ? track.name : '—'));
    body.appendChild(section('Время'));
    body.appendChild(row('Начало выборки', formatTimecode(clip.sourceIn), true));
    body.appendChild(row('Конец выборки', formatTimecode(clip.sourceOut), true));
    body.appendChild(row('Позиция', formatTimecode(clip.timelineStart), true));
    body.appendChild(row('Длительность', formatTimecode(clipTimelineDuration(clip)), true));
    body.appendChild(section('Звук'));
    const a = clip.audio || {};
    body.appendChild(row('Скорость', clip.speed != null ? `${clip.speed}×` : '1×', true));
    body.appendChild(gainRow(ctx, clip, a));
    body.appendChild(row('Mute', a.muted ? 'включён' : 'нет'));
    // Fade In/Out в секундах (FX-01, п. 12.2/12.4).
    body.appendChild(editableRow('Fade In, с', Number((a.fadeIn || 0).toFixed(3)), (v) => ctx.api.setClipFades(clip.id, { fadeIn: v }), 'number'));
    body.appendChild(editableRow('Fade Out, с', Number((a.fadeOut || 0).toFixed(3)), (v) => ctx.api.setClipFades(clip.id, { fadeOut: v }), 'number'));
    // Огибающая (FX-01, п. 12.2/12.4): список точек time/value + действия.
    body.appendChild(section('Огибающая (0..2)'));
    const env = a.envelope || [];
    body.appendChild(row('Точек', String(env.length), true));
    const range = ctx.state.selection.range;
    if (range) {
      // Громкость выделенного участка — граничные точки создаются автоматически.
      const rangeVal = el('input', {
        class: 'vf-input vf-insp-input vf-insp-range-val',
        type: 'number',
        min: 0,
        max: 2,
        step: 0.05,
        value: '1',
        title: 'Значение огибающей для выделенного участка (0..2)',
      });
      const applyBtn = el('button', {
        class: 'vf-btn vf-insp-range-apply',
        text: 'К выделению',
        title: 'Сделать участок ровным: граничные точки создаются автоматически, вне участка огибающая не меняется (п. 12.4)',
      });
      applyBtn.addEventListener('click', () => {
        const res = ctx.api.setRangeEnvelopeGain(clip.id, range, Number(rangeVal.value));
        if (res.ok) ctx.bus.emit('status', 'Громкость выделенного участка применена');
        else if (res.errors) ctx.bus.emit('status', res.errors[0].message);
      });
      body.appendChild(el('div', { class: 'vf-insp-row' }, [
        el('span', { class: 'vf-insp-label', text: 'Участок' }),
        rangeVal,
        applyBtn,
      ]));
    }
    const dur = clipTimelineDuration(clip);
    env.forEach((pt, i) => {
      const tIn = el('input', {
        class: 'vf-input vf-insp-input vf-insp-env-time',
        type: 'number',
        value: String(Number(pt.time.toFixed(3))),
        title: 'Время точки, с',
      });
      const vIn = el('input', {
        class: 'vf-input vf-insp-input vf-insp-env-val',
        type: 'number',
        min: 0,
        max: 2,
        step: 0.05,
        value: String(Number(pt.value.toFixed(3))),
        title: 'Значение (0..2)',
      });
      const del = el('button', { class: 'vf-btn vf-btn-icon vf-insp-env-del', text: '×', title: 'Удалить точку' });
      const commit = () => {
        const t = Number(tIn.value);
        const v = Number(vIn.value);
        if (!Number.isFinite(t) || !Number.isFinite(v)) return;
        const clampedT = Math.min(Math.max(0, t), dur);
        const clampedV = Math.min(2, Math.max(0, v));
        const others = ctx.api.getClipEnvelope(clip.id).filter((p) => Math.abs(p.time - pt.time) > 1e-9 && Math.abs(p.time - clampedT) > 1e-9);
        const next = [...others, { time: clampedT, value: clampedV }].sort((x, y) => x.time - y.time);
        ctx.api.setClipEnvelope(clip.id, next);
      };
      tIn.addEventListener('change', commit);
      vIn.addEventListener('change', commit);
      del.addEventListener('click', () => ctx.api.removeEnvelopePoint(clip.id, pt.time));
      body.appendChild(el('div', { class: 'vf-insp-row vf-insp-env-point' }, [
        el('span', { class: 'vf-insp-label', text: `Точка ${i + 1}` }),
        tIn,
        vIn,
        del,
      ]));
    });
    const addBtn = el('button', {
      class: 'vf-btn vf-insp-env-add',
      text: '+ точка',
      title: 'Добавить точку на позиции плейхеда (текущее значение огибающей)',
    });
    addBtn.addEventListener('click', () => {
      const local = ctx.state.playhead - clip.timelineStart;
      const v = envelopeValueAt(env, local);
      const res = ctx.api.addEnvelopePoint(clip.id, local, v);
      if (res.ok === false && res.errors) ctx.bus.emit('status', res.errors[0].message);
    });
    const resetBtn = el('button', {
      class: 'vf-btn vf-insp-env-reset',
      text: 'Сбросить',
      title: 'Сбросить огибающую (пустая = громкость 1)',
    });
    resetBtn.addEventListener('click', () => ctx.api.setClipEnvelope(clip.id, []));
    body.appendChild(el('div', { class: 'vf-insp-row' }, [addBtn, resetBtn]));
    const link = (ctx.state.project.links || []).find((l) => (l.clipIds || []).includes(clip.id));
    body.appendChild(section('Связь'));
    body.appendChild(row('Связанный видео', link ? 'есть' : 'нет'));
  }

  function editableRow(label, value, onCommit, type) {
    const input = el('input', {
      class: 'vf-input vf-insp-input',
      type: type || 'text',
      value: String(value),
    });
    if (type === 'number') input.step = '0.001';
    const commit = () => {
      const v = type === 'number' ? Number(input.value) : input.value.trim();
      if (type === 'number' ? Number.isFinite(v) : v !== '') onCommit(v);
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.stopPropagation();
        commit();
      }
    });
    input.addEventListener('change', commit);
    return el('div', { class: 'vf-insp-row' }, [
      el('span', { class: 'vf-insp-label', text: label }),
      input,
    ]);
  }

  function renderRegion(region) {
    titleEl.textContent = 'Регион';
    body.appendChild(section('Интервал'));
    // Редактируемые поля (TL-04): фиксация — один Undo через api.updateRegion.
    body.appendChild(editableRow('Имя', region.name || '', (name) => ctx.api.updateRegion(region.id, { name })));
    const colorBtn = el('button', {
      class: 'vf-color-swatch vf-insp-color',
      title: 'Изменить цвет',
      style: { background: region.color || '#3B82F6' },
    });
    colorBtn.addEventListener('click', () => ctx.api.recolorRegion(region.id));
    body.appendChild(el('div', { class: 'vf-insp-row' }, [el('span', { class: 'vf-insp-label', text: 'Цвет' }), colorBtn]));
    body.appendChild(editableRow('Начало, с', Number(region.start.toFixed(3)), (start) => ctx.api.updateRegion(region.id, { start }), 'number'));
    body.appendChild(editableRow('Конец, с', Number(region.end.toFixed(3)), (end) => ctx.api.updateRegion(region.id, { end }), 'number'));
    body.appendChild(row('Длительность', formatTimecode(region.end - region.start), true));
    body.appendChild(section('Действия'));
    const playBtn = el('button', {
      class: 'vf-btn',
      text: 'Воспроизвести (по кругу)',
      title: 'Воспроизведение региона по кругу — зацикливание региона (PLAY-04)',
    });
    playBtn.addEventListener('click', () => ctx.api.playRegion(region.id));
    const exportBtn = el('button', { class: 'vf-btn', text: 'Экспорт', disabled: true, title: 'Экспорт региона появится в STAGE 07 (локальный агент)' });
    body.appendChild(el('div', { class: 'vf-insp-row' }, [playBtn, exportBtn]));
  }

  function renderTransition(tr) {
    titleEl.textContent = 'Переход';
    const commit = (patch) => {
      const res = ctx.api.updateTransition(tr.id, patch);
      if (res.ok === false && res.errors) ctx.bus.emit('status', res.errors[0].message);
    };
    body.appendChild(section('Параметры'));
    // Тип (п. 14.1/14.4).
    const typeRow = el('div', { class: 'vf-insp-chips' });
    for (const [type, label, title] of [
      ['dissolve', 'Dissolve', 'Линейное смешивание A и B (п. 14.4)'],
      ['dip_black', 'Dip Black', 'A → чёрный → B'],
      ['dip_white', 'Dip White', 'A → белый → B'],
      ['wipe', 'Wipe', 'B открывается прямоугольной границей'],
      ['slide', 'Slide', 'Согласованное смещение A и B'],
    ]) {
      const b = el('button', {
        type: 'button',
        class: `vf-insp-chip${tr.type === type ? ' vf-active' : ''}`,
        title,
        text: label,
      });
      b.addEventListener('click', () => commit({ type }));
      typeRow.appendChild(b);
    }
    body.appendChild(el('div', { class: 'vf-insp-row' }, [
      el('span', { class: 'vf-insp-label', text: 'Тип' }), typeRow,
    ]));
    body.appendChild(editableRow('Длительность, с', Number((tr.duration || 0).toFixed(3)), (d) => {
      if (!(d > 0)) {
        ctx.bus.emit('status', 'Длительность должна быть положительной');
        return;
      }
      commit({ duration: d });
    }, 'number'));
    // Направление (для wipe/slide, п. 14.2).
    const dirRow = el('div', { class: 'vf-insp-chips' });
    for (const [dir, label] of [['left', 'Влево'], ['right', 'Вправо']]) {
      const b = el('button', {
        type: 'button',
        class: `vf-insp-chip${(tr.direction || 'left') === dir ? ' vf-active' : ''}`,
        title: `Направление «${label.toLowerCase()}» (граница/смещение, п. 14.4)`,
        text: label,
      });
      b.addEventListener('click', () => commit({ direction: dir }));
      dirRow.appendChild(b);
    }
    body.appendChild(el('div', { class: 'vf-insp-row' }, [
      el('span', { class: 'vf-insp-label', text: 'Направление' }), dirRow,
    ]));
    // Аудиокроссфейд (п. 14.4).
    const xfRow = el('div', { class: 'vf-insp-chips' });
    for (const [on, label] of [[true, 'Вкл'], [false, 'Выкл']]) {
      const b = el('button', {
        type: 'button',
        class: `vf-insp-chip${(tr.audioCrossfade !== false) === on ? ' vf-active' : ''}`,
        title: on
          ? 'Линейный кроссфейд звука A↔B (п. 14.4)'
          : 'Переключение звука в середине перехода (п. 14.4)',
        text: label,
      });
      b.addEventListener('click', () => commit({ audioCrossfade: on }));
      xfRow.appendChild(b);
    }
    body.appendChild(el('div', { class: 'vf-insp-row' }, [
      el('span', { class: 'vf-insp-label', text: 'Аудиокроссфейд' }), xfRow,
    ]));
    body.appendChild(section('Участники'));
    body.appendChild(row('Левый клип', tr.leftClipId || '—'));
    body.appendChild(row('Правый клип', tr.rightClipId || '—'));
    body.appendChild(section('Действия'));
    const delBtn = el('button', {
      type: 'button',
      class: 'vf-btn',
      text: 'Удалить переход',
      title: 'Исходный стык восстанавливается обратным сдвигом (п. 14.3)',
    });
    delBtn.addEventListener('click', () => ctx.api.removeTransition(tr.id));
    body.appendChild(el('div', { class: 'vf-insp-row' }, [delBtn]));
  }

  function render() {
    clear(body);
    const { clip, track, region, transition } = findSelection();
    if (clip) {
      if (clip.kind === 'audio') renderAudio(clip, track);
      else renderVideo(clip, track);
    } else if (region) renderRegion(region);
    else if (transition) renderTransition(transition);
    else renderNone();
  }

  ctx.bus.on('selection', render);
  ctx.bus.on('project', render);

  const element = el('div', { class: 'vf-panel-right' }, [head, body]);
  render();
  return { element, render };
}
