import test from 'node:test';
import assert from 'node:assert/strict';
import { createProjectFileStore, readProjectFile } from '../js/storage/projectFiles.js';

function fakeHandle(name = 'Проект.vproj') {
  const writes = [];
  return {
    name,
    writes,
    async createWritable() {
      return {
        async write(value) { writes.push(value); },
        async close() {},
      };
    },
  };
}

test('Save As selects a .vproj handle and subsequent Save reuses it', async () => {
  const handle = fakeHandle('Монтаж.vproj');
  const pickerCalls = [];
  const store = createProjectFileStore({
    windowRef: { async showSaveFilePicker(options) { pickerCalls.push(options); return handle; } },
    documentRef: {},
  });

  const first = await store.save('{"version":1}', 'Мой проект.vproj', { saveAs: true });
  assert.deepEqual(first, { ok: true, fileName: 'Монтаж.vproj', method: 'file-handle' });
  assert.equal(pickerCalls.length, 1);
  assert.equal(pickerCalls[0].suggestedName, 'Мой проект.vproj');
  assert.deepEqual(handle.writes, ['{"version":1}']);
  assert.equal(store.hasFileHandle, true);

  const second = await store.save('{"version":1,"name":"Изменён"}', 'Изменён.vproj');
  assert.equal(second.ok, true);
  assert.equal(pickerCalls.length, 1, 'regular Save reuses the selected handle');
  assert.deepEqual(handle.writes, ['{"version":1}', '{"version":1,"name":"Изменён"}']);
});

test('Save As cancellation is not reported as an error or download', async () => {
  const store = createProjectFileStore({
    windowRef: { async showSaveFilePicker() { const error = new Error('cancel'); error.name = 'AbortError'; throw error; } },
    documentRef: {},
  });
  assert.deepEqual(await store.save('{}', 'Проект.vproj', { saveAs: true }), { ok: false, canceled: true });
});

test('unsupported file picker falls back to an explicit .vproj download', async () => {
  const clicks = [];
  const removed = [];
  const revoked = [];
  const documentRef = {
    body: { appendChild(node) { node.parent = this; } },
    createElement(tag) {
      assert.equal(tag, 'a');
      return {
        style: {},
        click() { clicks.push({ href: this.href, download: this.download }); },
        remove() { removed.push(true); },
      };
    },
  };
  let blobParts;
  const urlRef = {
    createObjectURL(blob) { blobParts = blob; return 'blob:test-project'; },
    revokeObjectURL(url) { revoked.push(url); },
  };
  const store = createProjectFileStore({ windowRef: {}, documentRef, urlRef, BlobRef: Blob });

  const result = await store.save('{"name":"Demo"}', 'Demo.vproj');
  assert.deepEqual(result, { ok: true, fileName: 'Demo.vproj', method: 'download' });
  assert.deepEqual(clicks, [{ href: 'blob:test-project', download: 'Demo.vproj' }]);
  assert.deepEqual(removed, [true]);
  assert.equal(await blobParts.text(), '{"name":"Demo"}');
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(revoked, ['blob:test-project']);
});

test('open picker returns text and handle without changing current save target prematurely', async () => {
  const handle = {
    name: 'Opened.vproj',
    async getFile() { return { name: 'Opened.vproj', async text() { return '{"version":1}'; } }; },
  };
  const store = createProjectFileStore({
    windowRef: { async showOpenFilePicker(options) { assert.equal(options.multiple, false); return [handle]; } },
    documentRef: {},
  });

  const result = await store.openFile();
  assert.equal(result.ok, true);
  assert.equal(result.text, '{"version":1}');
  assert.equal(result.fileName, 'Opened.vproj');
  assert.equal(result.handle, handle);
  assert.equal(store.hasFileHandle, false, 'caller commits the handle only after project validation succeeds');
  store.setFileHandle(result.handle, result.fileName);
  assert.equal(store.hasFileHandle, true);
});

test('open picker cancellation and unsupported fallback are distinguishable', async () => {
  const canceled = createProjectFileStore({
    windowRef: { async showOpenFilePicker() { const error = new Error('cancel'); error.name = 'AbortError'; throw error; } },
    documentRef: {},
  });
  assert.deepEqual(await canceled.openFile(), { ok: false, canceled: true });

  const unsupported = createProjectFileStore({ windowRef: {}, documentRef: {} });
  assert.deepEqual(await unsupported.openFile(), { ok: false, unsupported: true });
});

test('readProjectFile supports File.text()', async () => {
  assert.equal(await readProjectFile({ async text() { return 'project text'; } }), 'project text');
  await assert.rejects(readProjectFile(null), /не выбран/);
});
