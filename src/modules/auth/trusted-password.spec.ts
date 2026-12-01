import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AuthPasswordSessionRoutes } from './auth-password-session.routes';
import { AuthControllerBase } from './auth.controller.base';
import { trustedDeviceFixture } from './trusted-device.testing';
import { trustedDeviceCookieName } from './trusted-device-token';
import { Timestamp } from 'firebase-admin/firestore';

void test('browser password login skips routine MFA only after the password and browser token are verified', async t => {
  process.env.FIREBASE_WEB_API_KEY = 'test-key';
  const f = trustedDeviceFixture();
  f.user.multiFactor.enrolledFactors = [{}];
  await f.service.register('alice', { uid: 'alice', factor: 'totp', verifiedAt: Date.now() }, f.request, f.response);
  f.request.cookies[trustedDeviceCookieName()] = f.cookies.at(-1)!.value;
  const events: string[] = [];
  const controller = Object.create(AuthPasswordSessionRoutes.prototype) as any;
  Object.assign(controller, { firebaseAdmin: f.firebase,
    enforceAuthRateLimit: async () => { events.push('rate-limit'); },
    exchangeCustomTokenForIdToken: async () => { events.push('exchange'); return 'fresh-id-token'; },
    createSession: async (authorization: string) => { events.push('session'); assert.equal(authorization, 'Bearer fresh-id-token'); return { ok: true }; },
    inspectPasswordForBreach: async () => {},
  });
  const oldCookie = f.request.cookies[trustedDeviceCookieName()];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    events.push('password');
    assert.match(String(url), /accounts:signInWithPassword/);
    const body = JSON.parse(String(init?.body));
    assert.equal(body.email, 'alice@example.test'); assert.equal(body.password, 'correct-password');
    assert.equal(body.recaptchaToken, undefined);
    return new Response(JSON.stringify({ mfaPendingCredential: 'firebase-validated-primary-credential',
      mfaInfo: [{ mfaEnrollmentId: 'totp-1', totpInfo: {} }] }), { status: 400 });
  });
  assert.deepEqual(await controller.createPasswordSession({ email: f.user.email, password: 'correct-password' }, 'root', f.request, f.response), { ok: true });
  assert.deepEqual(events, ['rate-limit', 'password', 'exchange', 'session']);
  assert.notEqual(f.request.cookies[trustedDeviceCookieName()], oldCookie);
  f.request.cookies[trustedDeviceCookieName()] = oldCookie;
  await assert.rejects(controller.createPasswordSession({ email: f.user.email, password: 'correct-password' }, 'root', f.request, f.response),
    (error: any) => error.getStatus() === 409 && error.getResponse().mfaRequired === true);
});

void test('invalid passwords never consume trust; deleted cookies and unavailable storage require MFA', async t => {
  process.env.FIREBASE_WEB_API_KEY = 'test-key';
  const f = trustedDeviceFixture(); await f.register();
  const controller = Object.create(AuthPasswordSessionRoutes.prototype) as any;
  Object.assign(controller, { firebaseAdmin: f.firebase, enforceAuthRateLimit: async () => {}, inspectPasswordForBreach: async () => {} });
  let challenge = false;
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify(challenge
    ? { mfaPendingCredential: 'valid-primary', mfaInfo: [] } : { error: { message: 'INVALID_LOGIN_CREDENTIALS' } }), { status: 400 }));
  const writes = f.writes();
  await assert.rejects(controller.createPasswordSession({ email: f.user.email, password: 'bad' }, 'root', f.request, f.response), (e: any) => e.getStatus() === 401);
  assert.equal(f.writes(), writes);
  challenge = true;
  delete f.request.cookies[trustedDeviceCookieName()];
  await assert.rejects(controller.createPasswordSession({ email: f.user.email, password: 'good' }, 'root', f.request, f.response), (e: any) => e.getStatus() === 409);
  assert.equal(f.writes(), writes);
});

void test('sensitive operations cannot use trusted-browser authentication as fresh MFA', async () => {
  const f = trustedDeviceFixture();
  f.user.multiFactor.enrolledFactors = [{}];
  const token = 'reauth-token-long-enough-for-the-existing-api';
  const { createHash } = await import('node:crypto');
  f.records.set(`auth_reauthentication_sessions/${createHash('sha256').update(token).digest('hex')}`, {
    uid: 'alice', idToken: 'id-token', expiresAt: Timestamp.fromMillis(Date.now() + 300000),
  });
  const controller = Object.create(AuthControllerBase.prototype) as any;
  controller.firebaseAdmin = f.firebase;
  await assert.rejects(controller.getReauthenticationSession(token, 'alice'), /authenticator/);
  f.auth.verifyIdToken = async () => ({ uid: 'alice', email: f.user.email, email_verified: true,
    auth_time: Math.floor(Date.now() / 1000), firebase: { sign_in_second_factor: 'totp' } }) as any;
  assert.deepEqual(await controller.getReauthenticationSession(token, 'alice'), { idToken: 'id-token' });
  await assert.rejects(controller.getReauthenticationSession(token, 'bob'));
});

void test('password-only accounts also rotate their previously email-verified browser after password validation', async t => {
  process.env.FIREBASE_WEB_API_KEY = 'test-key';
  const f = trustedDeviceFixture(); await f.register();
  const oldCookie = f.request.cookies[trustedDeviceCookieName()];
  const controller = Object.create(AuthPasswordSessionRoutes.prototype) as any;
  Object.assign(controller, { firebaseAdmin: f.firebase, enforceAuthRateLimit: async () => {},
    inspectPasswordForBreach: async () => {}, createSession: async () => ({ ok: true }) });
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({ idToken: 'valid-id-token', localId: 'alice', email: f.user.email })));
  assert.deepEqual(await controller.createPasswordSession({ email: f.user.email, password: 'good' }, 'root', f.request, f.response), { ok: true });
  assert.notEqual(f.request.cookies[trustedDeviceCookieName()], oldCookie);
});
