/**
 * VideoFlow — точка интеграции редактора (п. 28).
 *
 * const editor = createVideoFlow({ container, theme, locale, localeAdapter, mediaAdapter,
 *   storageAdapter, agentAdapter, onEvent });
 *
 * STAGE 01: визуальный фундамент. createVideoFlow создаёт и уничтожает экземпляр;
 * операции монтажа/импорта/экспорта будут добавлены последующими этапами и
 * сейчас явно сообщают о недоступности, не выдавая её за готовую функцию.
 */

import { createEmitter, el, setDomLocale } from './ui/dom.js?v=vf20261226f';
import { DEFAULT_LOCALE, normalizeLocale, translateText } from './i18n/catalog.js?v=vf20261226f';
import { createEmptyProject, cloneProject, loadProject, serializeProject, IMAGE_DEFAULT_DURATION, nextId } from './core/project.js?v=vf20261226f';
import { createProjectFileStore, readProjectFile } from './storage/projectFiles.js?v=vf20261226f';
import { clipTimelineEnd, clipTimelineDuration, projectDuration, formatTimecode, MIN_CLIP_DURATION } from './core/time.js?v=vf20261226f';
import { SPEED_MIN, SPEED_MAX } from './core/validate.js?v=vf20261226f';
import { runComposite } from './core/operations.js?v=vf20261226f';
import { createMediaStore } from './media/mediaStore.js?v=vf20261226f';
import { checkLocalAgent, resolveMedia } from './agent/localAgent.js?v=vf20261226f';
import { detectKind, buildAssetDesc, probeFile, checkRelink } from './media/probe.js?v=vf20261226f';
import { createBrowserExtractor, createFrameProvider } from './media/frames.js?v=vf20261226f';
import { createBrowserWaveDecoder, createWaveProvider } from './media/waves.js?v=vf20261226f';
import { createHistory, applyOperation } from './core/history.js?v=vf20261226f';
import { createLayout } from './ui/layout.js?v=vf20261226f';
import { createToolbar } from './ui/toolbar.js?v=vf20261226f';
import { createMediaBin } from './ui/mediaBin.js?v=vf20261226f';
import { createInspector } from './ui/inspector.js?v=vf20261226f';
import { createMonitor } from './ui/monitor.js?v=vf20261226f';
import { createPlayer } from './playback/player.js?v=vf20261226f';
import { createTransport } from './ui/transport.js?v=vf20261226f';
import { createStatusBar } from './ui/statusbar.js?v=vf20261226f';
import { createTimeline } from './ui/timeline/timeline.js?v=vf20261226f';
import { createShortcuts } from './ui/shortcuts.js?v=vf20261226f';
import { showProjectSettingsDialog, showExportDialog, showTextInputDialog, showColorDialog, isDialogOpen, closeDialog } from './ui/dialogs.js?v=vf20261226f';
import {
  showContextMenu,
  closeContextMenu,
  videoClipMenu,
  trackHeaderMenu,
  gapMenu,
  regionMenu,
  mediaBinMenu,
  assetMenu,
  envelopePointMenu,
  transitionMenu,
} from './ui/contextMenu.js?v=vf20261226f';

function probeAgentStream(url, kind) {
  return new Promise((resolve, reject) => {
    const media = document.createElement(kind === 'video' ? 'video' : 'audio');
    media.crossOrigin = 'anonymous';
    media.preload = 'metadata';
    let settled = false;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      media.onloadedmetadata = null;
      media.onerror = null;
      media.removeAttribute('src');
      media.load();
      if (error) reject(error); else resolve(value);
    };
    const timer = setTimeout(() => finish(null, new Error('Метаданные медиа не загрузились')), 15000);
    media.onloadedmetadata = () => finish({
      duration: Number.isFinite(media.duration) && media.duration > 0 ? media.duration : undefined,
      width: kind === 'video' && media.videoWidth > 0 ? media.videoWidth : undefined,
      height: kind === 'video' && media.videoHeight > 0 ? media.videoHeight : undefined,
    });
    media.onerror = () => finish(null, new Error('Браузер не смог прочитать метаданные этого формата'));
    media.src = url;
    media.load();
  });
}

let instanceCounter = 0;

function emptyProjectForLocale(locale) {
  const project = createEmptyProject(normalizeLocale(locale) === 'en' ? 'New Project' : 'Новый проект');
  project.tracks[0].name = normalizeLocale(locale) === 'en' ? 'Video 1' : 'Видео 1';
  project.tracks[1].name = normalizeLocale(locale) === 'en' ? 'Audio 1' : 'Аудио 1';
  return project;
}

