import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaStore } from '../js/media/mediaStore.js';

test('remote media store retains only a stream URL and releases it without blob operations', () => {
  const store = createMediaStore();
  const url = 'http://127.0.0.1:8090/videoflow/v1/media/vfm_abc?token=vft_short';
  store.putRemote('asset_1', url, 'clip.mp4');
  assert.equal(store.has('asset_1'), true);
  assert.equal(store.url('asset_1'), url);
  assert.equal(store.file('asset_1'), null);
  assert.equal(store.get('asset_1').remote, true);
  assert.equal(store.revoke('asset_1'), true);
  assert.equal(store.has('asset_1'), false);
});
