/**
 * VideoFlow — верхняя инструментальная панель (п. 18).
 * Меню проекта, монтажа, инструментов; Undo/Redo; имя проекта; образцы диалогов.
 */

import { el, clear, t } from './dom.js?v=vf20261226f';
import { icon } from './icons.js?v=vf20261226f';

function menuButton(label, iconName) {
  return el('button', { class: 'vf-btn', title: label }, [icon(iconName, 14), el('span', { class: 'vf-btn-label', text: label })]);
}

function showDropdown(anchor, items, root) {
  const existing = anchor.querySelector('.vf-menu');
  if (existing) {
    existing.remove();
    return;
  }
  closeAllDropdowns(root);
  const menu = el('div', { class: 'vf-menu' });
  for (const item of items) {
    if (item.separator) {
      menu.appendChild(el('div', { class: 'vf-menu-sep' }));
      continue;
    }
    const row = el('div', {
      class: `vf-menu-item${item.enabled === false ? ' vf-disabled' : ''}`,
      title: item.reason && item.enabled === false ? item.reason : item.label,
    }, [
      item.icon ? icon(item.icon, 14) : el('span', { style: { width: '14px' } }),
      el('span', { text: item.label }),
      item.shortcut ? el('span', { class: 'vf-menu-shortcut', text: item.shortcut }) : null,
    ]);
    if (item.enabled !== false && typeof item.action === 'function') {
      row.addEventListener('click', () => {
        closeAllDropdowns(root);
        item.action();
      });
    }
    menu.appendChild(row);
  }
  anchor.appendChild(menu);

  const onDown = (e) => {
    if (!anchor.contains(e.target)) {
      menu.remove();
      document.removeEventListener('pointerdown', onDown, true);
    }
  };
  document.addEventListener('pointerdown', onDown, true);
}

function closeAllDropdowns(root) {
  for (const m of root.querySelectorAll('.vf-menu-anchor > .vf-menu')) m.remove();
}

