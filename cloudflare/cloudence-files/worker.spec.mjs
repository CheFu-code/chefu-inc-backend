import assert from 'node:assert/strict';
import test from 'node:test';
import { serveFile } from './worker.mjs';

function fixture() {
  let allowed = true, status = 200, grants = 0, reads = 0, headReads = 0, contentType = 'image/png';
  const env = { BACKEND_ORIGIN: 'https://api.example.com', DELIVERY_SECRET: 's'.repeat(32),
    ALLOWED_ORIGINS: 'https://app.example.com', FILES: {
      head: async () => { headReads++; return { size: 6, httpMetadata: { contentType } }; },
      get: async (key, options) => {
        reads++;
        assert.equal(key, 'cloudence/owner/one');
        if (options?.range.get('Range') === 'bytes=99-') throw Error('Invalid range (10039)');
        return { size: 6, httpMetadata: { contentType },
          ...(options ? { range: { offset: 0, length: 3 } } : {}), body: options ? 'abc' : 'abcdef' };
      },
    } };
  const backend = async (url, options) => {
    grants++;
    assert.equal(url.origin, 'https://api.example.com');
    assert.equal(url.pathname, '/cloudence/files/one/delivery');
    assert.equal(options.headers.get('Authorization'), 'Bearer user-token');
    assert.equal(options.headers.get('X-Cloudence-Delivery-Secret'), env.DELIVERY_SECRET);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.cache, 'no-store');
    return new Response(JSON.stringify({ key: 'cloudence/owner/one', name: 'one.png' }), { status: allowed ? status : 403 });
  };
  const request = (init = {}, query = '') => new Request(`https://files.example.com/cloudence/files/one/content${query}`, {
    ...init, headers: { Authorization: 'Bearer user-token', ...init.headers },
  });
  return { env, request, serve: (req = request()) => serveFile(req, env, backend),
    deny: () => { allowed = false; }, setStatus: value => { status = value; },
    setContentType: value => { contentType = value; },
    get grants() { return grants; }, get reads() { return reads; }, get headReads() { return headReads; } };
}

test('inline media permits its own playback and authenticated seeking without enabling scripts', async () => {
  for (const type of ['video/mp4', 'audio/mpeg']) {
    const f = fixture(); f.setContentType(type);
    const response = await f.serve();
    assert.equal(response.headers.get('content-type'), type);
    assert.match(response.headers.get('content-disposition'), /^inline/);
    const policy = response.headers.get('content-security-policy');
    assert.match(policy, /sandbox allow-same-origin;/);
    assert.match(policy, /media-src 'self';/);
    assert.match(policy, /default-src 'none';/);
    assert.doesNotMatch(policy, /allow-scripts/);
    await response.text();
    const seek = await f.serve(f.request({ headers: { Range: 'bytes=0-2' } }));
    assert.equal(seek.status, 206);
    assert.equal(seek.headers.get('content-range'), 'bytes 0-2/6');
    assert.equal(await seek.text(), 'abc');
    f.deny();
    assert.equal((await f.serve(f.request({ headers: { Range: 'bytes=0-2' } }))).status, 403);
  }
  const f = fixture(); f.setContentType('text/html');
  const active = await f.serve();
  assert.match(active.headers.get('content-disposition'), /^attachment/);
  assert.equal(active.headers.get('content-security-policy'), "sandbox; default-src 'none'; frame-ancestors 'none'");
  await active.text();
});

test('Worker serves private R2 bytes after a fresh backend permission check on every request', async () => {
  const f = fixture();
  const response = await f.serve();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'abcdef');
  assert.equal(response.headers.get('cache-control'), 'private, no-store, max-age=0');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('location'), null);
  f.deny();
  assert.equal((await f.serve()).status, 403);
  assert.equal(f.grants, 2);
  assert.equal(f.reads, 1);
});

test('anonymous, disallowed origins, and methods cannot read storage', async () => {
  const f = fixture();
  assert.equal((await f.serve(new Request(f.request().url))).status, 401);
  assert.equal((await f.serve(f.request({ headers: { Origin: 'https://evil.example' } }))).status, 403);
  assert.equal((await f.serve(f.request({ method: 'PUT', body: 'bad' }))).status, 405);
  assert.equal(f.grants, 0); assert.equal(f.reads, 0);
  const preflight = await f.serve(f.request({ method: 'OPTIONS', headers: { Origin: 'https://app.example.com' } }));
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /X-Chefu-App/);
});

test('ranges, HEAD, attachment filenames, CORS, and unsatisfiable ranges remain supported', async () => {
  const f = fixture();
  const response = await f.serve(f.request({ headers: { Range: 'bytes=0-2', Origin: 'https://app.example.com' } }, '?download=1'));
  assert.equal(response.status, 206);
  assert.equal(await response.text(), 'abc');
  assert.equal(response.headers.get('content-range'), 'bytes 0-2/6');
  assert.equal(response.headers.get('content-length'), '3');
  assert.match(response.headers.get('content-disposition'), /^attachment/);
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://app.example.com');
  const head = await f.serve(f.request({ method: 'HEAD' }));
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal(f.reads, 1); assert.equal(f.headReads, 1);
  const invalid = await f.serve(f.request({ headers: { Range: 'bytes=99-' } }));
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), 'bytes */6');
  assert.equal((await f.serve(f.request({ headers: { Range: 'bytes=0-1,3-4' } }))).status, 400);
});

test('backend errors and redirects fail closed and never read R2', async () => {
  for (const status of [401, 403, 404, 429, 302, 500]) {
    const f = fixture(); f.setStatus(status);
    const response = await f.serve();
    assert.equal(response.status, [401, 403, 404, 429].includes(status) ? status : 503);
    assert.equal(f.reads, 0);
    assert.doesNotMatch(await response.text(), /cloudence\/owner|user-token/);
  }
});

test('the deployed fetch handler ignores the execution context as a fetch implementation', async t => {
  const f = fixture();
  const { default: worker } = await import('./worker.mjs');
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 403 }));
  assert.equal((await worker.fetch(f.request(), f.env, { waitUntil() {} })).status, 403);
});
