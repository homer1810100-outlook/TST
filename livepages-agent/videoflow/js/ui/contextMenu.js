/**
 * VideoFlow — контекстные меню (п. 21).
 * Меню формируется с учётом типа объекта и допустимости операции;
 * недоступные команды отключаются и несут пояснение.
 */

import { el, clear } from './dom.js?v=vf20261226f';
import { iconMarkup } from './icons.js?v=vf20261226f';

let openMenu = null;

export function closeContextMenu() {
  if (openMenu) {
    openMenu.remove();
    openMenu = null;
    document.removeEventListener('pointerdown', onGlobalDown, true);
    document.removeEventListener('keydown', onGlobalKey, true);
    window.removeEventListener('blur', closeContextMenu);
  }
}

function onGlobalDown(e) {
  if (openMenu && !openMenu.contains(e.target)) closeContextMenu();
}

function onGlobalKey(e) {
  if (e.key === 'Escape') {
    e.stopPropagation();
    closeContextMenu();
  }
}

/**
 * items: { label, icon, shortcut, enabled, reason, danger, separator, action }
 * Все пункты редактирования на ранних этапах передаются с enabled:false и reason.
 */
export function showContextMenu(x, y, items, root) {
  closeContextMenu();
  const menu = el('div', { class: 'vf-context-menu' });

  for (const item of items) {
    if (item.separator) {
      menu.appendChild(el('div', { class: 'vf-menu-sep' }));
      continue;
    }
    const row = el('div', {
      class: `vf-menu-item${item.enabled === false ? ' vf-disabled' : ''}`,
      title: item.reason && item.enabled === false ? item.reason : item.label,
    });
    if (item.icon) {
      const ic = document.createElement('span');
      ic.innerHTML = iconMarkup(item.icon, 14);
      row.appendChild(ic.firstElementChild);
    }
    row.appendChild(el('span', { text: item.label }));
    if (item.shortcut) row.appendChild(el('span', { class: 'vf-menu-shortcut', text: item.shortcut }));
    else if (item.enabled === false && item.reason) {
      row.appendChild(el('span', { class: 'vf-menu-reason', text: item.reason }));
    }
    if (item.enabled !== false && typeof item.action === 'function') {
      row.addEventListener('pointerdown', (e) => e.stopPropagation());
      row.addEventListener('click', () => {
        closeContextMenu();
        item.action();
      });
    }
    menu.appendChild(row);
  }

  const host = root || document.body;
  const hostRect = host.getBoundingClientRect();
  menu.style.position = 'absolute';
  menu.style.left = `${Math.max(2, x - hostRect.left)}px`;
  menu.style.top = `${Math.max(2, y - hostRect.top)}px`;
  host.appendChild(menu);

  // Не выходим за контейнер.
  const rect = menu.getBoundingClientRect();
  if (rect.right > hostRect.right - 2) {
    menu.style.left = `${Math.max(2, x - hostRect.left - rect.width)}px`;
  }
  if (rect.bottom > hostRect.bottom - 2) {
    menu.style.top = `${Math.max(2, y - hostRect.top - rect.height)}px`;
  }

  openMenu = menu;
  document.addEventListener('pointerdown', onGlobalDown, true);
  document.addEventListener('keydown', onGlobalKey, true);
  window.addEventListener('blur', closeContextMenu);
  return menu;
}

export function isContextMenuOpen() {
  return openMenu != null;
}

/**
 * Стык клипа с соседом (п. 14.3, FX-03): для создания перехода нужны
 * соседние стыкующиеся клипы одной видеодорожки без существующего перехода.
 * side: +1 — стык справа (со следующим), −1 — слева (с предыдущим).
 */
function junctionInfo(ctx, clipId, side) {
  const project = ctx.state.project;
  let track = null;
  for (const t of project.tracks || []) {
    if ((t.clips || []).some((c) => c.id === clipId)) { track = t; break; }
  }
  if (!track) return { can: false, reason: 'клип не найден' };
  if (track.type !== 'video') return { can: false, reason: 'переход — только на видеодорожке (п. 14.3)' };
  const clip = track.clips.find((c) => c.id === clipId);
  const sorted = [...track.clips].sort((a, b) => a.timelineStart - b.timelineStart);
  const neighbor = sorted[sorted.indexOf(clip) + side];
  if (!neighbor) return { can: false, reason: 'нет соседнего клипа на стыке' };
  const left = side > 0 ? clip : neighbor;
  const right = side > 0 ? neighbor : clip;
  const leftEnd = left.timelineStart + (left.sourceOut - left.sourceIn) / (left.speed > 0 ? left.speed : 1);
  if (Math.abs(right.timelineStart - leftEnd) > 1e-6) {
    return { can: false, reason: 'клипы не стыкуются (нужен ровный стык)' };
  }
  const exists = (project.transitions || [])
    .some((tr) => tr.leftClipId === left.id && tr.rightClipId === right.id);
  if (exists) return { can: false, reason: 'переход на этом стыке уже есть' };
  return { can: true, leftId: left.id, rightId: right.id };
}

