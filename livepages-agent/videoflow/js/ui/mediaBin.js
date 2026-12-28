/**
 * VideoFlow — медиатека и вкладка регионов (сворачиваемая левая панель).
 * Slice 0: выбор медиа через локальный агент; байты источника остаются на диске,
 * браузер получает только подписанный Range-URL. Вкладка регионов — данные проекта.
 */

import { el, clear, t } from './dom.js?v=vf20261226f';
import { icon } from './icons.js?v=vf20261226f';
import { showDialog, closeDialog } from './dialogs.js?v=vf20261226f';
import { checkLocalAgent, listRoots, listDirectory } from '../agent/localAgent.js?v=vf20261226f';
import { formatTimecode } from '../core/time.js?v=vf20261226f';

const ASSET_ICONS = { video: 'film', audio: 'music', image: 'image' };

export function createMediaBin(ctx) {
  let currentTab = 'media';

  const tabsEl = el('div', { class: 'vf-tabs' });
  const bodyEl = el('div', { class: 'vf-panel-body' });

  // Relink (п. 4.4, 26.4): выбор нового файла для источника и явное
  // подтверждение при несовпадающем fingerprint.
  const relinkInput = el('input', {
    type: 'file',
    accept: 'video/*,audio/*,image/*,.mp4,.mov,.webm,.mkv,.avi,.mp3,.wav,.aac,.m4a,.ogg,.flac,.png,.jpg,.jpeg,.gif,.webp',
    style: { display: 'none' },
  });
  let pendingConfirm = null; // { assetId, file, fileName } — ожидание подтверждения замены

  // ── Импорт через пикер (DEC-112): модалка в системе диалогов редактора. ──
  // Служит для запуска вне LivePages (окно Tauri / отдельная вкладка), где
  // панель ФАЙЛЫ недоступна; в iframe lp2 импорт — drag & drop из ФАЙЛОВ.
  async function openImportDialog() {
    const locale = ctx.state.locale;
    try {
      await checkLocalAgent();
    } catch (e) {
      ctx.bus.emit('status', t('Локальный агент не подключён', locale));
      return;
    }
    const mediaExt = /\.(mp4|mov|webm|mkv|avi)$/i;
    const sel = new Set();
    let current = '';
    let listing = { entries: [], parent: null };

    const pathLabel = el('div', { style: { fontSize: '12px', opacity: '.72', overflowWrap: 'anywhere' } });
    const listEl = el('div', { class: 'vf-import-list' });
    const hint = el('div', { style: { fontSize: '11px', opacity: '.6', minHeight: '16px' } });
    const addBtn = el('button', { class: 'vf-btn vf-btn-primary', text: t('Добавить выбранные', locale), disabled: true });

    function refreshAdd() {
      addBtn.disabled = sel.size === 0;
      hint.textContent = sel.size ? t('Выбрано файлов: ', locale) + sel.size : '';
    }

    async function navigate(path) {
      clear(listEl);
      pathLabel.textContent = path || t('Этот компьютер', locale);
      current = path;
      try {
        listing = path ? await listDirectory(path) : { entries: (await listRoots()).roots || [], parent: null };
      } catch (e) {
        ctx.bus.emit('status', t('Не удалось прочитать каталог', locale));
        return;
      }
      if (path) {
        const up = el('button', { class: 'vf-import-row' }, [icon('relink', 14), el('span', { text: t('↑ На уровень выше', locale) })]);
        up.addEventListener('click', () => navigate(listing.parent != null ? listing.parent : path.replace(/[\\/][^\\/]+$/, '') || ''));
        listEl.appendChild(up);
      }
      for (const entry of (listing.entries || [])) {
        const name = entry.name || entry.path || '';
        const isDir = !!entry.is_dir;
        const isMedia = !isDir && mediaExt.test(name);
        const row = el('button', { class: 'vf-import-row' + (isMedia ? '' : isDir ? '' : ' vf-muted') }, [
          el('span', { text: name, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }),
          el('span', { class: 'vf-import-kind', text: isDir ? t('Папка', locale) : isMedia ? (entry.size ? PfSize(entry.size) : '') : '' }),
        ]);
        if (!isDir && !isMedia) return_void(row);
        else if (isDir) {
          row.addEventListener('click', () => navigate(entry.path || joinPath(path, name)));
        } else {
          row.addEventListener('click', () => {
            const key = entry.path || joinPath(path, name);
            if (sel.has(key)) { sel.delete(key); row.classList.remove('vf-selected'); }
            else { sel.add(key); row.classList.add('vf-selected'); }
            refreshAdd();
          });
        }
        listEl.appendChild(row);
      }
    }

    function return_void(row) {
      row.disabled = true;
    }

    function PfSize(n) {
      if (n >= 1073741824) return (n / 1073741824).toFixed(1) + ' GB';
      if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
      if (n >= 1024) return (n / 1024).toFixed(0) + ' KB';
      return n + ' B';
    }

    function joinPath(base, name) {
      if (!base) return name;
      return base.endsWith('\\') || base.endsWith('/') ? base + name : base + '\\' + name;
    }

    addBtn.addEventListener('click', async () => {
      closeDialog();
      if (sel.size) await ctx.api.importAgentPaths([...sel]);
    });

    showDialog(ctx.root, t('Выбрать медиафайлы', locale), [pathLabel, listEl, hint], [
      (() => { const b = el('button', { class: 'vf-btn', text: t('Отмена', locale) }); b.addEventListener('click', () => closeDialog()); return b; })(),
      addBtn,
    ], { working: true });
    navigate('');
  }

  const tabMedia = el('div', { class: 'vf-tab vf-active', text: 'Медиа' });
  const tabRegions = el('div', { class: 'vf-tab', text: 'Регионы' });
  tabsEl.append(tabMedia, tabRegions);

  function setTab(name) {
    currentTab = name;
    tabMedia.classList.toggle('vf-active', name === 'media');
    tabRegions.classList.toggle('vf-active', name === 'regions');
    render();
  }
  tabMedia.addEventListener('click', () => setTab('media'));
  tabRegions.addEventListener('click', () => setTab('regions'));

  /** Миниатюра источника (MEDIA-02, п. 25.2 — приоритет генерации №1).
   * Состояния: загрузка → готово / недоступно. */
  function requestThumb(asset, canvas, holder) {
    const frames = ctx.frames;
    if (!frames) return;
    frames.request({
      assetId: asset.id,
      fingerprint: asset.fingerprint,
      time: asset.duration > 0 ? asset.duration * 0.1 : 0,
      width: 72,
      height: 40,
      streamId: null,
      kind: asset.kind,
      fit: 'contain',
      priority: 1,
    }, (frame) => {
      if (!frame) {
        holder.classList.remove('vf-thumb-loading');
        holder.classList.add('vf-thumb-unavailable');
        return;
      }
      holder.classList.remove('vf-thumb-loading', 'vf-thumb-unavailable');
      holder.classList.add('vf-thumb-ok');
      const c = canvas.getContext('2d');
      c.clearRect(0, 0, canvas.width, canvas.height);
      c.drawImage(frame, 0, 0, canvas.width, canvas.height);
    });
  }

  function renderMedia() {
    const assets = ctx.state.project.assets || [];
    // Импорт: в iframe LivePages — drag & drop из панели ФАЙЛЫ (кнопки нет);
    // вне хоста (окно Tauri / отдельная вкладка, DEC-112) — кнопка «+» с пикером.
    const standalone = (window.self === window.top);
    const toolbarNodes = [];
    if (standalone) {
      const importBtn = el('button', { class: 'vf-btn vf-btn-icon', title: t('Импорт файлов', ctx.state.locale) }, [icon('plus', 14)]);
      importBtn.addEventListener('click', openImportDialog);
      toolbarNodes.push(importBtn);
    }
    toolbarNodes.push(el('input', { class: 'vf-input vf-search', placeholder: 'Поиск…', disabled: true, title: 'Поиск появится с миниатюрами (MEDIA-02)' }));
    const toolbar = el('div', { class: 'vf-panel-toolbar' }, toolbarNodes);
    bodyEl.appendChild(toolbar);

    if (assets.length === 0) {
      bodyEl.appendChild(
        el('div', { class: 'vf-empty-state' }, [
          icon('folder', 22),
          el('div', { class: 'vf-empty-title', text: 'Медиатека пуста' }),
          el('div', { class: 'vf-empty-hint', text: (window.self === window.top)
            ? t('Нажмите «+» для выбора файлов или перетащите их из проводника.', ctx.state.locale)
            : t('Перетащите видео из панели ФАЙЛЫ (диски вашего компьютера).', ctx.state.locale) }),
        ])
      );
      return;
    }

    const list = el('div', { class: 'vf-list' });
    for (const asset of assets) {
      const selected = ctx.state.selectedAssetId === asset.id;
      const hasFile = !!(ctx.mediaStore && ctx.mediaStore.has(asset.id)); // файл доступен? (п. 26.4)
      const thumbCanvas = el('canvas', { class: 'vf-thumb-canvas' });
      thumbCanvas.width = 72;
      thumbCanvas.height = 40;
      const holder = el('div', { class: `vf-thumb ${hasFile ? 'vf-thumb-loading' : 'vf-thumb-unavailable'}` }, [thumbCanvas]);
      const item = el('div', {
        class: `vf-list-item${selected ? ' vf-selected' : ''}${hasFile ? '' : ' vf-offline'}`,
        title: asset.name,
        draggable: true,
      }, [
        holder,
        el('span', { class: 'vf-list-icon' }, [icon(ASSET_ICONS[asset.kind] || 'film', 14)]),
        el('span', { class: 'vf-list-name', text: asset.name }),
        hasFile
          ? el('span', { class: 'vf-list-info', text: asset.duration != null ? formatTimecode(asset.duration) : '—' })
          : el('span', { class: 'vf-offline-badge', text: 'файл отсутствует' }),
      ]);
      item.addEventListener('click', () => {
        ctx.state.selectedAssetId = asset.id;
        render();
        ctx.bus.emit('sourceRefresh'); // «Источник» показывает выбранный файл (FIX-4)
      });
      item.addEventListener('dblclick', () => ctx.api.addAssetToTimeline(asset.id));
      // Драг карточки на таймлайн (п. 4.1): источник перетаскивается мышью.
      item.addEventListener('dragstart', (e) => {
        if (!e.dataTransfer) return;
        e.dataTransfer.setData('application/x-videoflow-asset', asset.id);
        e.dataTransfer.setData('text/plain', asset.name);
        e.dataTransfer.effectAllowed = 'copy';
      });
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        ctx.state.selectedAssetId = asset.id;
        render();
        ctx.bus.emit('sourceRefresh');
        ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'asset', asset });
      });
      list.appendChild(item);
      if (hasFile) requestThumb(asset, thumbCanvas, holder);
    }
    bodyEl.appendChild(list);

    // Предпросмотр отдельного источника (п. 4.4).
    const selectedAsset = assets.find((a) => a.id === ctx.state.selectedAssetId);
    if (selectedAsset) renderPreview(selectedAsset);
  }

  /** Предпросмотр отдельного источника (п. 4.4): крупный кадр, факты файла,
   * статус доступности, Relink с проверкой fingerprint (п. 26.4). */
  function renderPreview(asset) {
    const hasFile = !!(ctx.mediaStore && ctx.mediaStore.has(asset.id));
    const fp = asset.fingerprint;
    const facts = el('div', { class: 'vf-preview-facts' }, [
      el('div', { class: 'vf-preview-name', text: asset.name, title: asset.name }),
      el('div', {
        class: 'vf-preview-meta',
        text: `${asset.kind}${asset.duration != null ? ` · ${formatTimecode(asset.duration)}` : ''}${fp && fp.size != null ? ` · ${(fp.size / 1048576).toFixed(1)} МБ` : ''}`,
      }),
      el('div', {
        class: `vf-preview-status${hasFile ? ' vf-ok' : ' vf-offline'}`,
        text: hasFile
          ? (fp ? `файл доступен · fingerprint ${fp.size}/${fp.mtime}` : 'файл доступен')
          : 'файл отсутствует — требуется relink',
      }),
    ]);

    const buttons = el('div', { class: 'vf-preview-actions' });
    const relinkBtn = el('button', { class: 'vf-btn', text: 'Relink…', title: 'Найти новый файл источника' });
    relinkBtn.addEventListener('click', () => startRelink(asset));
    buttons.appendChild(relinkBtn);
    if (!hasFile) relinkBtn.classList.add('vf-btn-primary');

    const box = el('div', { class: 'vf-media-preview' }, [facts, buttons]);

    // Явное подтверждение несовпадающего fingerprint (п. 26.4).
    if (pendingConfirm && pendingConfirm.assetId === asset.id) {
      const warn = el('div', { class: 'vf-preview-warn' }, [
        el('div', { text: `Fingerprint нового файла не совпадает с исходным (${pendingConfirm.fileName}).` }),
      ]);
      const confirmBtn = el('button', { class: 'vf-btn vf-btn-danger', text: 'Всё равно заменить' });
      confirmBtn.addEventListener('click', () => {
        const pending = pendingConfirm;
        pendingConfirm = null;
        doRelink(pending.assetId, pending.file, true);
      });
      const cancelBtn = el('button', { class: 'vf-btn', text: 'Отмена' });
      cancelBtn.addEventListener('click', () => {
        pendingConfirm = null;
        render();
      });
      warn.append(confirmBtn, cancelBtn);
      box.appendChild(warn);
    }
    bodyEl.appendChild(box);
  }

  /** Выбор нового файла для relink. */
  function startRelink(asset) {
    pendingConfirm = null;
    relinkInput.onchange = () => {
      const file = relinkInput.files && relinkInput.files[0];
      relinkInput.value = '';
      if (file) doRelink(asset.id, file, false);
    };
    relinkInput.click();
  }

  async function doRelink(assetId, file, confirm) {
    const res = await ctx.api.relinkAsset(assetId, file, { confirm });
    if (!res.ok && res.error && res.error.requiresConfirm) {
      pendingConfirm = { assetId, file, fileName: file.name }; // явное подтверждение пользователя
      render();
      return;
    }
    pendingConfirm = null;
    render();
    if (!res.ok) ctx.bus.emit('status', `Relink: ${res.error ? res.error.message : 'ошибка'}`);
  }

  function renderRegions() {
    const regions = ctx.state.project.regions || [];
    const addBtn = el('button', {
      class: 'vf-btn vf-btn-icon',
      title: 'Создать регион из выделения (R)',
    }, [icon('plus', 14)]);
    addBtn.addEventListener('click', () => ctx.api.createRegion());
    const toolbar = el('div', { class: 'vf-panel-toolbar' }, [addBtn]);
    bodyEl.appendChild(toolbar);

    if (regions.length === 0) {
      bodyEl.appendChild(
        el('div', { class: 'vf-empty-state' }, [
          icon('flag', 22),
          el('div', { class: 'vf-empty-title', text: 'Регионов нет' }),
          el('div', { class: 'vf-empty-hint', text: 'Именованные интервалы создаются из временного выделения (I/O, инструмент G, затем R).' }),
        ])
      );
      return;
    }

    const list = el('div', { class: 'vf-list' });
    for (const region of regions) {
      const selected = ctx.state.selection.regionIds.includes(region.id);
      const item = el('div', { class: `vf-list-item${selected ? ' vf-selected' : ''}` }, [
        el('span', { class: 'vf-color-swatch', style: { background: region.color || '#3B82F6' } }),
        el('span', { class: 'vf-list-name', text: region.name || 'Регион' }),
        el('span', { class: 'vf-list-info', text: `${formatTimecode(region.start)}–${formatTimecode(region.end)}` }),
      ]);
      item.addEventListener('click', () => {
        ctx.state.selection = {
          clipIds: [],
          regionIds: [region.id],
          transitionIds: [],
          range: ctx.state.selection.range,
        };
        ctx.bus.emit('selection', ctx.state.selection);
        ctx.bus.emit('scrollToTime', region.start);
      });
      item.addEventListener('dblclick', () => ctx.bus.emit('fitRegion', region));
      item.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        // ПКМ тоже выделяет регион (п. 11.2) — выделение сопровождает меню.
        ctx.state.selection = {
          clipIds: [],
          regionIds: [region.id],
          transitionIds: [],
          range: ctx.state.selection.range,
        };
        ctx.bus.emit('selection', ctx.state.selection);
        ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'region', region });
      });
      list.appendChild(item);
    }
    bodyEl.appendChild(list);
  }

  function render() {
    clear(bodyEl);
    if (currentTab === 'media') renderMedia();
    else renderRegions();
  }

  bodyEl.addEventListener('contextmenu', (e) => {
    if (e.target !== bodyEl && !e.target.classList?.contains('vf-empty-state')) return;
    e.preventDefault();
    ctx.bus.emit('contextMenu', { x: e.clientX, y: e.clientY, kind: 'mediaBin' });
  });

  // Drag & drop файлов в медиатеку (п. 4.1).
  const element = el('div', { class: 'vf-panel-left vf-media-drop' }, [tabsEl, bodyEl, relinkInput]);
  let dragDepth = 0;
  // Принимаем оба источника: файлы из ОС ('Files') и пути из панели ФАЙЛЫ
  // LivePages ('text/plain' — дерево и сетка файлового менеджера).
  const draggable = (dt) => {
    if (!dt) return false;
    const types = [...dt.types];
    return types.includes('Files') || types.includes('text/plain');
  };
  element.addEventListener('dragenter', (e) => {
    if (!draggable(e.dataTransfer)) return;
    e.preventDefault();
    dragDepth += 1;
    element.classList.add('vf-drag-over');
  });
  element.addEventListener('dragover', (e) => {
    if (!draggable(e.dataTransfer)) return;
    e.preventDefault();
  });
  element.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) element.classList.remove('vf-drag-over');
  });
  element.addEventListener('drop', (e) => {
    if (!e.dataTransfer) return;
    e.preventDefault();
    dragDepth = 0;
    element.classList.remove('vf-drag-over');
    // Драг из панели ФАЙЛЫ (LivePages): пути передаются в text/plain,
    // по одному в строке (кросс-доменный iframe видит только text/plain).
    const paths = (e.dataTransfer.getData('text/plain') || '')
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    if (paths.length) {
      ctx.api.importAgentPaths(paths);
      return;
    }
    const files = e.dataTransfer.files;
    if (files && files.length && window.self === window.top) {
      // Вне iframe (Tauri перехватывает OS-драг на уровне окна — см. main.js);
      // сюда попадаем только в браузерной вкладке, где пути недоступны.
      ctx.bus.emit('status', t('Браузер не передаёт путь файла из проводника — выберите файлы кнопкой «+».', ctx.state.locale));
    }
  });

  ctx.bus.on('mediaImport', openImportDialog);
  ctx.bus.on('mediaRelink', (asset) => {
    // Relink из контекстного меню (п. 4.4): работает и для отсутствующих файлов.
    const target = (ctx.state.project.assets || []).find((a) => a.id === (asset && asset.id))
      || (ctx.state.selectedAssetId
        ? (ctx.state.project.assets || []).find((a) => a.id === ctx.state.selectedAssetId)
        : null);
    if (target) {
      setTab('media');
      startRelink(target);
    }
  });
  ctx.bus.on('project', render);
  ctx.bus.on('selection', render);

  render();

  return { element, render, openImportDialog };
}
