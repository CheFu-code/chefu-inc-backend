import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchMetadata } from './backend-metadata.mjs';
test('access metadata has a bounded size and errors do not read response bodies', async () => {
  const request = new Request('https://files.example.test');
  await assert.rejects(fetchMetadata('https://api.example.test', {}, request, async () => new Response('x'.repeat(8193))), /limit/);
  const denied = await fetchMetadata('https://api.example.test', {}, request, async () => new Response('private error', { status: 403 }));
  assert.deepEqual(denied, { ok: false, status: 403 });
});
test('a slow authorization backend is aborted within the metadata deadline', async () => {
  const backend = (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true });
  });
  await assert.rejects(fetchMetadata('https://api.example.test', {}, new Request('https://files.example.test'), backend, 10), /aborted/);
});