/**
 * Меню видеоклипа (п. 21, образец).
 * canEdit — признак доступности монтажных операций (STAGE 02/03);
 * без него команды отключаются с пояснением.
 */
export function videoClipMenu(ctx, clip) {
  const jLeft = junctionInfo(ctx, clip.id, -1);
  const jRight = junctionInfo(ctx, clip.id, 1);
  return [
    {
      label: 'Показать источник',
      icon: 'film',
      enabled: false,
      reason: 'показ файла — с агентом (STAGE 08)',
    },
    {
      label: 'Найти в медиатеке',
      icon: 'search',
      enabled: true,
      action: () => ctx.bus.emit('findInMediaBin', clip.assetId),
    },
    { separator: true },
    {
      label: 'Вырезать', icon: 'scissors', shortcut: 'Ctrl+X', enabled: true,
      action: () => ctx.api.cutSelection(),
    },
    {
      label: 'Копировать', icon: 'deleteIcon', shortcut: 'Ctrl+C', enabled: true,
      action: () => ctx.api.copySelection(),
    },
    {
      label: 'Дублировать', shortcut: 'Ctrl+D', enabled: true,
      action: () => ctx.api.duplicateSelection(),
    },
    {
      label: 'Удалить', icon: 'deleteIcon', shortcut: 'Delete', enabled: true,
      action: () => ctx.api.deleteSelection(), // текущий режим Ripple (target/all)
    },
    {
      label: 'Удалить с разрывом', icon: 'rippleDelete', shortcut: 'Shift+Delete', enabled: true,
      action: () => ctx.api.deleteSelection('none'),
    },
    { separator: true },
    {
      label: 'Разрезать', icon: 'scissors', shortcut: 'S', enabled: true,
      action: () => ctx.api.splitAtPlayhead(),
    },
    {
      label: 'Склеить', icon: 'merge', enabled: true,
      action: () => ctx.api.mergeSelection(),
    },
    { label: 'Скорость…', icon: 'speed', enabled: clip.kind !== 'image', reason: 'изображение не имеет скорости (п. 6.6)', action: () => ctx.api.showSpeedDialog(clip.id) },
    {
      label: 'Создать переход (стык слева)',
      icon: 'transition',
      enabled: !!jLeft.can,
      reason: jLeft.reason,
      action: () => ctx.api.createTransition(jLeft.leftId, jLeft.rightId),
    },
    {
      label: 'Создать переход (стык справа)',
      icon: 'transition',
      enabled: !!jRight.can,
      reason: jRight.reason,
      action: () => ctx.api.createTransition(jRight.leftId, jRight.rightId),
    },
    {
      label: 'Поворот и отражение',
      enabled: clip.kind === 'video' || clip.kind === 'image',
      reason: 'видеопараметры — в инспекторе (FX-02)',
      action: () => {
        ctx.state.selection = { clipIds: [clip.id], regionIds: [], transitionIds: [], range: ctx.state.selection.range };
        ctx.bus.emit('selection', ctx.state.selection);
        ctx.bus.emit('status', 'Поворот, отражение и вписывание — в инспекторе');
      },
    },
    {
      label: 'Размытие',
      enabled: clip.kind === 'video' || clip.kind === 'image',
      reason: 'размытие — для видео/изображений (п. 13.3)',
      action: () => ctx.api.addBlurEffect(clip.id),
    },
    { separator: true },
    { label: 'Разъединить видео и звук', icon: 'unlink', enabled: true, action: () => ctx.api.unlinkSelection() },
    { label: 'Связать выделенные', icon: 'link', enabled: true, action: () => ctx.api.linkSelection() },
    { separator: true },
    {
      label: clip.enabled === false ? 'Включить' : 'Отключить',
      icon: 'eyeOff',
      enabled: true,
      action: () => ctx.api.toggleClipEnabled(clip.id, clip.enabled === false),
    },
    {
      label: 'Свойства',
      icon: 'info',
      enabled: true,
      action: () => {
        ctx.state.selection = { clipIds: [clip.id], regionIds: [], transitionIds: [], range: ctx.state.selection.range };
        ctx.bus.emit('selection', ctx.state.selection);
        ctx.bus.emit('status', 'Свойства клипа показаны в инспекторе');
      },
    },
  ];
}

