import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import express from 'express';
import { gzipSync } from 'node:zlib';
import { createAuthBodyParser, createAuthIngressMiddleware } from './auth-ingress';
import { createCookieCsrfMiddleware, isAllowedOrigin } from './http-security';
import { RateLimitMiddleware } from './rate-limit.middleware';

function response() {
  const result: any = new EventEmitter();
  result.code = 200;
  result.headers = {};
  result.setHeader = (name: string, value: string) => { result.headers[name] = value; };
  result.status = (code: number) => { result.code = code; return result; };
  result.json = (data: unknown) => { result.data = data; result.emit('finish'); return result; };
  return result;
}
const request = (path = '/auth/session/password'): any => ({ path, originalUrl: path, ip: '127.0.0.1', method: 'POST', headers: {} });

void test('public cached OAuth metadata does not spend distributed database counters', async () => {
  const limiter = new RateLimitMiddleware({ reserve: () => assert.fail('public metadata must not call database counters') } as any);
  for (const path of ['/oauth/jwks', '/.well-known/jwks.json', '/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']) {
    let accepted = false;
    await limiter.use({ ...request(path), method: 'GET' }, response(), () => { accepted = true; });
    assert.equal(accepted, true);
  }
});

void test('auth ingress bounds combined paths, oversized requests and in-flight work without database access', () => {
  let now = 0, accepted = 0;
  const guard = createAuthIngressMiddleware({ perMinute: 3, maxInFlight: 1, now: () => now });
  const first = response();
  guard(request(), first, () => { accepted++; });
  assert.equal(first.headers['Cache-Control'], 'private, no-store');
  const overloaded = response();
  guard(request('/AUTH//accounts/switch/'), overloaded, () => assert.fail('must reject overload'));
  assert.equal(overloaded.code, 503);
  first.emit('finish'); first.emit('close');
  const third = response();
  guard(request('/oauth/token'), third, () => { accepted++; third.emit('finish'); });
  const limited = response();
  guard(request('/auth/%73ession/status'), limited, () => assert.fail('paths share one IP budget'));
  assert.equal(limited.code, 429);
  now = 60_001;
  guard(request(), response(), () => { accepted++; });
  assert.equal(accepted, 3);
  const large = response();
  guard({ ...request(), headers: { 'content-type': 'application/json', 'content-length': '65537' } }, large, () => assert.fail('must reject large body early'));
  assert.equal(large.code, 413);
});

void test('auth parsers bound chunked bodies, compressed input and duplicate parameters before handlers', async () => {
  const app = express();
  let handled = 0;
  app.use(createAuthIngressMiddleware()); app.use(createAuthBodyParser());
  app.use(express.json({ limit: '4mb' }));
  app.use((_req, res) => { handled++; res.json({ ok: true }); });
  app.use((error: any, _req: any, res: any, _next: any) => res.status(error.status || 500).json({ error: 'rejected' }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  try {
    const valid = await fetch(`${url}/auth/session/password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(valid.status, 200);
    const compressed = await fetch(`${url}/auth/session/password`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' }, body: gzipSync('{}') });
    assert.equal(compressed.status, 415);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(JSON.stringify({ password: 'x'.repeat(70_000) }))); controller.close(); } });
    const chunked = await fetch(`${url}/auth/session/password`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stream, duplex: 'half' } as any);
    assert.equal(chunked.status, 413);
    const other = await fetch(`${url}/cloudence/rename`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: 'x'.repeat(70_000) }) });
    assert.equal(other.status, 200, 'unrelated routes retain their existing limit');
    assert.equal(handled, 2);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
});

void test('saved-account-only and host trusted-device cookies require CSRF origin; malformed origins cannot query registry', () => {
  let registry = 0;
  const guard = createCookieCsrfMiddleware(['https://myaccount.chefu.co.za'], async () => { registry++; return true; });
  for (const name of ['__session_account_0', '__session_account_7', '__Host-chefu_trusted_device']) {
    const rejected = response();
    guard({ ...request('/auth/accounts/switch'), cookies: { [name]: 'saved' } }, rejected, () => assert.fail('missing Origin must fail'));
    assert.equal(rejected.code, 403);
    const malformed = response();
    guard({ ...request(), cookies: { [name]: 'saved' }, headers: { origin: 'https://myaccount.chefu.co.za/path' } }, malformed, () => assert.fail('noncanonical Origin must fail'));
    assert.equal(malformed.code, 403);
    guard({ ...request(), cookies: { [name]: 'saved' }, headers: { origin: 'https://myaccount.chefu.co.za' } }, response(), () => {});
  }
  assert.equal(registry, 0);
  assert.equal(isAllowedOrigin('https://user@myaccount.chefu.co.za', ['https://myaccount.chefu.co.za']), false);
  guard({ ...request(), headers: { authorization: 'Bearer native-token' } }, response(), () => {});
});
