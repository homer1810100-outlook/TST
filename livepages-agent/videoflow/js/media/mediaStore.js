/**
 * VideoFlow — Runtime Media Store (п. 5 «Runtime», 25.1).
 *
 * Хранит File-объекты и blob-URL источников экземпляра редактора.
 * Runtime-категория: НЕ сериализуется в .vproj, НЕ участвует в Undo/Redo (п. 5.1).
 * Ресурсы освобождаются при удалении ассета и при destroy() экземпляра (п. 28.4).
 */

/**
 * Загрузка агент-источника в blob (DEC-114). Media-элементы в безопасном
 * контексте (iframe http://localhost внутри https-страницы, как и любая
 * https-страница) получают http://localhost медиа как «mixed content» —
 * Chrome 138+ не поднимает локальные запросы до HTTPS и блокирует их,
 * тогда как fetch() к тому же loopback origin разрешён (Local Network
 * Access). blob-URL не подчиняется mixed content — воспроизведение, проба
 * и миниатюры работают в любом режиме запуска. Chromium держит большие
 * blob'и на диске (spill), память вкладки не растёт от размера файла.
 * Контракт D7 не нарушается: байты идут с Range-HTTP эндпоинта агента,
 * не через JSON/WS и не через сервер LivePages.
 */
const REMOTE_BLOB_CAP = 16 * 1024 * 1024 * 1024; // 16 GiB — выше только прямые URL

export function createMediaStore() {
  /** @type {Map<string, { file: File, url: string, name: string }>} */
  const entries = new Map();
  let onRemoteUrlRefresh = () => {};

  async function prepareRemote(url, expectedSize = 0) {
    if (expectedSize > REMOTE_BLOB_CAP) return { url, blob: false };
    try {
      const response = await fetch(url);
      if (!response.ok) return { url, blob: false };
      const blob = await response.blob();
      if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return { url, blob: false };
      return { url: URL.createObjectURL(blob), blob: true };
    } catch {
      // Прямой URL: в окне Tauri/отдельной вкладке играет как есть.
      return { url, blob: false };
    }
  }

  function makeUrl(file) {
    if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        return URL.createObjectURL(file);
      } catch { /* объект не Blob-совместим (тестовые заглушки) */ }
    }
    return `blob:vf-stub/${entries.size + 1}`;
  }

  function destroyUrl(url) {
    if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function' && url && !url.startsWith('blob:vf-stub/')) {
      try {
        URL.revokeObjectURL(url);
      } catch { /* уже освобождён */ }
    }
  }

  return {
    /** Регистрация источника: создаёт blob-URL (п. 4.1). Повторная регистрация заменяет запись. */
    put(assetId, file) {
      if (!assetId) throw new Error('mediaStore.put: assetId обязателен');
      if (entries.has(assetId)) this.revoke(assetId);
      const url = makeUrl(file);
      entries.set(assetId, { file, url, name: (file && file.name) || '', remote: false });
      return url;
    },

    /** Register an agent-served URL; media bytes remain range-streamed by the browser.
     * prepared — результат prepareRemote(): blob-URL вместо прямого (DEC-114),
     * тогда обновление подписанного токена не требуется (blob самодостаточен). */
    putRemote(assetId, url, name = '', refresh = null, prepared = null) {
      if (!assetId || !url) throw new Error('mediaStore.putRemote: assetId и url обязательны');
      if (entries.has(assetId)) this.revoke(assetId);
      if (prepared && prepared.blob) {
        const blobEntry = { file: null, url: prepared.url, name, remote: true, blobUrl: true, refresh: null, timer: null };
        entries.set(assetId, blobEntry);
        return blobEntry.url;
      }
      const entry = { file: null, url, name, remote: true, refresh, timer: null };
      const schedule = (delayMs = 150000) => {
        if (typeof entry.refresh !== 'function') return;
        entry.timer = setTimeout(async () => {
          try {
            const renewed = await entry.refresh();
            if (entries.get(assetId) !== entry) return;
            entry.url = renewed.media_url;
            onRemoteUrlRefresh(assetId);
          } catch {
            // Retry locally and often while the current signed URL is still useful.
            if (entries.get(assetId) === entry) schedule(15000);
            return;
          }
          if (entries.get(assetId) === entry) schedule();
        }, delayMs);
      };
      entries.set(assetId, entry);
      schedule();
      return url;
    },

    prepareRemote,

    setRemoteRefreshHandler(handler) {
      onRemoteUrlRefresh = typeof handler === 'function' ? handler : () => {};
    },

    has(assetId) {
      return entries.has(assetId);
    },

    get(assetId) {
      return entries.get(assetId) || null;
    },

    /** File источника (или null). */
    file(assetId) {
      const e = entries.get(assetId);
      return e ? e.file : null;
    },

    /** Blob-URL источника (или null). */
    url(assetId) {
      const e = entries.get(assetId);
      return e ? e.url : null;
    },

    ids() {
      return [...entries.keys()];
    },

    size() {
      return entries.size;
    },

    /** Удаление и очистка: освобождает blob-URL (п. 4.1). */
    revoke(assetId) {
      const e = entries.get(assetId);
      if (!e) return false;
      if (e.timer) clearTimeout(e.timer);
      if (!e.remote || e.blobUrl) destroyUrl(e.url);
      entries.delete(assetId);
      return true;
    },

    /** Полное освобождение ресурсов экземпляра (п. 28.4). */
    revokeAll() {
      for (const id of [...entries.keys()]) this.revoke(id);
    },
  };
}