export function trackHeaderMenu(ctx, track) {
  return [
    {
      label: 'Добавить дорожку',
      icon: 'plus',
      enabled: true,
      action: () => {
        const res = ctx.api.addTrack(track.type);
        if (res && res.ok) ctx.bus.emit('status', `Дорожка «${res.trackId}» добавлена`);
      },
    },
    {
      label: 'Удалить дорожку',
      icon: 'deleteIcon',
      danger: true,
      enabled: true,
      action: () => {
        const res = ctx.api.removeTrack(track.id);
        if (res && res.ok) ctx.bus.emit('status', `Дорожка «${track.name || track.id}» удалена`);
      },
    },
    { label: 'Переименовать', enabled: false, reason: 'TL-04' },
    { separator: true },
    {
      label: track.locked ? 'Снять блокировку' : 'Заблокировать дорожку',
      icon: track.locked ? 'unlock' : 'lock',
      enabled: true,
      action: () => {
        const res = ctx.api.setTrack(track.id, { locked: !track.locked });
        if (res && res.ok) ctx.bus.emit('status', track.locked ? 'Дорожка разблокирована' : 'Дорожка заблокирована');
      },
    },
    {
      label: 'Изменить высоту',
      enabled: true,
      action: () => ctx.bus.emit('status', 'Перетащите нижний край шапки дорожки (сброс — двойной клик)'),
    },
    { separator: true },
    {
      label: `Ripple ${ctx.api.getRippleMode()} / ${ctx.api.getRippleMode() === 'target' ? 'all' : 'target'}`,
      icon: 'ripple',
      enabled: true,
      action: () => ctx.api.toggleRippleMode(),
    },
  ];
}

export function gapMenu(ctx, e = {}) {
  const range = ctx.state.selection.range;
  const hasRange = !!(range && range.end > range.start);
  return [
    {
      label: 'Вставить с предпросмотром',
      icon: 'save',
      shortcut: 'Ctrl+V',
      enabled: true,
      action: () => ctx.api.pasteWithPreview(),
    },
    {
      label: 'Закрыть разрыв',
      icon: 'rippleDelete',
      enabled: e.trackId != null && e.at != null,
      reason: e.trackId != null && e.at != null ? undefined : 'кликните по промежутку',
      action: () => {
        const res = ctx.api.closeGapAt(e.trackId, e.at);
        if (res && res.ok) ctx.bus.emit('status', 'Разрыв закрыт');
      },
    },
    // Монтаж временного диапазона (TL-04, п. 10.5) — при активном выделении.
    {
      label: 'Вырезать диапазон',
      icon: 'rippleDelete',
      shortcut: 'Delete',
      enabled: hasRange,
      reason: hasRange ? undefined : 'выделите временной диапазон (I/O, G)',
      action: () => ctx.api.deleteRange(),
    },
    {
      label: 'Удалить диапазон (с разрывом)',
      shortcut: 'Shift+Delete',
      enabled: hasRange,
      reason: hasRange ? undefined : 'выделите временной диапазон (I/O, G)',
      action: () => ctx.api.deleteRange('none'),
    },
    {
      label: 'Оставить только диапазон',
      enabled: hasRange,
      reason: hasRange ? undefined : 'выделите временной диапазон (I/O, G)',
      action: () => ctx.api.keepRange(),
    },
    { separator: true },
    {
      label: 'Снять выделение',
      enabled: true,
      action: () => {
        ctx.state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
        ctx.bus.emit('selection', ctx.state.selection);
      },
    },
  ];
}

