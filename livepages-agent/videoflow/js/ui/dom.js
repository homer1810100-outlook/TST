/**
 * VideoFlow — минимальные DOM-помощники. Без внешних зависимостей.
 */
import { DEFAULT_LOCALE, normalizeLocale, translateText } from '../i18n/catalog.js?v=vf20261226f';

let activeLocale = DEFAULT_LOCALE;
const localizedNodes = new Set();

function resolveCreationLocale() {
  try {
    const activeRoot = document.activeElement?.closest?.('.vf-editor');
    return normalizeLocale(activeRoot?.dataset.vfLocale || activeLocale);
  } catch {
    return activeLocale;
  }
}

function bindLocalized(node, property, source, locale) {
  localizedNodes.add({ node, property, source: String(source), rendered: translateText(source, locale) });
}

function assignLocalized(node, property, value) {
  if (property === 'textContent') node.textContent = value;
  else if (property === 'nodeValue') node.nodeValue = value;
  else node.setAttribute(property, value);
}

export function setDomLocale(locale, root = null) {
  activeLocale = normalizeLocale(locale);
  for (const record of localizedNodes) {
    const { node, property } = record;
    if (!node.isConnected) {
      localizedNodes.delete(record);
      continue;
    }
    if (root && node !== root && !root.contains(node)) continue;

    const current = property === 'textContent'
      ? node.textContent
      : property === 'nodeValue'
        ? node.nodeValue
        : node.getAttribute(property);
    if (current !== record.rendered) record.source = String(current ?? '');
    record.rendered = translateText(record.source, activeLocale);
    assignLocalized(node, property, record.rendered);
  }
  if (root?.dataset) root.dataset.vfLocale = activeLocale;
  return activeLocale;
}

export function t(text, locale = resolveCreationLocale()) {
  return translateText(text, locale);
}

export function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  const locale = resolveCreationLocale();
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') {
      const source = String(value);
      const rendered = translateText(source, locale);
      node.textContent = rendered;
      bindLocalized(node, 'textContent', source, locale);
    } else if (key === 'html') node.innerHTML = value;
    else if (key === 'style' && typeof value === 'object') Object.assign(node.style, value);
    else if (key.startsWith('on') && typeof value === 'function') {
      node.addEventListener(key.slice(2).toLowerCase(), value);
    } else if (key === 'dataset' && typeof value === 'object') {
      for (const [dk, dv] of Object.entries(value)) {
        if (dv != null) node.dataset[dk] = String(dv);
      }
    } else if (['title', 'placeholder', 'aria-label', 'aria-description'].includes(key)) {
      const source = String(value);
      const rendered = translateText(source, locale);
      node.setAttribute(key, rendered);
      bindLocalized(node, key, source, locale);
    // Булевы значения — атрибутом 'true' строкой: draggable является
    // enumerated-атрибутом («true»/«false»), пустое значение невалидно
    // и не включает перетаскивание в браузерах.
    } else if (value === true) node.setAttribute(key, 'true');
    else node.setAttribute(key, String(value));
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child == null || child === false) continue;
    if (typeof child === 'string') {
      const textNode = document.createTextNode(translateText(child, locale));
      bindLocalized(textNode, 'nodeValue', child, locale);
      node.appendChild(textNode);
    } else node.appendChild(child);
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) node.removeChild(node.firstChild);
  return node;
}

/** Упрощённая шина событий экземпляра (п. 28.2: локальный механизм, без глобальной шины). */
export function createEmitter() {
  const handlers = new Map();
  return {
    on(type, fn) {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
      return () => this.off(type, fn);
    },
    off(type, fn) {
      const set = handlers.get(type);
      if (set) set.delete(fn);
    },
    emit(type, data) {
      const set = handlers.get(type);
      if (set) for (const fn of [...set]) fn(data);
      const any = handlers.get('*');
      if (any) for (const fn of [...any]) fn({ type, data });
    },
    clear() {
      handlers.clear();
    },
  };
}
