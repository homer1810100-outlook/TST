import test from 'node:test';
import assert from 'node:assert/strict';
import { checkLocalAgent, listRoots, resolveMedia } from '../js/agent/localAgent.js';

test('Slice 0 client keeps local_api_token in Authorization and path in resolve JSON', async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  globalThis.window = { __VF_TOKEN: 'a'.repeat(64), __VF_AGENT_ORIGIN: 'http://127.0.0.1:8090' };
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).endsWith('/videoflow/v1/capabilities')) {
      return new Response(JSON.stringify({ api_version: '1.0', features: ['media_stream', 'range', 'resolve'] }), { status: 200 });
    }
    if (String(url).endsWith('/fs/roots')) return new Response(JSON.stringify({ roots: [] }), { status: 200 });
    return new Response(JSON.stringify({ success: true, ref: 'vfm_abc', size: 42, mtime: 10, media_url: '/videoflow/v1/media/vfm_abc?token=vft_123', expires_in: 300 }), { status: 200 });
  };
  try {
    await checkLocalAgent();
    await listRoots();
    const path = 'D:\\Кино\\sample clip.mp4';
    const result = await resolveMedia(path);
    assert.equal(result.size, 42);
    assert.equal(calls[0].options.headers?.Authorization, undefined);
    assert.equal(calls[1].options.headers.get('Authorization'), `Bearer ${'a'.repeat(64)}`);
    assert.equal(calls[2].options.headers.get('Authorization'), `Bearer ${'a'.repeat(64)}`);
    assert.equal(JSON.parse(calls[2].options.body).path, path);
    for (const call of calls) {
      assert.equal(call.url.includes('a'.repeat(64)), false);
      assert.equal(call.url.includes('D%3A'), false);
    }
    assert.match(result.media_url, /^http:\/\/127\.0\.0\.1:8090\/videoflow\/v1\/media\//);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  }
});

test('Slice 0 errors retain HTTP code without exposing credentials in diagnostics', async () => {
  const originalWindow = globalThis.window;
  const originalFetch = globalThis.fetch;
  const secret = 'b'.repeat(64);
  globalThis.window = { __VF_TOKEN: secret };
  globalThis.fetch = async () => new Response(JSON.stringify({ success: false, code: 'media_token_expired', error: 'The media token has expired.' }), { status: 403 });
  try {
    await assert.rejects(resolveMedia('C:\\\\private\\\\clip.mp4'), (error) => {
      assert.match(error.message, /media_token_expired/);
      assert.equal(error.endpoint, '/videoflow/v1/media/resolve');
      assert.equal(error.message.includes(secret), false);
      return true;
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window; else globalThis.window = originalWindow;
  }
});