export function regionMenu(ctx, region) {
  return [
    {
      label: 'Вписать регион',
      icon: 'fitSelection',
      enabled: true,
      action: () => ctx.bus.emit('fitRegion', region),
    },
    {
      label: 'Воспроизвести (по кругу)',
      icon: 'play',
      enabled: true,
      action: () => ctx.api.playRegion(region.id),
    },
    { label: 'Экспорт региона', icon: 'exportIcon', enabled: false, reason: 'STAGE 07' },
    { separator: true },
    {
      label: 'Переименовать',
      enabled: true,
      action: () => ctx.api.renameRegion(region.id),
    },
    {
      label: 'Изменить цвет',
      enabled: true,
      action: () => ctx.api.recolorRegion(region.id),
    },
    {
      label: 'Удалить регион',
      icon: 'deleteIcon',
      shortcut: 'Delete',
      danger: true,
      enabled: true,
      action: () => ctx.api.removeRegion(region.id),
    },
  ];
}

export function mediaBinMenu(ctx) {
  return [
    { separator: true },
    {
      label: 'Добавить в конец',
      icon: 'plus',
      enabled: !!ctx.state.selectedAssetId,
      reason: 'выберите источник в медиатеке',
      action: () => ctx.api.addAssetToTimeline(ctx.state.selectedAssetId),
    },
    {
      label: 'Обновить миниатюры',
      icon: 'image',
      enabled: true,
      action: () => ctx.api.refreshThumbnails(),
    },
  ];
}

/** Меню источника медиатеки (п. 21 «медиатека», MEDIA-01). */
export function assetMenu(ctx, asset) {
  const canAdd = !!asset && (asset.kind === 'image' || (asset.duration > 0));
  return [
    {
      label: 'Добавить в конец',
      icon: 'plus',
      enabled: canAdd,
      reason: 'длительность источника неизвестна',
      action: () => ctx.api.addAssetToTimeline(asset.id),
    },
    {
      label: 'Удалить ассет',
      icon: 'deleteIcon',
      enabled: !!asset,
      action: () => ctx.api.removeAsset(asset.id),
    },
    {
      label: 'Relink источник…',
      icon: 'relink',
      enabled: !!asset,
      action: () => ctx.bus.emit('mediaRelink', asset),
    },
    { separator: true },
    {
      label: 'Показать источник',
      enabled: false,
      reason: 'с агентом',
    },
    {
      label: 'Relink…',
      enabled: false,
      reason: 'MEDIA-04',
    },
  ];
}

export function envelopePointMenu(ctx, clip, point) {
  return [
    {
      label: 'Изменить значение',
      enabled: true,
      action: () => ctx.api.editEnvelopePointValue(clip.id, point.time),
    },
    {
      label: 'Удалить точку',
      icon: 'deleteIcon',
      shortcut: 'Delete',
      enabled: true,
      action: () => ctx.api.removeEnvelopePoint(clip.id, point.time),
    },
    {
      label: 'Сбросить огибающую',
      enabled: true,
      action: () => ctx.api.setClipEnvelope(clip.id, []),
    },
  ];
}

export function transitionMenu(ctx, transition) {
  const typeItems = [
    ['dissolve', 'Dissolve (смешение)'],
    ['dip_black', 'Dip Black (через чёрный)'],
    ['dip_white', 'Dip White (через белый)'],
    ['wipe', 'Wipe (граница)'],
    ['slide', 'Slide (смещение)'],
  ].map(([type, label]) => ({
    label: `${transition.type === type ? '● ' : '○ '}${label}`,
    icon: 'transition',
    enabled: transition.type !== type,
    reason: 'выбран',
    action: () => ctx.api.updateTransition(transition.id, { type }),
  }));
  return [
    { label: 'Тип перехода (п. 14.1)', enabled: false, reason: '' },
    ...typeItems,
    { separator: true },
    {
      label: 'Изменить длительность…',
      enabled: true,
      action: () => ctx.api.showTransitionDurationDialog(transition.id),
    },
    {
      label: `Аудиокроссфейд: ${transition.audioCrossfade ? 'выключить' : 'включить'}`,
      enabled: true,
      action: () => ctx.api.updateTransition(transition.id, { audioCrossfade: !transition.audioCrossfade }),
    },
    {
      label: 'Удалить переход',
      icon: 'deleteIcon',
      shortcut: 'Delete',
      enabled: true,
      action: () => ctx.api.removeTransition(transition.id),
    },
    { separator: true },
    {
      label: 'Свойства',
      icon: 'info',
      enabled: true,
      action: () => {
        ctx.state.selection = { clipIds: [], regionIds: [], transitionIds: [transition.id], range: ctx.state.selection.range };
        ctx.bus.emit('selection', ctx.state.selection);
      },
    },
  ];
}
