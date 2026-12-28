/**
 * VideoFlow — компактные inline SVG-иконки (14–16 px, раздел 17.2).
 * Эмодзи в качестве системных иконок запрещены (п. 17.3).
 */

const S = 'stroke="currentColor" fill="none" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round"';
const F = 'fill="currentColor" stroke="none"';

const ICONS = {
  select: `<path ${F} d="M3 2l0 10.5 2.6-2.6 1.9 4 1.9-.9-1.9-4h3.7z"/>`,
  range: `<rect ${S} x="2.2" y="3.2" width="11.6" height="9.6" stroke-dasharray="2.4 1.6"/>`,
  knife: `<path ${S} d="M9.8 2.4L4.4 9.2M11.6 12.8a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4zM4.2 12.8a1.7 1.7 0 1 0 0-3.4 1.7 1.7 0 0 0 0 3.4zM10.4 3.6l2-1.4"/>`,
  hand: `<path ${S} d="M5.6 8V3.9a1 1 0 0 1 2 0V7m0-.6a1 1 0 0 1 2 0V7m0-.3a1 1 0 0 1 2 0v1m0-.6a1 1 0 0 1 2 0v2.4c0 2.4-1.7 4.2-4 4.2H8c-1.2 0-2-.4-2.8-1.3L2.9 9.8a1 1 0 0 1 1.5-1.3l1.2 1.1"/>`,
  play: `<path ${F} d="M4.5 2.8l8.4 5.2-8.4 5.2z"/>`,
  pause: `<path ${F} d="M4 3h2.8v10H4zM9.2 3H12v10H9.2z"/>`,
  stop: `<rect ${F} x="3.6" y="3.6" width="8.8" height="8.8"/>`,
  skipStart: `<path ${F} d="M3.4 3h1.8v10H3.4zM13 3v10L6 8z"/>`,
  skipEnd: `<path ${F} d="M12.6 3h-1.8v10h1.8zM3 3v10l7-5z"/>`,
  stepBack: `<path ${S} d="M10 3.2v9.6L4.6 8zM12.4 3.2v9.6"/>`,
  stepFwd: `<path ${S} d="M6 3.2v9.6L11.4 8zM3.6 3.2v9.6"/>`,
  undo: `<path ${S} d="M6 4.4L3 7.2l3 2.8M3.4 7.2h6a3.4 3.4 0 0 1 0 6.8H7"/>`,
  redo: `<path ${S} d="M10 4.4l3 2.8-3 2.8M12.6 7.2h-6a3.4 3.4 0 0 0 0 6.8H9"/>`,
  save: `<path ${S} d="M3 3h8l2 2v8H3zM5 3v3.4h5V3M5.2 9h5.6v4H5.2z"/>`,
  exportIcon: `<path ${S} d="M8 2.6v7.2M5.4 5.2L8 2.6l2.6 2.6M3 9.6v3h10v-3"/>`,
  gear: `<circle ${S} cx="8" cy="8" r="2.1"/><path ${S} d="M8 2.4v1.6M8 12v1.6M2.4 8h1.6M12 8h1.6M4 4l1.2 1.2M10.8 10.8L12 12M12 4l-1.2 1.2M5.2 10.8L4 12"/>`,
  sliders: `<path ${S} d="M2.2 4.4h4.2M9.6 4.4h4.2M2.2 8h1.4M6.8 8h7M2.2 11.6h6M11.4 11.6h2.4"/><circle ${S} cx="8" cy="4.4" r="1.4"/><circle ${S} cx="5.4" cy="8" r="1.4"/><circle ${S} cx="10" cy="11.6" r="1.4"/>`,
  globe: `<circle ${S} cx="8" cy="8" r="5.7"/><path ${S} d="M2.6 8h10.8M8 2.3c1.7 1.5 2.6 3.4 2.6 5.7S9.7 12.2 8 13.7C6.3 12.2 5.4 10.3 5.4 8S6.3 3.8 8 2.3z"/>`,
  menu: `<path ${S} d="M2.6 4.4h10.8M2.6 8h10.8M2.6 11.6h10.8"/>`,
  sun: `<circle ${S} cx="8" cy="8" r="2.6"/><path ${S} d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1"/>`,
  moon: `<path ${S} d="M13 9.6A5.6 5.6 0 0 1 6.4 3 5.6 5.6 0 1 0 13 9.6z"/>`,
  chevronLeft: `<path ${S} d="M9.8 3.2L5.4 8l4.4 4.8"/>`,
  chevronRight: `<path ${S} d="M6.2 3.2L10.6 8l-4.4 4.8"/>`,
  chevronDown: `<path ${S} d="M3.2 6.2L8 10.6l4.8-4.4"/>`,
  chevronUp: `<path ${S} d="M3.2 9.8L8 5.4l4.8 4.4"/>`,
  close: `<path ${S} d="M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8"/>`,
  plus: `<path ${S} d="M8 3v10M3 8h10"/>`,
  minus: `<path ${S} d="M3 8h10"/>`,
  lock: `<rect ${S} x="3.6" y="7" width="8.8" height="6.2"/><path ${S} d="M5.6 7V5.2a2.4 2.4 0 0 1 4.8 0V7"/>`,
  unlock: `<rect ${S} x="3.6" y="7" width="8.8" height="6.2"/><path ${S} d="M5.6 7V5.2a2.4 2.4 0 0 1 4.7-.6"/>`,
  eye: `<path ${S} d="M1.8 8s2.3-4 6.2-4 6.2 4 6.2 4-2.3 4-6.2 4S1.8 8 1.8 8z"/><circle ${S} cx="8" cy="8" r="1.8"/>`,
  eyeOff: `<path ${S} d="M3 3l10 10M6 4.5A6.4 6.4 0 0 1 8 4.2c3.9 0 6.2 3.8 6.2 3.8a11 11 0 0 1-2.1 2.4M4.3 5.8A11.3 11.3 0 0 0 1.8 8s2.3 4 6.2 4c.8 0 1.5-.1 2.1-.4"/>`,
  volume: `<path ${S} d="M2.6 6h2.2L7.6 3.6v8.8L4.8 10H2.6zM10.2 6a2.8 2.8 0 0 1 0 4M12 4.4a5.2 5.2 0 0 1 0 7.2"/>`,
  volumeMute: `<path ${S} d="M2.6 6h2.2L7.6 3.6v8.8L4.8 10H2.6zM10 6.2l3.4 3.6M13.4 6.2L10 9.8"/>`,
  link: `<path ${S} d="M6.6 9.4l2.8-2.8M5.2 11.8a2.6 2.6 0 0 1 0-3.7l1.6-1.6M10.8 4.2a2.6 2.6 0 0 1 0 3.7l-1.6 1.6"/>`,
  unlink: `<path ${S} d="M5.2 11.8a2.6 2.6 0 0 1 0-3.7l1.2-1.2M10.8 4.2a2.6 2.6 0 0 1 0 3.7l-1.2 1.2M3 3l1.4 1.4M13 13l-1.4-1.4"/>`,
  flag: `<path ${S} d="M4 13.4V2.8M4 3.4h7.6l-1.8 2.8 1.8 2.8H4"/>`,
  film: `<rect ${S} x="2.2" y="3.4" width="11.6" height="9.2"/><path ${S} d="M4.6 3.4v9.2M11.4 3.4v9.2M2.2 6h2.4M2.2 8.6h2.4M2.2 11h2.4M11.4 6h2.4M11.4 8.6h2.4M11.4 11h2.4"/>`,
  music: `<path ${S} d="M6 12.2V4.4l6-1.2v7.6M6 12.2a1.7 1.7 0 1 1-1.4-1.7M12 10.8a1.7 1.7 0 1 1-1.4-1.7M6 6.4l6-1.2"/>`,
  image: `<rect ${S} x="2.2" y="3.4" width="11.6" height="9.2"/><circle ${S} cx="5.6" cy="6.4" r="1"/><path ${S} d="M2.6 11.6l3.4-3 2.6 2.2 2.2-1.8 2.6 2.6"/>`,
  warning: `<path ${S} d="M8 2.8L14 12.8H2zM8 6.6v2.8M8 11h.01"/>`,
  info: `<circle ${S} cx="8" cy="8" r="5.6"/><path ${S} d="M8 7.4v3.2M8 5.2h.01"/>`,
  snap: `<path ${S} d="M4 2.8v4.6a4 4 0 0 0 8 0V2.8M4 2.8h2.8v3.6H4zM9.2 2.8H12v3.6H9.2zM4 13.4h8"/>`,
  ripple: `<path ${S} d="M2.4 4.6h4.8M10.8 4.6h2.8M2.4 8h8.6M2.4 11.4h4.8M10.8 11.4h2.8M8.6 2.8v3.6M8.6 6.2l-1.4-1.4M8.6 6.2l1.4-1.4"/>`,
  transition: `<path ${S} d="M2.6 3h3.6L13 13H9.4zM13 3H9.4L2.6 13h3.6z"/>`,
  merge: `<path ${S} d="M3 4h4.2c2 0 3 1.2 3 3v5M13 4H8.8M10.2 6.6L12.8 4l-2.6-2.6M8 12.4a1.6 1.6 0 1 0 0-3.2 1.6 1.6 0 0 0 0 3.2z"/>`,
  scissors: `<circle ${S} cx="4.4" cy="11.8" r="1.8"/><circle ${S} cx="11.6" cy="11.8" r="1.8"/><path ${S} d="M5.8 10.6L12 2.6M10.2 10.6L4 2.6"/>`,
  deleteIcon: `<path ${S} d="M3 4.4h10M6.2 4.4V2.8h3.6v1.6M4.6 4.4l.6 8.4h5.6l.6-8.4M6.6 6.8v3.6M9.4 6.8v3.6"/>`,
  rippleDelete: `<path ${S} d="M2.2 4.4h4.6M11.8 4.4h2M2.2 8h1.6M12.2 8h1.6M2.2 11.6h4.6M11.8 11.6h2M8 2.6v3.2M6.8 4.4L8 3l1.2 1.4M8 13.4v-3.2M6.8 11.6L8 13l1.2-1.4M5.4 11.2l1-1.4M10.6 11.2l-1-1.4M5.4 6.2l1 1.4M10.6 6.2l-1 1.4"/>`,
  zoomIn: `<circle ${S} cx="7" cy="7" r="4.2"/><path ${S} d="M10.2 10.2L13.4 13.4M5.2 7h3.6M7 5.2v3.6"/>`,
  zoomOut: `<circle ${S} cx="7" cy="7" r="4.2"/><path ${S} d="M10.2 10.2L13.4 13.4M5.2 7h3.6"/>`,
  fitProject: `<path ${S} d="M2.6 5.4v-2.8h2.8M13.4 5.4v-2.8h-2.8M2.6 10.6v2.8h2.8M13.4 10.6v2.8h-2.8M5 8h6"/>`,
  fitSelection: `<path ${S} d="M2.6 5.4v-2.8h2.8M13.4 5.4v-2.8h-2.8M2.6 10.6v2.8h2.8M13.4 10.6v2.8h-2.8"/><rect ${S} x="5" y="6.2" width="6" height="3.6"/>`,
  search: `<circle ${S} cx="6.8" cy="6.8" r="4"/><path ${S} d="M9.8 9.8L13.4 13.4"/>`,
  dragDots: `<circle ${F} cx="6" cy="4" r="1"/><circle ${F} cx="10" cy="4" r="1"/><circle ${F} cx="6" cy="8" r="1"/><circle ${F} cx="10" cy="8" r="1"/><circle ${F} cx="6" cy="12" r="1"/><circle ${F} cx="10" cy="12" r="1"/>`,
  folder: `<path ${S} d="M2.2 4.4h4.2l1.2 1.4h6v6.6h-11.4z"/>`,
  speed: `<path ${S} d="M3.2 11.2a5.6 5.6 0 1 1 9.6 0M8 8.6l2.6-2.4"/>`,
  relink: `<path ${S} d="M2.6 6.6a5.4 5.4 0 0 1 9.2-2.8M13.4 6.4V3M13.4 6.4H10M13.4 9.4a5.4 5.4 0 0 1-9.2 2.8M2.6 9.6v3.4M2.6 9.6H6"/>`,
};

/** Возвращает SVG-строку иконки. */
export function iconMarkup(name, size = 16) {
  const body = ICONS[name] || ICONS.info;
  return `<svg class="vf-icon" width="${size}" height="${size}" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
}

/** Возвращает SVG-элемент иконки. */
export function icon(name, size = 16) {
  const wrap = document.createElement('span');
  wrap.className = 'vf-icon-wrap';
  wrap.innerHTML = iconMarkup(name, size);
  return wrap.firstElementChild;
}

export const iconNames = Object.keys(ICONS);
