/**
 * VideoFlow — автономный запуск.
 * Стили продукта остаются изолированы в корне .vf-editor.
 */

import { createVideoFlow } from './app.js?v=vf20261226f';
import { createLocaleMock } from './i18n/localeMock.js?v=vf20261226f';

const rootEl = document.getElementById('videoflow-root');

function storedTheme() {
  try {
    return localStorage.getItem('vf-shell-theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

// Хост-интеграция (ADR-10): тема и локаль передаются хостом в query
// (?theme=light|dark&locale=en|ru) — приоритет над localStorage этого origin.
// Тема по умолчанию теперь светлая, чтобы соответствовать системной теме хоста,
// если параметров нет (автономный запуск из окна Tauri).
function launchTheme() {
  const q = new URLSearchParams(window.location.search).get('theme');
  if (q === 'light' || q === 'dark') return q;
  const saved = storedTheme();
  if (saved !== 'dark') return saved;
  return (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) ? 'light' : 'dark';
}

function launchLocale(localeMock) {
  const q = new URLSearchParams(window.location.search).get('locale');
  if (q) return String(q).toLowerCase() === 'ru' ? 'ru' : 'en';
  return localeMock.getLocale();
}

const localeMock = createLocaleMock();
const editor = createVideoFlow({
  container: rootEl,
  theme: launchTheme(),
  locale: launchLocale(localeMock),
  localeAdapter: localeMock,
  onEvent: (e) => {
    if (e.type === 'error') console.warn('VideoFlow error:', e.message);
  },
});

// Экземпляр доступен для проверки из консоли и будущего хоста (LivePages).
window.videoflow = editor;

// ── Хост-интеграция (DEC-112) ──────────────────────────────────────────────

// Приём путей из дропа, перехваченного host-страницей: кросс-доменный iframe
// не получает dataTransfer внешнего драга, поэтому lp2 ловит drop на обёртке
// и пересылает пути через postMessage. Принимаем только сообщения с origin,
// который хост передал в ?origin= (пусто при автономном запуске — слушателя нет).
const hostOrigin = new URLSearchParams(window.location.search).get('origin');
if (hostOrigin) {
  window.addEventListener('message', (event) => {
    if (event.origin !== hostOrigin) return;
    if (event.data && event.data.type === 'vf_import_paths' && Array.isArray(event.data.paths)) {
      editor.importAgentPaths(event.data.paths);
    }
  });
}

// OS-драг в окне Tauri (десктоп-запуск): абсолютные пути даёт событие
// drag-drop самого окна (HTML5-drag в Tauri отключён при dragDropEnabled).
// В браузере window.__TAURI__ отсутствует — ветка не активируется.
(async () => {
  try {
    const tauri = window.__TAURI__;
    if (!tauri || !tauri.event || typeof tauri.event.listen !== 'function') return;
    await tauri.event.listen('tauri://drag-drop', ({ payload }) => {
      const paths = payload && Array.isArray(payload.paths) ? payload.paths : [];
      if (paths.length) editor.importAgentPaths(paths);
    });
  } catch {
    // API недоступен (нет capability / браузер) — импорт через «+» и меню.
  }
})();