export function createVideoFlow(options = {}) {
  const { container, theme = 'dark', locale = DEFAULT_LOCALE, localeAdapter, onEvent, mediaAdapter, mediaFactory, imageFactory, audioContextFactory } = options;
  if (!container) throw new Error('createVideoFlow: требуется container');

  const instanceId = `vf${++instanceCounter}`;
  const bus = createEmitter();

  const projectFiles = createProjectFileStore();

  const state = {
    active: true,
    theme: theme === 'light' ? 'light' : 'dark',
    locale: normalizeLocale(locale),
    project: emptyProjectForLocale(locale),
    selection: { clipIds: [], regionIds: [], transitionIds: [], range: null },
    /** Редактируемая область размытия на мониторе (FX-04). */
    blurEdit: null,
    playhead: 0,
    tool: 'select',
    snap: true,
    clipboard: null, // буфер монтажа (TL-02b, п. 10.8) — видовое состояние экземпляра
    rippleMode: 'target', // режим Ripple удаления со сдвигом: 'target' | 'all' (TL-03b)
    selectedAssetId: null, // выбранный источник медиатеки (MEDIA-01, сессия)
    monitorMode: 'program', // 'program' | 'source' (STAGE 05, PLAY-01)
    dirty: false,
    destroyed: false,
  };

  const root = el('div', {
    class: 'vf-editor',
    dataset: { vfTheme: state.theme, vfLocale: state.locale, vfInstance: instanceId },
  });
  container.appendChild(root);
  setDomLocale(state.locale, root);

  const ctx = {
    root,
    state,
    bus,
    api: null, // заполняется ниже
  };

  /* ─── Публичные события хоста (п. 28.2) ─── */
  function emitHost(type, payload) {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ...payload });
      } catch (err) {
        // Ошибки хоста не должны ломать редактор.
        console.error('VideoFlow: onEvent', err);
      }
    }
  }
  bus.on('project', () => emitHost('project:changed', {}));
  bus.on('selection', () => emitHost('selection:changed', { selection: cloneSelection(state.selection) }));
  bus.on('playback', (data) => emitHost('playback:changed', data || {}));
  bus.on('status', (text) => emitHost('status', { text }));

  function cloneSelection(sel) {
    return { clipIds: [...sel.clipIds], regionIds: [...sel.regionIds], transitionIds: [...sel.transitionIds], range: sel.range ? { ...sel.range } : null };
  }

  /* ─── Единая точка выполнения монтажных операций (п. 10.1, 16) ───
   * Всё редактирование идёт отсюда: операция ядра → новый проект → один шаг
   * истории. Составной жест (несколько операций) фиксируется одним шагом. */
  let history = createHistory(state.project);
  // Runtime Media Store (п. 5 «Runtime», 4.1): File и blob-URL источников
  // экземпляра. Не сериализуется, не участвует в Undo (п. 5.1).
  const mediaStore = createMediaStore();
  // Кадры источников (MEDIA-02, п. 25.1–25.2): очередь, ограниченный кэш,
  // анти-устаревание. Извлечение — mediaAdapter (п. 28.1) либо браузером.
  const frameExtractor = mediaAdapter && typeof mediaAdapter.getFrame === 'function'
    ? { extract: (desc) => mediaAdapter.getFrame(desc), destroy: () => {} }
    : createBrowserExtractor();
  const frames = createFrameProvider({
    extractor: frameExtractor,
    getUrl: (assetId) => mediaStore.url(assetId), // браузерное извлечение кадров (п. 25.2)
    getFile: (assetId) => mediaStore.file(assetId),
  });
  // Аудиоволны (MEDIA-03, п. 25.3): браузерное декодирование либо расчёт
  // агентом (video_waveform); для крупных файлов предпочтителен агент.
  const waveProvider = createWaveProvider({
    decoder: createBrowserWaveDecoder(),
    mediaAdapter,
    getFile: (assetId) => mediaStore.file(assetId),
  });
  // Описания удалённых ассетов (runtime, не проект): для relink offline-клипов
  // с прежними streamId (п. 10.2, 26.4). Не сериализуется, чистится с проектом.
  const removedDescs = new Map();
  ctx.mediaStore = mediaStore;
  ctx.frames = frames;
  ctx.waves = waveProvider;

  function findProjectClip(clipId) {
    for (const track of state.project.tracks || []) {
      const clip = (track.clips || []).find((c) => c.id === clipId);
      if (clip) return clip;
    }
    return null;
  }

  function applyEdit(name, args) {
    const before = serializeProject(state.project);
    const composite = name === 'runComposite';
    const res = composite
      ? runComposite(state.project, (args && args.steps) || [])
      : applyOperation(history, state.project, name, args);
    if (!res.ok) {
      const first = (res.errors && res.errors[0]) || { message: 'операция отклонена' };
      bus.emit('status', `Операция «${name}» отклонена: ${first.message}`);
      return res;
    }
    // Read-only результат (без проекта) состояния не меняет.
    const changed = res.project
      ? (composite ? serializeProject(res.project) !== before : res.changed === true)
      : false;
    if (changed) {
      if (composite) history.push(res.project);
      state.project = res.project;
      state.dirty = true;
      bus.emit('project', state.project);
    }
    return { ...res, changed };
  }
  ctx.applyEdit = applyEdit;

  function suggestedProjectFilename() {
    const base = String(state.project.name || 'Мой проект')
      .trim()
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/\.+$/g, '') || 'Мой проект';
    return `${base}.vproj`;
  }

  /* ─── Публичный API (п. 28.1) ─── */
  const api = {
    newProject() {
      if (player.isPlaying()) player.pause(); // PLAY-04: замена проекта останавливает воспроизведение
      state.project = emptyProjectForLocale(state.locale);
      state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
      state.playhead = 0;
      state.selectedAssetId = null;
      mediaStore.revokeAll();
      frames.clear(); // ресурсы кадров — за пределами закрытого проекта (п. 25.1)
      waveProvider.clear(); // ресурсы волн — за пределами закрытого проекта (п. 25.1)
      projectFiles.clear();
      state.dirty = false;
      history = createHistory(state.project);
      bus.emit('project', state.project);
      bus.emit('selection', state.selection);
      bus.emit('playhead', state.playhead);
      return cloneProject(state.project);
    },

    openProject(project) {
      try {
        if (player.isPlaying()) player.pause(); // PLAY-04: замена проекта останавливает воспроизведение
        const loaded = loadProject(serializeProject(project));
        if (!loaded.ok) {
          const detail = (loaded.errors || []).map((item) => item.message).join('; ') || 'проект не прошёл проверку';
          throw new Error(detail);
        }
        const normalized = loaded.project;
        state.project = normalized;
        state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
        state.playhead = 0;
        state.selectedAssetId = null;
        mediaStore.revokeAll();
        frames.clear(); // ресурсы кадров — за пределами закрытого проекта (п. 25.1)
        waveProvider.clear(); // ресурсы волн — за пределами закрытого проекта (п. 25.1)
        projectFiles.clear();
        state.dirty = false;
        history = createHistory(state.project);
        bus.emit('project', state.project);
        bus.emit('selection', state.selection);
        bus.emit('playhead', state.playhead);
        emitHost('project:opened', {});
        return { ok: true };
      } catch (err) {
        bus.emit('status', `Открытие проекта: ${err.message}`);
        emitHost('error', { message: err.message });
        return { ok: false, error: { message: err.message } };
      }
    },

    getProject() {
      return cloneProject(state.project);
    },

    /**
     * Импорт источников (п. 4.1, 28.1). sources — File-подобные объекты
     * (file input, drag & drop). options.probe — подменяемая проба файлов
     * (детерминизм тестов); по умолчанию — браузерная проба метаданных.
     * Импорт нескольких файлов одной командой — один шаг истории (п. 16).
     * Атомарен: неизвестный тип одного файла отклоняет всю поставку.
     */
    async importSources(sources, options = {}) {
      const list = Array.from(sources || []);
      if (!list.length) {
        bus.emit('status', 'Нет файлов для импорта');
        return { ok: false, error: { code: 'NO_SOURCES', message: 'нет файлов для импорта' } };
      }
      const probe = typeof options.probe === 'function' ? options.probe : probeFile;
      // Фабрика ID потоков — на границе приложения (п. 10.1): ID уникальны
      // в масштабе проекта (валидатор проверяет глобальную уникальность).
      const streamId = () => nextId('stream');
      const descs = [];
      const files = [];
      for (const file of list) {
        const kind = detectKind(file);
        if (!kind) {
          bus.emit('status', `Импорт отклонён: неизвестный тип файла «${(file && file.name) || ''}»`);
          return { ok: false, error: { code: 'SOURCE_TYPE', message: `неизвестный тип файла «${(file && file.name) || ''}»` } };
        }
        let facts = { file, kind, streamId };
        try {
          const probed = await probe(file);
          if (probed && probed.ok && probed.facts) {
            facts = { ...probed.facts, file, kind, streamId };
          }
          // Проба не удалась: неизвестные поля остаются неизвестными (п. 6.4) —
          // описание импортируется без них.
        } catch { /* проба не обязательна для импорта */ }
        descs.push(buildAssetDesc(facts));
        files.push(file);
      }
      const res = applyEdit('importAssets', { assets: descs });
      if (!res.ok) return res;
      const ids = res.assetIds || [];
      ids.forEach((id, i) => mediaStore.put(id, files[i]));
      state.selectedAssetId = ids[0] || null;
      // Повторная отрисовка после регистрации файлов: без неё панель показывает
      // состояние до put (ложный бейдж «файл отсутствует» сразу после драга).
      bus.emit('project', state.project);
      bus.emit('status', `Импортировано источников: ${ids.length}`);
      return { ok: true, assetIds: ids };
    },

    /** Import paths selected through the local agent's filesystem picker. */
    async importAgentPaths(paths) {
      const selected = Array.from(paths || []);
      const tr = (text) => translateText(text, state.locale);
      if (!selected.length) return { ok: false, error: { code: 'NO_SOURCES', message: tr('Файлы не выбраны') } };
      try {
        await checkLocalAgent();
        // Режим источника (DEC-115, уточнение DEC-114): только в iframe внутри
        // https-страницы LivePages media-элементы с http://localhost блокирует
        // Chrome (mixed content) — там источник копируется в blob-хранилище.
        // Автономный запуск (окно Tauri, отдельная вкладка): страница и медиа на
        // одном loopback origin — прямое потоковое воспроизведение по Range (D7),
        // без копии; blob включается лишь как автоматический фолбэк, если прямой
        // поток не открылся.
        const embedded = (() => { try { return window.self !== window.top; } catch { return true; } })();
        const resolved = [];
        for (const path of selected) {
          const media = await resolveMedia(path);
          const name = String(path).split(/[\\/]/).pop() || 'video';
          let prepared = embedded ? await mediaStore.prepareRemote(media.media_url, media.size) : null;
          if (embedded) bus.emit('status', `${tr('Загрузка источника', state.locale)}: ${name}…`);
          const file = { name, size: media.size, lastModified: media.mtime * 1000, type: '' };
          let facts = {};
          try {
            facts = await probeAgentStream(prepared ? prepared.url : media.media_url, 'video');
          } catch (directError) {
            if (!prepared) {
              // Прямой поток не открылся — автоматический фолбэк на blob.
              try {
                prepared = await mediaStore.prepareRemote(media.media_url, media.size);
                facts = await probeAgentStream(prepared.url, 'video');
              } catch { /* metadata can remain unknown */ }
            }
          }
          const desc = buildAssetDesc({ file, kind: 'video', ...facts, streamId: () => nextId('stream') });
          desc.source = { type: 'host', path: null, ext: { agent: 'livepages' } };
          desc.fingerprint = { size: media.size, mtime: media.mtime * 1000 };
          resolved.push({ desc, media, name, prepared });
        }
        const result = applyEdit('importAssets', { assets: resolved.map((item) => item.desc) });
        if (!result.ok) return result;
        (result.assetIds || []).forEach((id, i) => mediaStore.putRemote(id, resolved[i].media.media_url, resolved[i].name, () => resolveMedia(selected[i]), resolved[i].prepared));
        state.selectedAssetId = (result.assetIds || [])[0] || null;
        bus.emit('project', state.project);
        bus.emit('status', `${tr('Добавлено источников')}: ${(result.assetIds || []).length}; ${tr('поток обслуживает локальный агент')}`);
        return { ok: true, assetIds: result.assetIds || [] };
      } catch (error) {
        bus.emit('status', `${tr('Импорт агента')}: ${error.message}`);
        return { ok: false, error: { code: 'AGENT_MEDIA', message: error.message } };
      }
    },

    /**
     * Удаление ассета (п. 4.1, 10.2): клипы сохраняются offline (CLIP_OFFLINE).
     * File/blob-URL удерживается в Media Store до закрытия проекта: ресурсы,
     * нужные для восстановления доступных источников при Undo, не уничтожаются
     * раньше, чем исчезнет необходимость (п. 16).
     */
    removeAsset(assetId) {
      const victim = (state.project.assets || []).find((a) => a.id === assetId);
      if (victim) removedDescs.set(assetId, cloneProject(victim)); // для relink offline-клипов
      const res = applyEdit('removeAsset', { assetId });
      if (res.ok) {
        if (state.selectedAssetId === assetId) state.selectedAssetId = null;
        frames.invalidateAsset(assetId); // кадры источника больше не нужны
        waveProvider.invalidateAsset(assetId); // и волны тоже
        bus.emit('status', 'Источник удалён: клипы сохранены offline (relink восстановит ссылку)');
      }
      return res;
    },

    /** Обновление миниатюр медиатеки (MEDIA-02, п. 25.2): сброс кэша и перезапрос. */
    refreshThumbnails() {
      frames.invalidate();
      bus.emit('project', state.project);
      bus.emit('status', 'Миниатюры обновляются…');
      return { ok: true };
    },

    /**
     * Скорость клипа (п. 10.7, 13.2): операция ядра setClipSpeed — исходная
     * выборка сохраняется, меняется длительность; связанная пара — вместе.
     * ripple: 'none' | 'target' | 'all' (сдвиг последующих клипов).
     */
    setClipSpeed(clipId, speed, ripple = 'none') {
      return applyEdit('setClipSpeed', { clipId, speed, ripple });
    },

    /** Диалог скорости для клипа (п. 13.2): ввод значения в рабочем диапазоне. */
    showSpeedDialog(clipId) {
      let clip = null;
      for (const track of state.project.tracks || []) {
        const found = (track.clips || []).find((c) => c.id === clipId);
        if (found) { clip = found; break; }
      }
      if (!clip) {
        bus.emit('status', 'Выделите клип для изменения скорости');
        return { ok: false, errors: [{ code: 'CLIP_NOT_FOUND', message: 'клип не найден' }] };
      }
      if (clip.kind === 'image') {
        bus.emit('status', 'Изображение не имеет скорости (п. 6.6)');
        return { ok: false, errors: [{ code: 'IMAGE_SPEED', message: 'изображение не имеет скорости' }] };
      }
      showTextInputDialog(root, {
        title: 'Скорость',
        label: `Множитель (${SPEED_MIN}…${SPEED_MAX})`,
        value: String(clip.speed != null ? clip.speed : 1),
        onOk: (text) => {
          const speed = Number(String(text).replace(',', '.'));
          if (!(speed >= SPEED_MIN && speed <= SPEED_MAX)) {
            bus.emit('status', `Скорость вне диапазона ${SPEED_MIN}…${SPEED_MAX}`);
            return;
          }
          const res = api.setClipSpeed(clipId, speed, state.rippleMode);
          if (res.ok) bus.emit('status', `Скорость: ${speed}×`);
        },
      });
      return { ok: true };
    },

    /**
     * Видеопараметры клипа (п. 13.1): fit, rotation, flipX/flipY и
     * видео-fade {duration, color}. Одна операция — один Undo.
     */
    setClipVideo(clipId, patch) {
      return applyEdit('setClipVideo', { clipId, patch });
    },

    /** Fade In/Out видеоклипа (п. 13.1): длительность и цвет затухания. */
    setVideoFade(clipId, side, fade) {
      const patch = {};
      patch[side] = {
        duration: Math.max(0, Number(fade && fade.duration) || 0),
        color: (fade && fade.color) || '#000000',
      };
      return applyEdit('setClipVideo', { clipId, patch });
    },

    /** Сохранение кадра монитора в PNG (FX-02, «Сохранение кадра»). */
    saveFrame() {
      const dataUrl = player.captureFrame();
      if (!dataUrl) {
        bus.emit('status', 'Кадр недоступен — монитор ещё не отрисован');
        return { ok: false, errors: [{ code: 'FRAME_UNAVAILABLE', message: 'кадр недоступен' }] };
      }
      const name = `VideoFlow-кадр-${formatTimecode(state.playhead).replace(/:/g, '-')}.png`;
      try {
        const a = document.createElement('a');
        a.href = dataUrl;
        a.download = name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } catch {
        bus.emit('status', 'Сохранение кадра недоступно в этом окне');
        return { ok: false, errors: [{ code: 'FRAME_SAVE_FAILED', message: 'не удалось сохранить' }] };
      }
      bus.emit('status', `Кадр сохранён: ${name}`);
      return { ok: true, name, dataUrl };
    },

    /* ─── Переходы (STAGE 06, FX-03; п. 14) ─── */
    /**
     * Создать переход через стык (п. 14.3): соседние стыкующиеся клипы
     * видеодорожки; материал перекрывается сдвигом правого клипа и последующих.
     * Длительность по умолчанию 0.75 с (в доступных пределах, п. 14.3).
     */
    createTransition(leftClipId, rightClipId, opts = {}) {
      const track = (state.project.tracks || [])
        .find((t) => (t.clips || []).some((c) => c.id === leftClipId));
      const left = findProjectClip(leftClipId);
      const right = findProjectClip(rightClipId);
      if (!track || !left || !right) {
        bus.emit('status', 'Клипы перехода не найдены');
        return { ok: false, errors: [{ code: 'TRANSITION_CLIPS', message: 'клипы не найдены' }] };
      }
      const avail = (c) => clipTimelineDuration(c) - MIN_CLIP_DURATION;
      // Явная длительность не подрезается молча: невозможная геометрия
      // отклоняется операцией (п. 14.5). По умолчанию — 0.75 с в пределах допустимого.
      let duration = opts.duration;
      if (duration == null) duration = Math.min(0.75, avail(left), avail(right));
      if (!(duration > 0)) {
        bus.emit('status', 'У клипов недостаточно материала для перехода (п. 14.3)');
        return { ok: false, errors: [{ code: 'TRANSITION_AVAILABLE', message: 'недостаточно материала' }] };
      }
      const res = applyEdit('setTransition', {
        trackId: track.id,
        leftClipId,
        rightClipId,
        type: opts.type || 'dissolve',
        duration,
        direction: opts.direction || 'left',
        audioCrossfade: opts.audioCrossfade !== false,
      });
      if (res.ok) bus.emit('status', `Переход создан: ${duration.toFixed(2)} с (стык воспроизводится в мониторе)`);
      else if (res.errors) bus.emit('status', res.errors[0].message);
      return res;
    },

    /** Изменить переход: тип, длительность, направление, аудиокроссфейд (п. 14.2). */
    updateTransition(transitionId, patch) {
      const tr = (state.project.transitions || []).find((t) => t.id === transitionId);
      if (!tr) {
        return { ok: false, errors: [{ code: 'TRANSITION_NOT_FOUND', message: 'переход не найден' }] };
      }
      const res = applyEdit('setTransition', {
        trackId: tr.trackId,
        leftClipId: tr.leftClipId,
        rightClipId: tr.rightClipId,
        type: patch.type !== undefined ? patch.type : tr.type,
        duration: patch.duration !== undefined ? patch.duration : tr.duration,
        direction: patch.direction !== undefined ? patch.direction : tr.direction,
        audioCrossfade: patch.audioCrossfade !== undefined ? patch.audioCrossfade : tr.audioCrossfade,
      });
      if (res.ok === false && res.errors) bus.emit('status', res.errors[0].message);
      return res;
    },

    /** Удалить переход: стык восстанавливается обратным сдвигом (п. 14.3). */
    removeTransition(transitionId) {
      const res = applyEdit('removeTransition', { transitionId });
      if (res.ok) bus.emit('status', 'Переход удалён, стык восстановлен');
      else if (res.errors) bus.emit('status', res.errors[0].message);
      return res;
    },

    /** Длительность перехода диалогом (п. 14.2). */
    showTransitionDurationDialog(transitionId) {
      const tr = (state.project.transitions || []).find((t) => t.id === transitionId);
      if (!tr) {
        bus.emit('status', 'Переход не найден');
        return { ok: false, errors: [{ code: 'TRANSITION_NOT_FOUND', message: 'переход не найден' }] };
      }
      showTextInputDialog(root, {
        title: 'Длительность перехода',
        label: 'Секунд:',
        value: String(tr.duration),
        onOk: (text) => {
          const d = Number(String(text).replace(',', '.'));
          if (!(d > 0)) {
            bus.emit('status', 'Длительность должна быть положительной');
            return;
          }
          const res = api.updateTransition(transitionId, { duration: d });
          if (res.ok) bus.emit('status', `Переход: ${d} с`);
        },
      });
      return { ok: true };
    },

    /* ─── Размытие (STAGE 06, FX-04; п. 13.3) ─── */
    /**
     * Добавить интервал размытия: по временному выделению (локально к клипу)
     * или на весь клип. Область задаётся на мониторе (п. 13.3).
     */
    addBlurEffect(clipId) {
      const clip = findProjectClip(clipId);
      if (!clip) {
        return { ok: false, errors: [{ code: 'CLIP_NOT_FOUND', message: 'клип не найден' }] };
      }
      const dur = clipTimelineDuration(clip);
      let start = 0;
      let end = dur;
      const range = state.selection.range;
      if (range && state.selection.clipIds.includes(clipId)) {
        const rs = Math.max(0, Math.min(range.start, range.end) - clip.timelineStart);
        const re = Math.min(dur, Math.max(range.start, range.end) - clip.timelineStart);
        if (re > rs + 0.05) { start = rs; end = re; }
      }
      const effectId = nextId('effect');
      const res = applyEdit('addEffect', {
        clipId, effectId, type: 'blur', start, end,
        params: { radius: 12, rect: null }, ext: {},
      });
      if (res.ok) {
        api.setBlurEdit(clipId, effectId);
        bus.emit('status', `Размытие добавлено (${start.toFixed(2)}…${end.toFixed(2)} с); область — на мониторе`);
      } else if (res.errors) bus.emit('status', res.errors[0].message);
      return res;
    },

    /** Изменение обработки (п. 10.2/13.3): интервал, включение, параметры. */
    updateBlurEffect(clipId, effectId, patch) {
      const clip = findProjectClip(clipId);
      const fx = clip && (clip.effects || []).find((e) => e.id === effectId);
      if (!fx) {
        return { ok: false, errors: [{ code: 'EFFECT_NOT_FOUND', message: 'обработка не найдена' }] };
      }
      const merged = { ...patch };
      if (patch.params) merged.params = { ...(fx.params || {}), ...patch.params };
      const res = applyEdit('updateEffect', { clipId, effectId, patch: merged });
      player.setEffectsPreview(clipId, effectId, null); // фиксация — без предпросмотра
      if (res.ok === false && res.errors) bus.emit('status', res.errors[0].message);
      return res;
    },

    /** Удаление обработки (п. 10.2). */
    removeBlurEffect(clipId, effectId) {
      const res = applyEdit('removeEffect', { clipId, effectId });
      if (state.blurEdit && state.blurEdit.effectId === effectId) api.setBlurEdit(null, null);
      if (res.ok) bus.emit('status', 'Размытие удалено');
      else if (res.errors) bus.emit('status', res.errors[0].message);
      return res;
    },

    /** Предпросмотр rect/radius при перетаскивании области (без операции). */
    previewBlurParams(clipId, effectId, params) {
      player.setEffectsPreview(clipId, effectId, params);
      player.refresh();
    },

    /** Выбрать обработку для правки области на мониторе (FX-04). */
    setBlurEdit(clipId, effectId) {
      state.blurEdit = clipId ? { clipId, effectId } : null;
      bus.emit('blurEdit', state.blurEdit);
    },

    /** Повторное связывание двух выделенных клипов (видео + звук, п. 9.1). */
    linkSelection() {
      const ids = state.selection.clipIds;
      if (ids.length !== 2) {
        bus.emit('status', 'Для связывания выделите ровно два клипа (видео и звук)');
        return { ok: false, errors: [{ code: 'ARG_CLIP_IDS', message: 'нужны два выделенных клипа' }] };
      }
      return applyEdit('linkClips', { clipIds: ids });
    },

    /** Разъединение выделенных клипов: удаляется только объект связи (п. 9.1). */
    unlinkSelection() {
      const ids = new Set(state.selection.clipIds);
      const linkIds = [...new Set((state.project.links || [])
        .filter((l) => (l.clipIds || []).some((id) => ids.has(id)))
        .map((l) => l.id))];
      if (!linkIds.length) {
        bus.emit('status', 'Среди выделенных нет связанных клипов');
        return { ok: false, errors: [{ code: 'LINK_NOT_FOUND', message: 'нет связей у выделенных клипов' }] };
      }
      const steps = linkIds.map((linkId) => ({ op: 'unlinkClips', args: { linkId } }));
      return applyEdit('runComposite', { steps });
    },

    /** Включение/отключение клипа (п. 10.2): отключённый клип не участвует. */
    toggleClipEnabled(clipId, enabled) {
      return applyEdit('setClipEnabled', { clipId, enabled });
    },

    /**
     * Relink источника (п. 4.4, 26.4): поиск нового файла для ассета.
     * Проверки перед заменой:
     *  - тип нового файла допустим и совпадает с видом ассета (RELINK_KIND);
     *  - несовпадающий fingerprint требует явного подтверждения
     *    (options.confirm: true; иначе RELINK_FINGERPRINT с requiresConfirm);
     *  - недостаточная длительность нового источника не заменяет молча
     *    (RELINK_TOO_SHORT — клипы сохраняют прежние sourceOut).
     * Клипы не изменяются (relinkAsset ядра не меняет ссылок); для offline-клипов
     * ассет восстанавливается под прежним ID со прежними streamId (п. 10.2).
     * File/blob-URL старого файла освобождаются; кадры и волны инвалидируются.
     * options.probe — подменяемая проба (детерминизм тестов).
     */
    async relinkAsset(assetId, file, options = {}) {
      const project = state.project;
      const asset = (project.assets || []).find((a) => a.id === assetId);
      const kind = detectKind(file);
      // Проба нового файла: неизвестные поля остаются неизвестными (п. 6.4).
      const probe = typeof options.probe === 'function' ? options.probe : probeFile;
      let facts = { file, kind };
      try {
        const probed = await probe(file);
        if (probed && probed.ok && probed.facts) facts = { ...probed.facts, file, kind };
      } catch { /* проба не обязательна для relink */ }

      // Проверки допустимости замены (п. 4.4, 26.4) — чистая функция checkRelink.
      const maxOut = (project.tracks || [])
        .flatMap((t) => t.clips || [])
        .filter((c) => c.assetId === assetId)
        .reduce((m, c) => Math.max(m, c.sourceOut || 0), 0);
      const knownFp = asset ? asset.fingerprint : (removedDescs.get(assetId) || {}).fingerprint;
      const checked = checkRelink({
        file,
        kind,
        assetKind: asset ? asset.kind : (removedDescs.get(assetId) || {}).kind,
        knownFingerprint: knownFp,
        duration: facts.duration,
        maxOut,
        confirm: !!options.confirm,
      });
      if (!checked.ok) {
        if (checked.error.code === 'RELINK_FINGERPRINT') {
          bus.emit('status', 'Fingerprint нового файла не совпадает — требуется подтверждение');
        } else {
          bus.emit('status', `Relink отклонён: ${checked.error.message}`);
        }
        return { ok: false, error: checked.error };
      }
      const fp = checked.fingerprint;

      // Описание для ядра: существующий ассет — частичное уточнение (streams не
      // трогаем: ссылки клипов обязаны сохраниться); offline-клипы — восстановление
      // под прежним ID со прежними streamId.
      const args = {
        assetId,
        kind,
        name: (file && file.name) || facts.file.name,
        source: { type: 'browser', path: null, ext: {} },
        fingerprint: fp && fp.size != null && fp.mtime != null ? fp : undefined,
      };
      if (typeof facts.duration === 'number' && facts.duration > 0) args.duration = facts.duration;
      if (!asset) {
        const desc = removedDescs.get(assetId);
        if (desc && Array.isArray(desc.streams) && desc.streams.length) {
          args.streams = desc.streams; // прежние streamId — ссылки клипов валидны
        } else {
          // Описания нет (иной сеанс или внешний проект): streamId клипов
          // восстановить неоткуда — вымышлять их нельзя (п. 6.4). Отказ честный.
          return {
            ok: false,
            error: {
              code: 'RELINK_INSUFFICIENT',
              message: 'описание источника утрачено: восстановление offline-клипов возможно с прежним описанием (в этом сеансе ассет должен был быть удалён через removeAsset)',
            },
          };
        }
      }
      const res = applyEdit('relinkAsset', args);
      if (!res.ok) return res;
      mediaStore.put(assetId, file); // старый File/blob-URL освобождаются
      removedDescs.delete(assetId);
      frames.invalidateAsset(assetId); // кэши старого файла устарели
      waveProvider.invalidateAsset(assetId);
      state.selectedAssetId = assetId;
      // Повторная отрисовка после регистрации файла (см. importSources).
      bus.emit('project', state.project);
      bus.emit('status', `Источник перепривязан: ${args.name}`);
      return { ok: true, assetId, warnings: res.warnings || [] };
    },

    /**
     * Проверка наличия файлов источников (п. 4.4 «Работа с отсутствующими
     * файлами»): ассеты без зарегистрированного File и клипы, чьи ассеты
     * удалены (offline), — с понятным перечнем.
     */
    checkAssets() {
      const missing = (state.project.assets || [])
        .filter((a) => !mediaStore.has(a.id))
        .map((a) => ({ assetId: a.id, name: a.name, kind: a.kind }));
      const knownIds = new Set((state.project.assets || []).map((a) => a.id));
      const offlineClips = (state.project.tracks || [])
        .flatMap((t) => t.clips || [])
        .filter((c) => !knownIds.has(c.assetId))
        .map((c) => ({ clipId: c.id, assetId: c.assetId }));
      return { ok: true, missing, offlineClips };
    },

    /**
     * Добавление клипов источника в таймлайн (п. 4.1 «Добавление связанных
     * клипов»). Видео создаёт связанную пару «видео + звук» (п. 9.1);
     * изображение и аудио — одиночный клип. Одна операция — один Undo.
     * options.trackId — целевая дорожка (свободная; для видео — основная,
     * звуковая половина идёт на свободную аудиодорожку); options.at — позиция
     * вставки (по умолчанию — конец проекта). Без опций — прежнее поведение.
     */
    addAssetToTimeline(assetId, options = {}) {
      const asset = (state.project.assets || []).find((a) => a.id === assetId);
      if (!asset) {
        bus.emit('status', `Источник «${assetId}» не найден`);
        return { ok: false, errors: [{ code: 'ASSET_NOT_FOUND', message: `ассет «${assetId}» не найден` }] };
      }
      const isImage = asset.kind === 'image';
      const duration = isImage ? IMAGE_DEFAULT_DURATION : asset.duration;
      if (!(duration > 0)) {
        bus.emit('status', 'Длительность источника неизвестна — добавление недоступно');
        return { ok: false, errors: [{ code: 'ASSET_NO_DURATION', message: 'длительность источника неизвестна' }] };
      }
      const tracks = state.project.tracks || [];
      // Целевая дорожка (drop на дорожку): тип обязан быть совместим с источником.
      let wantTrack = null;
      if (options.trackId) {
        wantTrack = tracks.find((t) => t.id === options.trackId) || null;
        const wantType = asset.kind === 'audio' ? 'audio' : 'video';
        if (!wantTrack || wantTrack.type !== wantType) {
          bus.emit('status', 'Дорожка несовместима с источником');
          return {
            ok: false,
            errors: [{ code: 'TRACK_TYPE', message: `дорожка «${options.trackId}» несовместима с источником вида ${asset.kind}` }],
          };
        }
      }
      const vTrack = asset.kind === 'audio'
        ? null
        : (wantTrack || tracks.find((t) => t.type === 'video' && !t.locked));
      // Аудиодорожка: для целевой видеодорожки — парная по порядку следования
      // (V2 → A2, п. 8.1), иначе первая свободная.
      let aTrack;
      if (asset.kind === 'audio') {
        aTrack = wantTrack || tracks.find((t) => t.type === 'audio' && !t.locked);
      } else if (wantTrack) {
        const videoTracks = tracks.filter((t) => t.type === 'video');
        const pairIndex = videoTracks.findIndex((t) => t.id === wantTrack.id);
        const paired = tracks.filter((t) => t.type === 'audio')[pairIndex];
        aTrack = (paired && !paired.locked) ? paired : tracks.find((t) => t.type === 'audio' && !t.locked);
      } else {
        aTrack = tracks.find((t) => t.type === 'audio' && !t.locked);
      }
      const at = Number.isFinite(options.at) && options.at >= 0 ? options.at : projectDuration(state.project);
      if (asset.kind === 'audio') {
        if (!aTrack) {
          bus.emit('status', 'Нет свободной аудиодорожки');
          return { ok: false, errors: [{ code: 'TRACK_NOT_FOUND', message: 'нет доступной аудиодорожки' }] };
        }
        const s = (asset.streams || []).find((st) => st.type === 'audio');
        return applyEdit('insertClip', {
          trackId: aTrack.id,
          at,
          clip: { kind: 'audio', assetId, streamId: s ? s.id : null, sourceIn: 0, sourceOut: duration, speed: 1 },
        });
      }
      if (!vTrack) {
        bus.emit('status', 'Нет свободной видеодорожки');
        return { ok: false, errors: [{ code: 'TRACK_NOT_FOUND', message: 'нет доступной видеодорожки' }] };
      }
      if (isImage) {
        return applyEdit('insertClip', {
          trackId: vTrack.id,
          at,
          clip: { kind: 'image', assetId, sourceOut: duration },
        });
      }
      const vStream = (asset.streams || []).find((st) => st.type === 'video');
      const aStream = (asset.streams || []).find((st) => st.type === 'audio');
      if (!vStream) {
        bus.emit('status', 'Основной видеопоток не определён — добавление недоступно');
        return { ok: false, errors: [{ code: 'ASSET_NO_STREAM', message: 'видеопоток источника не определён' }] };
      }
      const link = aStream && aTrack
        ? {
          trackId: aTrack.id,
          clip: { kind: 'audio', assetId, streamId: aStream.id, sourceIn: 0, sourceOut: duration, speed: 1 },
        }
        : undefined;
      const res = applyEdit('insertClip', {
        trackId: vTrack.id,
        at,
        clip: { kind: 'video', assetId, streamId: vStream.id, sourceIn: 0, sourceOut: duration, speed: 1 },
        link,
      });
      return res;
    },

    async saveProject(options = {}) {
      const snapshot = serializeProject(cloneProject(state.project));
      const result = await projectFiles.save(snapshot, suggestedProjectFilename(), {
        saveAs: options.saveAs === true,
      });
      if (!result.ok) {
        if (result.canceled) return { ok: false, canceled: true };
        const message = result.error?.message || 'не удалось сохранить проект';
        bus.emit('status', `Ошибка сохранения .vproj: ${message}`);
        emitHost('error', { message });
        return { ok: false, error: { code: 'PROJECT_SAVE', message } };
      }

      // Не теряем dirty, если проект изменился пока шла асинхронная запись.
      if (serializeProject(state.project) === snapshot) state.dirty = false;
      bus.emit('status', result.method === 'download'
        ? `Скачан файл проекта: ${result.fileName} (браузерное сохранение)`
        : `Проект сохранён: ${result.fileName}`);
      emitHost('project:saved', { fileName: result.fileName, method: result.method });
      return { ok: true, fileName: result.fileName, method: result.method };
    },

    async saveProjectAs() {
      return api.saveProject({ saveAs: true });
    },

    setTheme(nextTheme) {
      state.theme = nextTheme === 'light' ? 'light' : 'dark';
      root.dataset.vfTheme = state.theme;
      bus.emit('theme', state.theme);
    },

    getTheme() {
      return state.theme;
    },

    setLocale(nextLocale) {
      state.locale = normalizeLocale(nextLocale);
      setDomLocale(state.locale, root);
      try { localeAdapter?.setLocale?.(state.locale); } catch { /* persistence is optional */ }
      bus.emit('locale', state.locale);
      return state.locale;
    },

    getLocale() {
      return state.locale;
    },

    setActive(active) {
      state.active = !!active;
    },

    pause() {
      transport.pause();
    },

    isDirty() {
      return state.dirty;
    },

    setTool(tool) {
      if (tool === 'knife') {
        state.tool = tool;
        bus.emit('tool', tool);
        bus.emit('status', 'Инструмент «Нож»: клик по клипу разрезает его в точке клика');
        return;
      }
      state.tool = tool;
      bus.emit('tool', tool);
    },

    /* ─── Монтажные команды (TL-02) ─── */

    /** Разрезать все клипы под плейхедом (S) — составной жест, один Undo. */
    splitAtPlayhead() {
      const t = state.playhead;
      const steps = [];
      const claimed = new Set();
      for (const link of state.project.links || []) {
        for (const id of link.clipIds || []) claimed.add(id);
      }
      // Из связанной пары разрезаем один клип: операция делит пару атомарно (п. 9.1).
      const masterOfPair = new Set();
      for (const link of state.project.links || []) {
        const ids = (link.clipIds || []).filter(Boolean);
        if (ids.length) masterOfPair.add(ids[0]);
      }
      for (const track of state.project.tracks || []) {
        for (const clip of track.clips || []) {
          if (claimed.has(clip.id) && !masterOfPair.has(clip.id)) continue;
          if (clip.timelineStart < t - 1e-9 && clipTimelineEnd(clip) > t + 1e-9) {
            steps.push({ op: 'splitClip', args: { clipId: clip.id, time: t } });
          }
        }
      }
      if (!steps.length) {
        bus.emit('status', 'Разрезать нечего: под плейхедом нет клипа');
        return { ok: false, errors: [{ code: 'NOTHING_TO_SPLIT', message: 'под плейхедом нет клипа' }] };
      }
      return applyEdit('runComposite', { steps });
    },

    /** Удалить выделение: ripple 'target'/'all' — со сдвигом, 'none' — с разрывом.
     *  Без аргумента используется текущий режим Ripple (state.rippleMode, TL-03b).
     *  Приоритет: клипы → регион → временной диапазон (TL-04). */
    deleteSelection(ripple) {
      const ids = [...state.selection.clipIds];
      if (ids.length) {
        return applyEdit('deleteClips', { clipIds: ids, ripple: ripple != null ? ripple : state.rippleMode });
      }
      const regionId = state.selection.regionIds[0];
      if (regionId) {
        return api.removeRegion(regionId);
      }
      if (state.selection.range && state.selection.range.end > state.selection.range.start) {
        return api.deleteRange(ripple);
      }
      bus.emit('status', 'Выделите клип, регион или временной диапазон');
      return { ok: false, errors: [{ code: 'NO_SELECTION', message: 'выделение пусто' }] };
    },

    undo() {
      const res = history.undo();
      if (!res.ok) {
        bus.emit('status', 'Нечего отменять');
        return res;
      }
      state.project = res.project;
      state.dirty = true;
      bus.emit('project', state.project);
      bus.emit('status', 'Шаг отменён (Undo)');
      return res;
    },

    redo() {
      const res = history.redo();
      if (!res.ok) {
        bus.emit('status', 'Нечего повторять');
        return res;
      }
      state.project = res.project;
      state.dirty = true;
      bus.emit('project', state.project);
      bus.emit('status', 'Шаг повторён (Redo)');
      return res;
    },

    canUndo() {
      return history.canUndo;
    },

    canRedo() {
      return history.canRedo;
    },

    /* ─── Буфер монтажа (TL-02b, п. 10.8) ─── */

    /** Копировать выделение в буфер (Ctrl+C). Проект не меняется. */
    copySelection() {
      const ids = [...state.selection.clipIds];
      if (!ids.length) {
        bus.emit('status', 'Выделите клип для копирования');
        return { ok: false, errors: [{ code: 'NO_SELECTION', message: 'выделение пусто' }] };
      }
      const res = applyEdit('copyClips', { clipIds: ids });
      if (res.ok) {
        state.clipboard = res.payload;
        bus.emit('status', `Скопировано в буфер клипов: ${res.payload.clips.length}`);
      }
      return res;
    },

    /** Вырезать (Ctrl+X): копия в буфер + удаление одним шагом Undo. */
    cutSelection(ripple = 'target') {
      const copy = api.copySelection();
      if (!copy.ok) return copy;
      return api.deleteSelection(ripple);
    },

    /** Вставить из буфера в позицию (по умолчанию — плейхед). Новые ID (п. 10.8). */
    pasteClipboard(at) {
      if (!state.clipboard) {
        bus.emit('status', 'Буфер монтажа пуст');
        return { ok: false, errors: [{ code: 'CLIPBOARD_EMPTY', message: 'буфер пуст' }] };
      }
      const t = at != null ? at : state.playhead;
      const res = applyEdit('pasteClips', { payload: state.clipboard, at: t });
      if (res.ok && Array.isArray(res.pastedClipIds) && res.pastedClipIds.length) {
        state.selection = { clipIds: [...res.pastedClipIds], regionIds: [], transitionIds: [], range: null };
        bus.emit('selection', state.selection);
      }
      return res;
    },

    /** Дублировать выделение (Ctrl+D): копии сразу после блока или в позицию at. */
    duplicateSelection(at) {
      const ids = [...state.selection.clipIds];
      if (!ids.length) {
        bus.emit('status', 'Выделите клип для дублирования');
        return { ok: false, errors: [{ code: 'NO_SELECTION', message: 'выделение пусто' }] };
      }
      const res = applyEdit('duplicateClips', at != null ? { clipIds: ids, at } : { clipIds: ids });
      if (res.ok && Array.isArray(res.pastedClipIds) && res.pastedClipIds.length) {
        state.selection = { clipIds: [...res.pastedClipIds], regionIds: [], transitionIds: [], range: null };
        bus.emit('selection', state.selection);
      }
      return res;
    },

    /** Склеить выделенные соседние клипы одной дорожки. */
    mergeSelection() {
      const ids = [...state.selection.clipIds];
      if (ids.length < 2) {
        bus.emit('status', 'Выделите соседние клипы для склейки');
        return { ok: false, errors: [{ code: 'NO_SELECTION', message: 'нужно минимум два клипа' }] };
      }
      return applyEdit('mergeClips', { clipIds: ids });
    },

    /* ── Дорожки (TL-03, п. 8.1, 8.4, 10.2) ── */

    /** Добавить дорожку заданного типа. Возвращает результат операции (trackId). */
    addTrack(type = 'video', name) {
      return applyEdit('addTrack', name != null ? { type, name } : { type });
    },

    /** Удалить дорожку с клипами; связи и переходы снимаются атомарно. */
    removeTrack(trackId) {
      return applyEdit('removeTrack', { trackId });
    },

    /** Патч свойств дорожки: name / enabled / locked / muted / gain (п. 10.2). */
    setTrack(trackId, patch) {
      return applyEdit('updateTrack', { trackId, patch });
    },

    /* ── Ripple и разрывы (TL-03b) ── */

    /** Режим Ripple для удаления со сдвигом: 'target' | 'all' (видовое состояние). */
    setRippleMode(mode) {
      if (mode !== 'target' && mode !== 'all') return { ok: false, errors: [{ code: 'ARG_RIPPLE', message: "режим — 'target' или 'all'" }] };
      state.rippleMode = mode;
      bus.emit('rippleMode', state.rippleMode);
      return { ok: true, mode: state.rippleMode };
    },

    toggleRippleMode() {
      return api.setRippleMode(state.rippleMode === 'target' ? 'all' : 'target');
    },

    getRippleMode() {
      return state.rippleMode;
    },

    /** Закрыть промежуток на дорожке в позиции at (п. 10.2) — один Undo. */
    closeGapAt(trackId, at) {
      return applyEdit('closeGap', { trackId, at });
    },

    /**
     * Закрытие разрыва под плейхедом (п. 10.5): ищет на дорожках разрыв,
     * содержащий текущую позицию, и стягивает его.
     */
    closeGapAtPlayhead() {
      const t = state.playhead;
      for (const track of state.project.tracks || []) {
        const clips = [...(track.clips || [])].sort((a, b) => a.timelineStart - b.timelineStart);
        let end = 0;
        for (const c of clips) {
          if (t > end + 1e-9 && t < c.timelineStart - 1e-9) {
            return applyEdit('closeGap', { trackId: track.id, at: t });
          }
          end = Math.max(end, clipTimelineEnd(c));
        }
      }
      bus.emit('status', 'Под плейхедом нет разрыва');
      return { ok: false, errors: [{ code: 'GAP_NOT_FOUND', message: 'под плейхедом нет разрыва' }] };
    },

    /* ── Монтаж временного диапазона (TL-04, п. 10.5) ── */

    /** Вырезать временной диапазон. ripple: 'target'/'all' — со сдвигом,
     *  'none' — с разрывом; без аргумента — текущий режим Ripple. Один Undo. */
    deleteRange(ripple) {
      const range = state.selection.range;
      if (!range || !(range.end > range.start)) {
        bus.emit('status', 'Выделите временной диапазон (I/O или инструмент G)');
        return { ok: false, errors: [{ code: 'NO_RANGE', message: 'нет временного выделения' }] };
      }
      const res = applyEdit('deleteRange', {
        start: range.start,
        end: range.end,
        ripple: ripple != null ? ripple : state.rippleMode,
      });
      if (res.ok) {
        state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
        bus.emit('selection', state.selection);
      }
      return res;
    },

    /** Оставить только временной диапазон (п. 10.2) — один Undo. */
    keepRange() {
      const range = state.selection.range;
      if (!range || !(range.end > range.start)) {
        bus.emit('status', 'Выделите временной диапазон (I/O или инструмент G)');
        return { ok: false, errors: [{ code: 'NO_RANGE', message: 'нет временного выделения' }] };
      }
      const res = applyEdit('keepRange', { start: range.start, end: range.end });
      if (res.ok) {
        state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: null };
        bus.emit('selection', state.selection);
      }
      return res;
    },

    /** Вставка из буфера с предварительной визуализацией: ghost следует за
     *  курсором, клик фиксирует, Escape отменяет (TL-03). */
    pasteWithPreview() {
      if (!state.clipboard) {
        bus.emit('status', 'Буфер монтажа пуст — скопируйте клипы (Ctrl+C)');
        return { ok: false, errors: [{ code: 'NO_CLIPBOARD', message: 'буфер пуст' }] };
      }
      bus.emit('pastePreview', { payload: state.clipboard });
      return { ok: true };
    },

    /* ── Регионы (TL-04, п. 11) ── */

    /** Создать регион из временного выделения (R, п. 22). Один Undo. */
    createRegion(name, color) {
      const range = state.selection.range;
      if (!range || !(range.end > range.start)) {
        bus.emit('status', 'Выделите временной диапазон (I/O или инструмент G), затем R');
        return { ok: false, errors: [{ code: 'NO_RANGE', message: 'нет временного выделения' }] };
      }
      const args = { start: range.start, end: range.end };
      if (name != null) args.name = name;
      if (color != null) args.color = color;
      const res = applyEdit('addRegion', args);
      if (res.ok && res.regionId) {
        state.selection = { clipIds: [], regionIds: [res.regionId], transitionIds: [], range: state.selection.range };
        bus.emit('selection', state.selection);
        bus.emit('status', 'Регион создан из выделения');
      }
      return res;
    },

    /** Патч региона: name / color / start / end (п. 10.2) — один Undo. */
    updateRegion(regionId, patch) {
      return applyEdit('updateRegion', { regionId, patch });
    },

    /** Удалить регион; материал не удаляется (п. 11.2) — один Undo. */
    removeRegion(regionId) {
      const res = applyEdit('removeRegion', { regionId });
      if (res.ok) {
        state.selection = { clipIds: [], regionIds: [], transitionIds: [], range: state.selection.range };
        bus.emit('selection', state.selection);
        bus.emit('status', 'Регион удалён (материал сохранён)');
      }
      return res;
    },

    /** Переименовать регион через диалог (TL-04). */
    renameRegion(regionId) {
      const rg = (state.project.regions || []).find((r) => r.id === regionId);
      if (!rg) return { ok: false, errors: [{ code: 'REGION_NOT_FOUND', message: 'регион не найден' }] };
      showTextInputDialog(root, {
        title: 'Переименовать регион',
        label: 'Имя',
        value: rg.name,
        onOk: (name) => {
          if (name) api.updateRegion(regionId, { name });
        },
      });
      return { ok: true };
    },

    /** Сменить цвет региона через палитру (TL-04, п. 11.1). */
    recolorRegion(regionId) {
      const rg = (state.project.regions || []).find((r) => r.id === regionId);
      if (!rg) return { ok: false, errors: [{ code: 'REGION_NOT_FOUND', message: 'регион не найден' }] };
      showColorDialog(root, {
        title: 'Цвет региона',
        value: rg.color,
        onPick: (color) => api.updateRegion(regionId, { color }),
      });
      return { ok: true };
    },

    toggleSnap() {
      state.snap = !state.snap;
      bus.emit('snap', state.snap);
    },

    setPlayhead(t) {
      // Плейхед может находиться за концом проекта (скраб), но не в минусе.
      state.playhead = Math.max(0, Number.isFinite(t) ? t : 0);
      bus.emit('playhead', state.playhead);
      // Плеер: единые часы + кадр превью на паузе (п. 24.4, критерий «плейхед обновляет превью»).
      player.seek(state.playhead);
    },

    getPlayhead() {
      return state.playhead;
    },

    /* ─── Громкость (STAGE 05, PLAY-03; операции setClipAudio/updateTrack) ─── */
    /** Громкость аудиоклипа (п. 12.2/12.3). Изменения слышны без перезапуска. */
    setClipGain(clipId, gain) {
      const res = applyEdit('setClipAudio', { clipId, patch: { gain } });
      player.setClipGainPreview(clipId, null); // предпросмотр → зафиксированное значение
      return res;
    },

    /** Mute аудиоклипа (п. 9.1, 12.3). */
    setClipMuted(clipId, muted) {
      const res = applyEdit('setClipAudio', { clipId, patch: { muted: !!muted } });
      player.setClipGainPreview(clipId, null);
      return res;
    },

    /** Громкость дорожки (п. 12.3). */
    setTrackGain(trackId, gain) {
      const res = applyEdit('updateTrack', { trackId, patch: { gain } });
      player.setTrackGainPreview(trackId, null);
      return res;
    },

    /** Mute дорожки (п. 12.3: при mute итоговая громкость равна нулю). */
    setTrackMuted(trackId, muted) {
      const res = applyEdit('updateTrack', { trackId, patch: { muted } });
      player.setTrackGainPreview(trackId, null);
      return res;
    },

    /** Предпросмотр громкости клипа движком (без операций и истории). */
    previewClipGain(clipId, gain) {
      player.setClipGainPreview(clipId, gain);
    },

    /** Предпросмотр громкости дорожки движком (без операций и истории). */
    previewTrackGain(trackId, gain) {
      player.setTrackGainPreview(trackId, gain);
    },

    /** Перерисовать монитор (например, при выборе файла в медиатеке). */
    refreshMonitor() {
      player.refresh();
    },

    /* ─── Огибающая и Fade (STAGE 06, FX-01; п. 12.2/12.4) ─── */
    /** Огибающая клипа целиком (п. 12.2): одна операция — один Undo. */
    setClipEnvelope(clipId, envelope) {
      const res = applyEdit('setEnvelope', { clipId, envelope });
      player.setClipEnvelopePreview(clipId, null);
      return res;
    },

    /** Fade In/Out аудиоклипа в секундах (п. 12.2). */
    setClipFades(clipId, fades) {
      const patch = {};
      if (fades && fades.fadeIn != null) patch.fadeIn = Math.max(0, Number(fades.fadeIn) || 0);
      if (fades && fades.fadeOut != null) patch.fadeOut = Math.max(0, Number(fades.fadeOut) || 0);
      const res = applyEdit('setClipAudio', { clipId, patch });
      player.setClipFadesPreview(clipId, null);
      return res;
    },

    /** Предпросмотр огибающей жестом (без операции и истории). */
    previewClipEnvelope(clipId, envelope) {
      player.setClipEnvelopePreview(clipId, envelope);
    },

    /** Предпросмотр фейдов жестом (без операции и истории). */
    previewClipFades(clipId, fades) {
      player.setClipFadesPreview(clipId, fades);
    },

    /** Точки огибающей клипа (копия). */
    getClipEnvelope(clipId) {
      const clip = findProjectClip(clipId);
      return ((clip && clip.audio && clip.audio.envelope) || []).map((p) => ({ ...p }));
    },

    /** Добавить точку огибающей (п. 12.4: двойной клик по клипу). */
    addEnvelopePoint(clipId, time, value) {
      const clip = findProjectClip(clipId);
      if (!clip) return { ok: false, errors: [{ code: 'CLIP_NOT_FOUND', message: 'клип не найден' }] };
      const dur = clipTimelineDuration(clip);
      const t = Math.min(Math.max(0, Number(time) || 0), dur);
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0 || v > 2) {
        return { ok: false, errors: [{ code: 'ARG_VALUE', message: 'значение вне 0..2' }] };
      }
      const pts = api.getClipEnvelope(clipId).filter((p) => Math.abs(p.time - t) > 1e-9);
      pts.push({ time: t, value: v });
      pts.sort((a, b) => a.time - b.time);
      return api.setClipEnvelope(clipId, pts);
    },

    /** Удалить точку по времени (п. 12.4: контекстное меню точки). */
    removeEnvelopePoint(clipId, time) {
      const pts = api.getClipEnvelope(clipId).filter((p) => Math.abs(p.time - time) > 1e-9);
      return api.setClipEnvelope(clipId, pts);
    },

    /** Изменить значение точки (диалог, п. 12.4). */
    editEnvelopePointValue(clipId, time) {
      const pts = api.getClipEnvelope(clipId);
      const pt = pts.find((p) => Math.abs(p.time - time) <= 1e-9);
      if (!pt) return { ok: false, errors: [{ code: 'POINT_NOT_FOUND', message: 'точка не найдена' }] };
      showTextInputDialog(root, {
        title: 'Значение огибающей',
        label: 'Значение (0..2):',
        value: String(pt.value),
        onOk: (raw) => {
          const v = Number(raw);
          if (!Number.isFinite(v) || v < 0 || v > 2) {
            bus.emit('status', 'Значение вне 0..2');
            return;
          }
          api.setClipEnvelope(clipId, pts.map((p) => (Math.abs(p.time - time) <= 1e-9 ? { time: p.time, value: v } : p)));
        },
      });
      return { ok: true };
    },

    /**
     * Построить огибающую для громкости выделенного участка (п. 12.4):
     * сегмент внутри диапазона равен value, по краям автоматически создаются
     * граничные точки; вне диапазона огибающая не меняется. Без операции —
     * результат используется для предпросмотра и фиксации.
     */
    buildRangeEnvelope(clipId, range, value) {
      const clip = findProjectClip(clipId);
      if (!clip || !range) {
        return { ok: false, errors: [{ code: 'CLIP_NOT_FOUND', message: 'клип или диапазон не найдены' }] };
      }
      const dur = clipTimelineDuration(clip);
      const v = Number(value);
      if (!Number.isFinite(v) || v < 0 || v > 2) {
        return { ok: false, errors: [{ code: 'ARG_VALUE', message: 'значение вне 0..2' }] };
      }
      const rs = Math.max(0, Math.min(range.start, range.end));
      const re = Math.min(dur, Math.max(range.start, range.end));
      if (!(re > rs + 1e-9)) {
        return { ok: false, errors: [{ code: 'RANGE_EMPTY', message: 'диапазон не пересекает клип' }] };
      }
      const next = api.getClipEnvelope(clipId).filter((p) => p.time < rs - 1e-9 || p.time > re + 1e-9);
      next.push({ time: rs, value: v }, { time: re, value: v });
      next.sort((a, b) => a.time - b.time);
      return { ok: true, points: next };
    },

    /** Зафиксировать громкость выделенного участка одной операцией (один Undo). */
    setRangeEnvelopeGain(clipId, range, value) {
      const built = api.buildRangeEnvelope(clipId, range, value);
      if (!built.ok) return built;
      return api.setClipEnvelope(clipId, built.points);
    },

    /* ─── Воспроизведение (STAGE 05): плеер — источник истины ─── */
    play() {
      return player.play();
    },

    pause() {
      player.pause();
    },

    togglePlayback() {
      return player.toggle();
    },

    isPlaying() {
      return player.isPlaying();
    },

    /** Переключение «Программа / Источник» (п. 24.1; просмотр источника не меняет проект). */
    setMonitorMode(mode) {
      state.monitorMode = player.setMode(mode);
      bus.emit('monitorMode', state.monitorMode);
    },

    getMonitorMode() {
      return state.monitorMode;
    },

    /* ─── Зацикливание (STAGE 05, PLAY-04): диапазон и регион ─── */
    /** Переключение цикла: диапазон I/O (selection.range), иначе весь проект. */
    toggleLoop() {
      if (player.getLoopRange()) {
        player.setLoopRange(null);
        bus.emit('loop', null);
        bus.emit('status', 'Зацикливание выключено');
        return null;
      }
      const range = state.selection.range;
      const duration = projectDuration(state.project);
      const bounds = range && range.end > range.start
        ? { start: range.start, end: range.end }
        : { start: 0, end: duration };
      if (!(bounds.end > bounds.start)) {
        bus.emit('status', 'Проект пуст — зацикливание недоступно');
        return null;
      }
      const loop = player.setLoopRange(bounds.start, bounds.end);
      bus.emit('loop', loop);
      bus.emit('status', range
        ? `Зацикливание диапазона ${formatTimecode(bounds.start)}–${formatTimecode(bounds.end)}`
        : 'Зацикливание проекта');
      return loop;
    },

    /** Воспроизведение региона по кругу (п. 1480; кнопка в инспекторе). */
    playRegion(regionId) {
      const region = (state.project.regions || []).find((r) => r.id === regionId);
      if (!region) {
        bus.emit('status', 'Регион не найден');
        return { ok: false };
      }
      if (!(region.end > region.start)) {
        bus.emit('status', 'Регион пуст — воспроизведение недоступно');
        return { ok: false };
      }
      player.setLoopRange(region.start, region.end);
      bus.emit('loop', player.getLoopRange());
      api.setPlayhead(region.start);
      player.play();
      bus.emit('status', `Воспроизведение региона «${region.name || 'Регион'}» (по кругу)`);
      return { ok: true };
    },

    getLoop() {
      return player.getLoopRange();
    },

    /** Копия текущего выделения (п. 28.1). */
    getSelection() {
      return cloneSelection(state.selection);
    },

    /** Текущий масштаб таймлайна, px/с (п. 28.1). */
    getZoom() {
      return timeline.geo.pxPerSec;
    },

    setLeftCollapsed(collapsed) {
      layout.setLeftCollapsed(collapsed);
    },

    setRightCollapsed(collapsed) {
      layout.setRightCollapsed(collapsed);
    },

    destroy() {
      if (state.destroyed) return;
      state.destroyed = true;
      transport.destroy();
      shortcuts.destroy();
      player.destroy(); // медиаэлементы плеера (п. 24.2, 28.4)
      monitor.destroy();
      timeline.destroy();
      layout.destroy();
      closeContextMenu();
      closeDialog();
      frames.destroy(); // очередь, кэш, декодеры кадров (п. 25.1, 28.4)
      waveProvider.destroy(); // очередь, кэш, AudioContext волн (п. 25.1, 28.4)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      mediaStore.revokeAll(); // blob-URL экземпляра (п. 28.4)
      bus.clear();
      root.remove();
    },
  };
  ctx.api = api;

  /* ─── Сборка компонентов ─── */
  const layout = createLayout(ctx);
  const toolbar = createToolbar(ctx);
  layout.toolbarSlot.appendChild(toolbar.element);

  const mediaBin = createMediaBin(ctx);
  layout.leftSlot.appendChild(mediaBin.element);

  const inspector = createInspector(ctx);
  layout.rightSlot.appendChild(inspector.element);

  const monitor = createMonitor(ctx);
  layout.monitorSlot.appendChild(monitor.element);

  /* ─── Плеер проекта (STAGE 05, PLAY-01): общие часы, композиция в монитор ─── */
  const player = createPlayer({
    getState: () => state,
    mediaStore,
    getMonitorCanvas: () => monitor.getCanvas(),
    mediaFactory, // тестовый/адаптерный шов создания медиаэлементов (п. 20)
    imageFactory,
    audioContextFactory, // шов AudioContext (тесты jsdom)
    onLevel: (v) => bus.emit('level', v),
    onTime: (t) => {
      // Часы плеера — источник истины при воспроизведении; пишем в state
      // напрямую, чтобы не зациклить setPlayhead → player.seek.
      state.playhead = t;
      bus.emit('playhead', t);
    },
    onPlayback: (data) => bus.emit('playback', data),
    onStatus: (msg) => bus.emit('status', msg),
  });
  bus.on('monitorVolume', ({ volume, muted }) => player.setMonitorVolume(volume, muted));
  mediaStore.setRemoteRefreshHandler(() => player.preview(state.playhead));
  player.preview(state.playhead);

  const transport = createTransport(ctx);
  layout.transportSlot.appendChild(transport.element);

  const timeline = createTimeline(ctx);
  layout.timelineSlot.appendChild(timeline.element);

  const statusBar = createStatusBar(ctx);
  layout.statusSlot.appendChild(statusBar.element);

  /* ─── Контекстные меню (п. 21) ─── */
  bus.on('contextMenu', (e) => {
    let items;
    switch (e.kind) {
      case 'videoClip':
        items = videoClipMenu(ctx, e.clip);
        break;
      case 'audioClip':
        items = videoClipMenu(ctx, e.clip).map((it) =>
          it.label === 'Разъединить видео и звук' || it.label === 'Поворот и отражение' || it.label === 'Размытие'
            ? { ...it, enabled: false, reason: 'STAGE 06' }
            : it
        );
        break;
      case 'trackHeader':
        items = trackHeaderMenu(ctx, e.track);
        break;
      case 'gap':
        items = gapMenu(ctx, e);
        break;
      case 'region':
        items = regionMenu(ctx, e.region);
        break;
      case 'transition':
        items = transitionMenu(ctx, e.transition);
        break;
      case 'mediaBin':
        items = mediaBinMenu(ctx);
        break;
      case 'asset':
        items = assetMenu(ctx, e.asset);
        break;
      case 'envelope':
        items = envelopePointMenu(ctx, e.clip, e.point);
        break;
      default:
        items = gapMenu(ctx, e);
    }
    showContextMenu(e.x, e.y, items, root);
    statusBar.message('Недоступные команды отключены и снабжены пояснением');
  });

  /* ─── Образцы диалогов ─── */
  bus.on('showProjectSettings', () => showProjectSettingsDialog(root, ctx));
  bus.on('showExport', () => showExportDialog(root, ctx));
  bus.on('editSpeed', () => {
    // Скорость для первого выделенного клипа (меню Монтаж / ПКМ клипа).
    const clipId = state.selection.clipIds[0];
    if (clipId) api.showSpeedDialog(clipId);
    else bus.emit('status', 'Выделите клип для изменения скорости');
  });
  bus.on('findInMediaBin', (assetId) => {
    // «Найти в медиатеке» (п. 21): выделить источник в панели медиатеки.
    const id = assetId || (state.project.tracks || [])
      .flatMap((t) => t.clips || [])
      .find((c) => state.selection.clipIds.includes(c.id))?.assetId;
    if (id && (state.project.assets || []).some((a) => a.id === id)) {
      state.selectedAssetId = id;
      bus.emit('project', state.project);
      bus.emit('status', 'Источник выделен в медиатеке');
    } else {
      bus.emit('status', 'Источник не найден в медиатеке (offline?)');
    }
  });

  /* ─── Открытие .vproj (File System Access API с fallback на file input) ─── */
  bus.on('openProjectRequest', async () => {
    if (state.dirty && typeof window !== 'undefined'
      && !window.confirm('Проект содержит несохранённые изменения. Открыть другой проект?')) return;

    const openText = (text, filename, handle = null) => {
      try {
        const data = JSON.parse(String(text));
        const res = api.openProject(data);
        if (res.ok) {
          projectFiles.setFileHandle(handle, filename);
          bus.emit('status', `Проект открыт: ${filename || data.name || 'без имени'}`);
        }
      } catch (err) {
        bus.emit('status', `Ошибка чтения .vproj: ${err.message}`);
        emitHost('error', { message: err.message });
      }
    };

    const picked = await projectFiles.openFile();
    if (picked.ok) {
      openText(picked.text, picked.fileName, picked.handle);
      return;
    }
    if (picked.canceled) return;
    if (!picked.unsupported) {
      const message = picked.error?.message || 'не удалось открыть файл';
      bus.emit('status', `Ошибка открытия .vproj: ${message}`);
      emitHost('error', { message });
      return;
    }

    const input = el('input', { type: 'file', accept: '.vproj,application/json', style: { display: 'none' } });
    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.remove();
      if (!file) return;
      try {
        openText(await readProjectFile(file), file.name);
      } catch (err) {
        bus.emit('status', `Ошибка чтения .vproj: ${err.message}`);
        emitHost('error', { message: err.message });
      }
    }, { once: true });
    input.addEventListener('cancel', () => input.remove(), { once: true });
    root.appendChild(input);
    input.click();
  });

  /* ─── Горячие клавиши (п. 22) ─── */
  const shortcuts = createShortcuts(ctx, {
    togglePlay: () => transport.togglePlay(),
  });

  /* ─── Деактивация вкладки (PLAY-04): воспроизведение ставится на паузу,
        звук не продолжается в фоне (п. 24.4) ─── */
  const onVisibility = () => {
    const hidden = typeof document !== 'undefined'
      ? (document.hidden || document.visibilityState === 'hidden')
      : false;
    if (hidden && api.isPlaying()) {
      api.pause();
      bus.emit('status', 'Воспроизведение приостановлено: вкладка деактивирована');
    }
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  /* ─── Клик вне активного экземпляра: ничего не перехватываем (п. 22) ─── */
  root.addEventListener('pointerdown', () => {
    state.active = true;
  });

  bus.emit('project', state.project);
  bus.emit('status', 'Редактор готов. Монтажные операции появятся в STAGE 02–03.');

  return api;
}
