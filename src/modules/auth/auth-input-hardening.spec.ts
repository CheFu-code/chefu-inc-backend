import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AuthPasswordSessionRoutes } from './auth-password-session.routes';
import { AuthControllerBase } from './auth.controller.base';
import { AuthAccountRoutes } from './auth-account.routes';
import { passwordCredentials } from './password-credentials';
import { authUpstreamFetch } from './auth-upstream';
import { SessionSignerService } from './session-signer.service';
import { SESSION_META_AUDIENCE, SESSION_META_ISSUER, type SessionMeta } from './session.constants';
import { assertRecentCredentialChange } from './recent-auth';
import { AuthGuard } from './auth.guard';

void test('sign-in preserves the exact password and gives generic invalid-credential errors', async t => {
  const priorKey = process.env.FIREBASE_WEB_API_KEY;
  t.after(() => { if (priorKey === undefined) delete process.env.FIREBASE_WEB_API_KEY; else process.env.FIREBASE_WEB_API_KEY = priorKey; });
  process.env.FIREBASE_WEB_API_KEY = 'public-test-api-key';
  const controller: any = Object.create(AuthPasswordSessionRoutes.prototype);
  let rates = 0, calls = 0;
  controller.enforceAuthRateLimit = async () => { rates++; };
  controller.firebaseAdmin = { db: () => assert.fail('no database access for malformed credentials') };
  const password = '  unicode é password  ';
  t.mock.method(globalThis, 'fetch', async (_url: any, init: any) => {
    calls++;
    assert.deepEqual(JSON.parse(init.body), { email: 'alice@example.test', password, returnSecureToken: true });
    assert.ok(init.signal instanceof AbortSignal);
    return new Response(JSON.stringify({ error: { message: 'EMAIL_NOT_FOUND' } }), { status: 400 });
  });
  await assert.rejects(controller.login({ email: ' Alice@example.test ', password }, { ip: '127.0.0.1' }), /Invalid email or password/);
  for (const body of [null, {}, { email: {}, password }, { email: 'bad', password }, { email: 'alice@example.test', password: {} }]) {
    await assert.rejects(controller.login(body, {}));
  }
  assert.equal(rates, 1); assert.equal(calls, 1);
  assert.throws(() => passwordCredentials({ email: 'alice@example.test', password: 'x'.repeat(4097) }));
});

void test('auth upstream network errors are bounded, sanitized and never automatically retried', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; throw new Error('sensitive provider detail'); });
  await assert.rejects(authUpstreamFetch('https://identitytoolkit.googleapis.com/test', { method: 'POST' }),
    (error: any) => error.getStatus() === 503 && !error.message.includes('sensitive'));
  assert.equal(calls, 1);
});

void test('recent authentication rejects non-integer, future, infinite and old timestamps', () => {
  const controller: any = Object.create(AuthControllerBase.prototype);
  const now = Math.floor(Date.now() / 1000);
  assert.doesNotThrow(() => controller.assertRecentFirebaseSignIn(now));
  for (const value of [NaN, Infinity, now + 61, now + 0.5, now - 86_401, undefined]) {
    assert.throws(() => controller.assertRecentFirebaseSignIn(value), /Recent sign-in/);
  }
});

void test('credential enrollment requires a fresh primary authentication without fetching another document', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.doesNotThrow(() => assertRecentCredentialChange(now));
  for (const authTime of [undefined, 0, now - 301, NaN, now + 61]) {
    assert.throws(() => assertRecentCredentialChange(authTime), (error: any) => error.getResponse().code === 'recent_sign_in_required');
  }
});

void test('a changed active cookie cannot perform an action for the old displayed account', async () => {
  let verifications = 0;
  const guard: any = Object.create(AuthGuard.prototype);
  guard.logger = { log() {}, warn() {} };
  guard.honeytokens = { inspectRequest: async () => {} };
  guard.resolveSessionUser = async () => { verifications++; return { source: 'session_cookie', user: { uid: 'bob', email: 'bob@example.test', roles: [] } }; };
  const request: any = { method: 'POST', path: '/cloudence/files', ip: '127.0.0.1', headers: { 'x-chefu-account': 'alice' }, cookies: { __session: 'bob-cookie' } };
  const context = { switchToHttp: () => ({ getRequest: () => request }) };
  await assert.rejects(guard.canActivate(context));
  assert.equal(request.user, undefined);
  request.headers['x-chefu-account'] = 'bob';
  assert.equal(await guard.canActivate(context), true);
  assert.equal(request.user.uid, 'bob');
  assert.equal(verifications, 2, 'one existing verification per action');
});

void test('saved-account slot reuse rejects a different identity before profile reads or cookie changes', async () => {
  const controller: any = Object.create(AuthAccountRoutes.prototype);
  controller.firebaseAdmin = { auth: () => ({ verifySessionCookie: async () => ({ uid: 'bob', email: 'bob@example.test' }) }) };
  controller.getUserProfile = () => assert.fail('no extra profile read');
  const request = { cookies: { __session_account_0: 'bob-cookie' } };
  await assert.rejects(controller.switchAccount({ slot: 0, expectedEmail: 'alice@example.test' }, request, {}), /accounts changed/);
  for (const slot of [null, '', [], '0', -1, 8, 0.5]) await assert.rejects(controller.switchAccount({ slot }, request, {}), /Invalid account slot/);
});

void test('signed metadata rejects trailing segments and invalid lifetimes while preserving valid existing cookies', () => {
  process.env.AUTH_SESSION_SECRET = 'test-secret-only-not-a-deployment-key-123456';
  const signer = new SessionSignerService();
  const now = Math.floor(Date.now() / 1000);
  const meta: SessionMeta = { uid: 'alice', email: 'alice@example.test', roles: ['user'], iat: now, exp: now + 300,
    aud: SESSION_META_AUDIENCE, iss: SESSION_META_ISSUER };
  const signed = signer.sign(meta);
  assert.deepEqual(signer.verify(signed), meta);
  assert.equal(signer.verify(`${signed}.ignored`), null);
  assert.equal(signer.verify(signer.sign({ ...meta, iat: now + 60, exp: now + 30 })), null);
  assert.equal(signer.verify('x'.repeat(8193)), null);
});