export function createToolbar(ctx) {
  const root = ctx.root;

  const projectBtn = menuButton('Проект', 'menu');
  projectBtn.addEventListener('click', () =>
    showDropdown(projectBtn.parentElement, [
      {
        label: 'Новый проект',
        icon: 'plus',
        enabled: true,
        action: () => {
          if (ctx.api.isDirty()) {
            const ok = window.confirm(t('Проект содержит несохранённые изменения. Создать новый проект?', ctx.state.locale));
            if (!ok) return;
          }
          ctx.api.newProject();
          ctx.bus.emit('status', 'Создан новый проект');
        },
      },
      {
        label: 'Открыть…',
        icon: 'folder',
        enabled: true,
        action: () => ctx.bus.emit('openProjectRequest'),
      },
      {
        label: 'Импорт файлов…',
        icon: 'folder',
        enabled: true,
        action: () => ctx.bus.emit('mediaImport'),
      },
      { label: 'Сохранить', icon: 'save', shortcut: 'Ctrl+S', enabled: true, action: () => ctx.api.saveProject() },
      { label: 'Сохранить как…', shortcut: 'Ctrl+Shift+S', enabled: true, action: () => ctx.api.saveProjectAs() },
      { separator: true },
      {
        label: 'Параметры проекта…',
        icon: 'gear',
        enabled: true,
        action: () => ctx.bus.emit('showProjectSettings'),
      },
      {
        label: 'Экспорт…',
        icon: 'exportIcon',
        enabled: true,
        action: () => ctx.bus.emit('showExport'),
      },
    ], root)
  );

  const editBtn = menuButton('Монтаж', 'scissors');
  editBtn.addEventListener('click', () =>
    showDropdown(editBtn.parentElement, [
      { label: 'Вырезать', shortcut: 'Ctrl+X', enabled: true, action: () => ctx.api.cutSelection() },
      { label: 'Копировать', shortcut: 'Ctrl+C', enabled: true, action: () => ctx.api.copySelection() },
      { label: 'Вставить', shortcut: 'Ctrl+V', enabled: true, action: () => ctx.api.pasteClipboard() },
      { label: 'Дублировать', shortcut: 'Ctrl+D', enabled: true, action: () => ctx.api.duplicateSelection() },
      { separator: true },
      {
        label: 'Удалить',
        shortcut: 'Delete',
        enabled: true,
        action: () => ctx.api.deleteSelection(), // текущий режим Ripple (target/all)
      },
      {
        label: 'Удалить с разрывом',
        shortcut: 'Shift+Delete',
        enabled: true,
        action: () => ctx.api.deleteSelection('none'), // разрыв остаётся
      },
      { label: 'Закрыть разрыв', enabled: true, action: () => ctx.api.closeGapAtPlayhead() },
      { separator: true },
      { label: 'Разрезать по плейхеду', shortcut: 'S', enabled: true, action: () => ctx.api.splitAtPlayhead() },
      { label: 'Склеить', enabled: true, action: () => ctx.api.mergeSelection() },
      { label: 'Скорость…', enabled: true, action: () => ctx.bus.emit('editSpeed') },
    ], root)
  );

  const toolsBtn = menuButton('Инструменты', 'select');
  toolsBtn.addEventListener('click', () =>
    showDropdown(toolsBtn.parentElement, [
      { label: 'Выбор', icon: 'select', shortcut: 'V', enabled: true, action: () => ctx.api.setTool('select') },
      { label: 'Диапазон', icon: 'range', shortcut: 'G', enabled: true, action: () => ctx.api.setTool('range') },
      { label: 'Нож', icon: 'knife', shortcut: 'B', enabled: true, action: () => ctx.api.setTool('knife') },
      { label: 'Рука', icon: 'hand', shortcut: 'H', enabled: true, action: () => ctx.api.setTool('hand') },
      { separator: true },
      {
        label: ctx.state.snap ? 'Snap: включён' : 'Snap: выключен',
        icon: 'snap',
        shortcut: 'N',
        enabled: true,
        action: () => ctx.api.toggleSnap(),
      },
    ], root)
  );

  const undoBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Undo (Ctrl+Z)' }, [icon('undo', 14)]);
  const redoBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Redo (Ctrl+Shift+Z / Ctrl+Y)' }, [icon('redo', 14)]);
  undoBtn.addEventListener('click', () => ctx.api.undo());
  redoBtn.addEventListener('click', () => ctx.api.redo());
  function syncHistoryButtons() {
    undoBtn.disabled = !ctx.api.canUndo();
    redoBtn.disabled = !ctx.api.canRedo();
  }
  ctx.bus.on('project', syncHistoryButtons);
  syncHistoryButtons();

  const nameEl = el('span', { class: 'vf-project-name', text: ctx.state.project.name, title: ctx.state.project.name });
  const modeBadge = el('span', { class: 'vf-project-badge', text: 'Пустой проект' });
  const title = el('div', { class: 'vf-project-title' }, [nameEl, modeBadge]);

  const settingsBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Параметры проекта (образец диалога)' }, [icon('sliders', 14)]);
  settingsBtn.addEventListener('click', () => ctx.bus.emit('showProjectSettings'));

  const languageBtn = menuButton(ctx.state.locale.toUpperCase(), 'globe');
  languageBtn.type = 'button';
  const languageAnchor = el('div', { class: 'vf-menu-anchor vf-locale-anchor' }, [languageBtn]);
  function syncLanguageButton() {
    clear(languageBtn);
    languageBtn.append(icon('globe', 14), el('span', { class: 'vf-btn-label', text: ctx.state.locale.toUpperCase() }));
    const label = t('Язык', ctx.state.locale);
    languageBtn.title = label;
    languageBtn.setAttribute('aria-label', label);
  }
  languageBtn.addEventListener('click', () => showDropdown(languageAnchor, [
    { label: 'Английский', enabled: true, action: () => ctx.api.setLocale('en') },
    { label: 'Русский', enabled: true, action: () => ctx.api.setLocale('ru') },
  ], root));
  ctx.bus.on('locale', syncLanguageButton);
  syncLanguageButton();

  const themeBtn = el('button', { class: 'vf-btn vf-btn-icon', type: 'button' });
  function syncThemeButton() {
    const toLight = ctx.state.theme === 'dark';
    const label = t(toLight ? 'Переключить на светлую тему' : 'Переключить на тёмную тему', ctx.state.locale);
    clear(themeBtn).appendChild(icon(toLight ? 'sun' : 'moon', 14));
    themeBtn.title = label;
    themeBtn.setAttribute('aria-label', label);
  }
  themeBtn.addEventListener('click', () => {
    const next = ctx.state.theme === 'dark' ? 'light' : 'dark';
    ctx.api.setTheme(next);
    try { localStorage.setItem('vf-shell-theme', next); } catch { /* local storage is optional */ }
  });
  ctx.bus.on('theme', syncThemeButton);
  ctx.bus.on('locale', syncThemeButton);
  syncThemeButton();
  const exportBtn = el('button', { class: 'vf-btn', title: 'Экспорт (образец диалога)' }, [icon('exportIcon', 14), el('span', { class: 'vf-btn-label', text: 'Экспорт' })]);
  exportBtn.addEventListener('click', () => ctx.bus.emit('showExport'));

  // Сворачивание/разворачивание панелей (п. 18: боковые панели сворачиваются полностью).
  const binBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Медиатека: свернуть/развернуть' }, [icon('folder', 14)]);
  const inspBtn = el('button', { class: 'vf-btn vf-btn-icon', title: 'Инспектор: свернуть/развернуть' }, [icon('info', 14)]);

  function panelHidden(cls) {
    return root.classList.contains(cls);
  }
  function syncPanelButtons() {
    const binHidden = panelHidden('vf-left-collapsed') || panelHidden('vf-narrow-mediabin');
    const inspHidden = panelHidden('vf-right-collapsed') || panelHidden('vf-narrow-inspector');
    binBtn.classList.toggle('vf-active', !binHidden);
    inspBtn.classList.toggle('vf-active', !inspHidden);
  }
  binBtn.addEventListener('click', () => {
    const hidden = panelHidden('vf-left-collapsed') || panelHidden('vf-narrow-mediabin');
    ctx.api.setLeftCollapsed(!hidden);
    syncPanelButtons();
  });
  inspBtn.addEventListener('click', () => {
    const hidden = panelHidden('vf-right-collapsed') || panelHidden('vf-narrow-inspector');
    ctx.api.setRightCollapsed(!hidden);
    syncPanelButtons();
  });
  ctx.bus.on('layoutChanged', syncPanelButtons);
  syncPanelButtons();

  const bar = el('div', { class: 'vf-toolbar' }, [
    el('div', { class: 'vf-menu-anchor' }, [projectBtn]),
    el('div', { class: 'vf-menu-anchor' }, [editBtn]),
    el('div', { class: 'vf-menu-anchor' }, [toolsBtn]),
    el('div', { class: 'vf-sep' }),
    undoBtn,
    redoBtn,
    title,
    binBtn,
    inspBtn,
    settingsBtn,
    languageAnchor,
    themeBtn,
    exportBtn,
  ]);

  function updateProjectTitle() {
    const p = ctx.state.project;
    nameEl.textContent = p.name;
    nameEl.title = p.name;
    const hasClips = (p.tracks || []).some((t) => (t.clips || []).length > 0);
    modeBadge.textContent = t(hasClips ? 'Проект' : 'Пустой проект', ctx.state.locale);
    closeAllDropdowns(root);
  }
  ctx.bus.on('project', updateProjectTitle);
  ctx.bus.on('locale', updateProjectTitle);
  updateProjectTitle();

  return {
    element: bar,
    updateSnapLabel() {
      closeAllDropdowns(root);
    },
  };
}
