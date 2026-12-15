import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api, isNetworkError } from '../web/api.js';

test('a stream deadline covers the body even after headers arrive', async (t) => {
  let reading = false;
  t.mock.method(globalThis, 'fetch', async (_url, {signal}) => ({
    ok: true,
    text() {
      reading = true;
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      });
    },
  }));
  await assert.rejects(api('/stream', 'POST', {fps:30}, 20),
    error => error.name === 'TimeoutError' && isNetworkError(error));
  assert.equal(reading, true);
});

test('completed stats requests release their deadlines and untimed calls stay untimed', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    calls.push(init);
    return new Response('{"ok":true}');
  });
  assert.deepEqual(await api('/stats', 'GET', undefined, 10), {ok:true});
  await api('/offer', 'POST', {fps:60});
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(calls[0].signal.aborted, false);
  assert.equal(calls[1].signal, undefined);
});

test('a permission denial keeps its HTTP status even with missing error details', async (t) => {
  for (const body of ['null', '', '{}', 'denied']) {
    const mock = t.mock.method(globalThis, 'fetch', async () => new Response(body, {status:403}));
    await assert.rejects(api('/stream', 'POST', {fps:30}, 100),
      error => error.status === 403 && !isNetworkError(error));
    mock.mock.restore();
  }
});

test('a known denial stays definitive if the error body times out', async (t) => {
  t.mock.method(globalThis, 'fetch', async (_url, {signal}) => ({
    ok: false, status: 403,
    text: () => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
    }),
  }));
  await assert.rejects(api('/stream', 'POST', {fps:30}, 20),
    error => error.status === 403 && !isNetworkError(error));
});
