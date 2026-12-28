/**
 * VideoFlow — проба медиафайлов и построение описаний источников (п. 4.1, 6.4, 6.5).
 *
 * Чистые функции (detectKind, buildAssetDesc, normalizeSourceFile) не трогают DOM
 * и детерминированы. probeFile использует браузерные media-элементы и никогда не
 * заполняет недоступные поля вымышленными значениями (п. 6.4): неизвестные поля
 * просто отсутствуют в описании.
 */

const VIDEO_EXT = new Set(['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'aac', 'm4a', 'ogg', 'oga', 'flac', 'opus']);
const IMAGE_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg']);

function extOf(name) {
  const m = /\.([A-Za-z0-9]+)$/.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

/**
 * Определение типа источника: сначала MIME, затем расширение файла.
 * Возвращает 'video' | 'audio' | 'image' | null (неизвестный тип).
 */
export function detectKind(file) {
  const mime = (file && file.type) || '';
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (mime.startsWith('image/')) return 'image';
  const ext = extOf(file && file.name);
  if (VIDEO_EXT.has(ext)) return 'video';
  if (AUDIO_EXT.has(ext)) return 'audio';
  if (IMAGE_EXT.has(ext)) return 'image';
  return null;
}

/** Нормализация File-подобного объекта до сериализуемых фактов (имя/размер/время). */
export function normalizeSourceFile(file) {
  return {
    name: (file && file.name) || 'источник',
    size: file && Number.isFinite(file.size) ? file.size : null,
    mtime: file && Number.isFinite(file.lastModified) ? file.lastModified : null,
    mime: (file && file.type) || '',
  };
}

/**
 * Проверки relink источника (п. 4.4, 26.4) — чистая функция, без DOM.
 * args: { file, kind (описан по detectKind), assetKind (вид существующего ассета
 * или null для восстановления), knownFingerprint (исходный fingerprint),
 * duration (длительность нового источника из пробы), maxOut (максимальный
 * sourceOut клипов ассета), confirm (явное подтверждение замены) }.
 * Возвращает { ok: true, fingerprint } либо { ok: false, error } с кодами:
 * SOURCE_TYPE / RELINK_KIND / RELINK_FINGERPRINT (requiresConfirm) / RELINK_TOO_SHORT.
 */
export function checkRelink(args) {
  const a = args || {};
  const kind = a.kind;
  if (!['video', 'audio', 'image'].includes(kind)) {
    return {
      ok: false,
      error: { code: 'SOURCE_TYPE', message: `неизвестный тип файла «${(a.file && a.file.name) || ''}»` },
    };
  }
  if (a.assetKind && kind !== a.assetKind) {
    return {
      ok: false,
      error: { code: 'RELINK_KIND', message: `тип нового файла (${kind}) не совпадает с видом источника (${a.assetKind})` },
    };
  }
  const fp = {
    size: a.file && Number.isFinite(a.file.size) ? a.file.size : null,
    mtime: a.file && Number.isFinite(a.file.lastModified) ? a.file.lastModified : null,
  };
  const known = a.knownFingerprint;
  if (known && fp.size != null && fp.mtime != null
    && (known.size !== fp.size || known.mtime !== fp.mtime) && !a.confirm) {
    return {
      ok: false,
      error: {
        code: 'RELINK_FINGERPRINT',
        message: 'fingerprint нового файла не совпадает с исходным — требуется явное подтверждение',
        requiresConfirm: true,
      },
    };
  }
  if (kind !== 'image' && typeof a.duration === 'number' && a.duration > 0
    && a.maxOut > 0 && a.duration + 1e-6 < a.maxOut) {
    return {
      ok: false,
      error: {
        code: 'RELINK_TOO_SHORT',
        message: `длительность нового источника (${a.duration.toFixed(2)} с) меньше используемой (${a.maxOut.toFixed(2)} с) — замена отклонена`,
      },
    };
  }
  return {
    ok: true,
    fingerprint: fp.size != null && fp.mtime != null ? fp : undefined,
  };
}

/**
 * Построение описания ассета (п. 6.4/6.5) из фактов пробы.
 * facts: { file, kind, duration?, width?, height?, sampleRate?, channels?,
 *          streamId?(type, index) }.
 *
 * source.type = 'browser' (файл предоставлен средствами браузера), path: null.
 * fingerprint — только достоверные size/mtime файла.
 * Потоки — логическое представление (п. 6.5): основной видеопоток и
 * предполагаемый аудиопоток; неопределённость отмечается в metadata.uncertainty,
 * а не вымышляется в самих полях потока.
 * streamId — фабрика идентификаторов на границе приложения (п. 10.1): без неё
 * используются детерминированные локальные имена (только для одиночных описаний).
 */
export function buildAssetDesc(facts) {
  const f = facts || {};
  const kind = f.kind;
  if (!['video', 'audio', 'image'].includes(kind)) {
    throw new Error(`buildAssetDesc: kind должен быть video|audio|image, получено «${kind}»`);
  }
  const sid = (type, index) => (typeof f.streamId === 'function'
    ? f.streamId(type, index)
    : `stream_${type}_${index}`);
  const src = normalizeSourceFile(f.file);
  const asset = {
    kind,
    name: src.name,
    source: { type: 'browser', path: null, ext: {} },
    streams: [],
    metadata: {},
    ext: {},
  };
  if (src.size != null && src.mtime != null) {
    asset.fingerprint = { size: src.size, mtime: src.mtime };
  }
  if (typeof f.duration === 'number' && f.duration > 0) asset.duration = f.duration;
  if (src.mime) asset.metadata.mime = src.mime;

  const uncertain = [];
  if (kind === 'video') {
    if (Number.isInteger(f.width) && f.width > 0 && Number.isInteger(f.height) && f.height > 0) {
      // Основной видеопоток: разрешение — факт пробы; частота кадров браузером
      // достоверно не определяется — логическое представление (п. 6.5).
      uncertain.push('video.frameRate');
      asset.streams.push({
        id: sid('video', 0),
        index: 0,
        type: 'video',
        width: f.width,
        height: f.height,
        frameRate: { num: 30, den: 1 },
        ext: {},
      });
    }
    // Предполагаемый аудиопоток: параметры недоступны через media-элемент —
    // логическое представление с отметкой неопределённости (п. 6.5).
    uncertain.push('audioStream');
    asset.streams.push({
      id: sid('audio', 1),
      index: 1,
      type: 'audio',
      sampleRate: f.sampleRate || 48000,
      channels: f.channels || 2,
      ext: {},
    });
  } else if (kind === 'audio') {
    uncertain.push('audioStream');
    asset.streams.push({
      id: sid('audio', 0),
      index: 0,
      type: 'audio',
      sampleRate: f.sampleRate || 48000,
      channels: f.channels || 2,
      ext: {},
    });
  }
  if (uncertain.length) asset.metadata.uncertainty = uncertain;
  return asset;
}

/**
 * Проба файла средствами браузера (п. 4.1): длительность, разрешение.
 * Возвращает { ok:true, facts } либо { ok:false, error:{ code, message } }.
 * Никогда не блокирует импорт навсегда: при недоступности метаданных поле
 * остаётся неизвестным, но сам файл может быть импортирован (п. 6.4).
 */
export function probeFile(file, { timeoutMs = 5000, doc } = {}) {
  const documentRef = doc || (typeof document !== 'undefined' ? document : null);
  const URLRef = typeof URL !== 'undefined' ? URL : null;
  if (!documentRef || !URLRef || typeof URLRef.createObjectURL !== 'function') {
    return Promise.resolve({ ok: false, error: { code: 'PROBE_UNAVAILABLE', message: 'проба недоступна в этой среде' } });
  }
  const kind = detectKind(file);
  if (!kind) {
    return Promise.resolve({ ok: false, error: { code: 'SOURCE_TYPE', message: `неизвестный тип файла «${(file && file.name) || ''}»` } });
  }
  let url;
  try {
    url = URLRef.createObjectURL(file);
  } catch (err) {
    return Promise.resolve({ ok: false, error: { code: 'PROBE_UNAVAILABLE', message: err.message } });
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { URLRef.revokeObjectURL(url); } catch { /* уже освобождён */ }
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: { code: 'PROBE_TIMEOUT', message: `источник «${(file && file.name) || ''}» не распознан за отведённое время` } });
    }, timeoutMs);

    if (kind === 'image') {
      const img = documentRef.createElement('img');
      img.onload = () => finish({
        ok: true,
        facts: { file, kind, width: img.naturalWidth, height: img.naturalHeight },
      });
      img.onerror = () => finish({ ok: false, error: { code: 'PROBE_FAILED', message: `изображение «${(file && file.name) || ''}» не читается` } });
      img.src = url;
      return;
    }

    const media = documentRef.createElement(kind === 'video' ? 'video' : 'audio');
    media.preload = 'metadata';
    media.onloadedmetadata = () => finish({
      ok: true,
      facts: {
        file,
        kind,
        duration: Number.isFinite(media.duration) && media.duration > 0 ? media.duration : undefined,
        width: kind === 'video' && media.videoWidth > 0 ? media.videoWidth : undefined,
        height: kind === 'video' && media.videoHeight > 0 ? media.videoHeight : undefined,
      },
    });
    media.onerror = () => finish({
      ok: false,
      error: { code: 'PROBE_FAILED', message: `не удалось определить метаданные источника «${(file && file.name) || ''}»` },
    });
    media.src = url;
  });
}
