import test from 'node:test';
import assert from 'node:assert/strict';
import { serveProtectedLink } from './shared-links.mjs';
import { serveFile } from './worker.mjs';
const token = 'a'.repeat(43), ticket = 'b'.repeat(43), origin = 'https://files.example.test';
function fixture() {
  let grants = 0, reads = 0, revoked = false;
  const env = { BACKEND_ORIGIN: 'https://api.example.test', DELIVERY_SECRET: 's'.repeat(32), FILES: {
    head: async () => ({ size: 6 }), get: async (_key, options) => { reads++; return { size: 6, body: options ? 'abc' : 'abcdef', ...(options ? { range: { offset: 0, length: 3 } } : {}) }; },
  } };
  const backend = async (url, options) => {
    assert.equal(url.origin, 'https://api.example.test');
    assert.equal(options.headers['X-Cloudence-Delivery-Secret'], env.DELIVERY_SECRET);
    assert.equal(options.redirect, 'manual');
    const body = JSON.parse(options.body);
    if (url.pathname.endsWith('/unlock')) { assert.equal(body.password, 'valid-password'); return Response.json({ ticket }); }
    grants++; assert.equal(body.ticket, ticket);
    return Response.json({ key: 'cloudence/owner/file', name: 'private.txt' }, { status: revoked ? 403 : 200 });
  };
  const request = (suffix = '', init = {}) => new Request(`${origin}/s/${token}${suffix}`, init);
  return { request, serve: req => serveProtectedLink(req, env, serveFile, backend), revoke: () => { revoked = true; },
    get reads() { return reads; }, get grants() { return grants; } };
}
test('password page does not reveal file names or issue grants; unlock uses a secure session cookie', async () => {
  const f = fixture(), page = await f.serve(f.request());
  assert.equal(page.status, 200); assert.doesNotMatch(await page.text(), /private.txt/); assert.equal(f.grants, 0);
  const unlocked = await f.serve(f.request('', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=valid-password' }));
  assert.equal(unlocked.status, 303); assert.equal(unlocked.headers.get('location'), `/s/${token}/download`);
  assert.match(unlocked.headers.get('set-cookie'), /HttpOnly; Secure; SameSite=Strict/);
  assert.equal(f.reads, 0);
});
test('downloads, range retries and HEAD recheck access, while revoked sessions never read R2', async () => {
  const f = fixture(), headers = { Cookie: `cloudence_link=${ticket}`, Range: 'bytes=0-2' };
  const download = await f.serve(f.request('/download', { headers }));
  assert.equal(download.status, 206); assert.equal(await download.text(), 'abc');
  assert.match(download.headers.get('content-disposition'), /^attachment/);
  assert.equal((await f.serve(f.request('/download', { method: 'HEAD', headers }))).status, 200);
  f.revoke(); assert.equal((await f.serve(f.request('/download', { headers }))).status, 403);
  assert.equal(f.grants, 3); assert.equal(f.reads, 1);
});
test('missing sessions, cross-site forms, oversized bodies and malformed links cannot access storage', async () => {
  const f = fixture();
  assert.equal((await f.serve(f.request('/download'))).status, 403);
  assert.equal((await f.serve(f.request('/download', { headers: { Cookie: `cloudence_link=${ticket}`, Range: 'bytes=0-1,3-4' } }))).status, 400);
  assert.equal((await f.serve(f.request('', { method: 'POST', headers: { Origin: 'https://evil.test' }, body: 'password=x' }))).status, 403);
  assert.equal((await f.serve(f.request('', { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'x'.repeat(2049) }))).status, 503);
  assert.equal(f.reads, 0); assert.equal(f.grants, 0);
});
