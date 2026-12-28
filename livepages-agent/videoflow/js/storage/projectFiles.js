/*
 * Browser file access for .vproj projects (STAGE 07, contract 26.1/26.3).
 * Runtime file handles intentionally stay outside the serialized project.
 */

function isAbort(error) {
  return error && error.name === 'AbortError';
}

function downloadText(text, filename, { documentRef, urlRef, BlobRef }) {
  if (!documentRef || !documentRef.createElement || !urlRef?.createObjectURL || !BlobRef) {
    throw new Error('Браузер не поддерживает скачивание .vproj-файлов');
  }
  const blob = new BlobRef([text], { type: 'application/json;charset=utf-8' });
  const url = urlRef.createObjectURL(blob);
  const link = documentRef.createElement('a');
  link.href = url;
  link.download = filename;
  link.style.display = 'none';
  (documentRef.body || documentRef.documentElement).appendChild(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Let the browser begin the download before releasing the object URL.
    setTimeout(() => urlRef.revokeObjectURL(url), 0);
  }
}

async function writeToHandle(handle, text) {
  const writable = await handle.createWritable();
  try {
    await writable.write(text);
    await writable.close();
  } catch (error) {
    try { await writable.abort?.(); } catch { /* preserve the original write error */ }
    throw error;
  }
}

export function createProjectFileStore({
  windowRef = globalThis.window,
  documentRef = globalThis.document,
  urlRef = globalThis.URL,
  BlobRef = globalThis.Blob,
} = {}) {
  let fileHandle = null;
  let fileName = '';

  return {
    get fileName() { return fileName; },
    get hasFileHandle() { return !!fileHandle; },

    setFileHandle(handle, name = '') {
      fileHandle = handle || null;
      fileName = name || handle?.name || '';
    },

    clear() {
      fileHandle = null;
      fileName = '';
    },

    async openFile() {
      if (typeof windowRef?.showOpenFilePicker !== 'function') {
        return { ok: false, unsupported: true };
      }
      try {
        const [handle] = await windowRef.showOpenFilePicker({
          multiple: false,
          types: [{ description: 'VideoFlow project', accept: { 'application/json': ['.vproj', '.json'] } }],
        });
        if (!handle) return { ok: false, canceled: true };
        const file = await handle.getFile();
        return { ok: true, text: await file.text(), fileName: file.name || handle.name || '', handle };
      } catch (error) {
        if (isAbort(error)) return { ok: false, canceled: true };
        return { ok: false, error };
      }
    },

    async save(text, suggestedName, { saveAs = false } = {}) {
      const filename = (saveAs ? suggestedName : fileName || suggestedName) || 'Мой проект.vproj';
      try {
        if (!saveAs && fileHandle?.createWritable) {
          await writeToHandle(fileHandle, text);
          return { ok: true, fileName: fileName || filename, method: 'file-handle' };
        }

        if (typeof windowRef?.showSaveFilePicker === 'function') {
          const handle = await windowRef.showSaveFilePicker({
            suggestedName: filename,
            types: [{ description: 'VideoFlow project', accept: { 'application/json': ['.vproj'] } }],
          });
          await writeToHandle(handle, text);
          this.setFileHandle(handle, handle.name || filename);
          return { ok: true, fileName, method: 'file-handle' };
        }

        downloadText(text, filename, { documentRef, urlRef, BlobRef });
        // A browser download is a user-approved save, but without a persistent
        // handle subsequent Save commands must download a new copy as well.
        fileName = filename;
        return { ok: true, fileName, method: 'download' };
      } catch (error) {
        if (isAbort(error)) return { ok: false, canceled: true };
        return { ok: false, error };
      }
    },
  };
}

export async function readProjectFile(file) {
  if (!file) throw new Error('Файл проекта не выбран');
  if (typeof file.text === 'function') return file.text();
  if (typeof FileReader === 'undefined') throw new Error('Браузер не может прочитать этот файл');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('Не удалось прочитать файл проекта'));
    reader.readAsText(file);
  });
}
