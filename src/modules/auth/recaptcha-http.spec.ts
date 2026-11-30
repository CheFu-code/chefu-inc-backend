import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AuthController } from './auth.controller';
import { RecaptchaService } from './recaptcha.service';
import { RecaptchaGuard } from './recaptcha.guard';
import { RuntimeLimitService } from '../../common/runtime-limit.service';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { OAuthService } from './oauth.service';
import { HoneytokenService } from './honeytoken.service';

void test('real Nest auth endpoints enforce CAPTCHA before Firebase and preserve generic reset responses', async t => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  t.after(() => { global.fetch = originalFetch; process.env = originalEnv; });
  process.env.RECAPTCHA_SECRET_KEY = 'test-secret';
  process.env.RECAPTCHA_ALLOWED_HOSTNAMES = 'localhost';
  process.env.RECAPTCHA_MIN_SCORE = '0.5';
  let verification: Record<string, unknown> = {};
  let verifications = 0, firebaseCalls = 0;
  global.fetch = async () => {
    verifications++;
    return new Response(JSON.stringify(verification));
  };
  const dependencies = Reflect.getMetadata('self:paramtypes', AuthController) as Array<{ param: unknown }>;
  const providers = dependencies.map(({ param }) => ({ provide: param as Function, useValue: {} }));
  class TestModule {}
  Module({ controllers: [AuthController], providers: [
    ...providers, RecaptchaGuard, RecaptchaService,
    { provide: OAuthService, useValue: {} },
    { provide: HoneytokenService, useValue: {} },
    { provide: RuntimeLimitService, useValue: { reserve: async () => ({ limited: false }) } },
    { provide: FirebaseAdminService, useValue: { auth: () => ({
      getUserByEmail: async () => { firebaseCalls++; throw { code: 'auth/user-not-found' }; },
    }), db: () => { assert.fail('CAPTCHA rejection must not access Firestore'); } } },
  ] })(TestModule);
  const app = await NestFactory.create(TestModule, { logger: false, abortOnError: false });
  t.after(() => app.close());
  const controller = app.get(AuthController) as unknown as { enforceAuthRateLimit: () => Promise<void> };
  controller.enforceAuthRateLimit = async () => {};
  await app.listen(0, '127.0.0.1');
  const baseUrl = await app.getUrl();
  // Keep real local HTTP requests separate from the mocked Google transport.
  const post = (path: string, body: object) => originalFetch(`${baseUrl}/auth/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const [path, action] of [
    ['login', 'login'], ['session/password', 'login'], ['device/complete', 'login'],
    ['email-verification/send', 'register'], ['email-verification/verify', 'register'],
    ['password-reset/request', 'forgot_password'],
  ]) {
    const before = verifications;
    assert.equal((await post(path, {})).status, 400, `${path}: missing token`);
    assert.equal(verifications, before);
    verification = { success: false, 'error-codes': ['timeout-or-duplicate'] };
    assert.equal((await post(path, { recaptchaToken: 'expired' })).status, 403, path);
    verification = { success: true, action, hostname: 'localhost', score: 0.9, challenge_ts: new Date().toISOString() };
    assert.equal((await post(path, { recaptchaToken: 'fresh' })).status, 400, `${path}: reached existing input validation`);
  }
  assert.equal(firebaseCalls, 0);
  verification = { success: true, action: 'forgot_password', hostname: 'localhost', score: 0.9,
    challenge_ts: new Date().toISOString() };
  const reset = await post('password-reset/request', { email: 'unknown@example.test', recaptchaToken: 'fresh-reset' });
  assert.equal(reset.status, 200);
  assert.deepEqual(await reset.json(), { success: true,
    message: 'If an account exists for this email, a reset email is on its way.' });
  assert.equal(firebaseCalls, 1);
  global.fetch = async () => { throw new Error('offline'); };
  const unavailable = await post('login', { email: 'a@example.test', password: 'password', recaptchaToken: 'fresh' });
  assert.equal(unavailable.status, 503);
  assert.doesNotMatch(JSON.stringify(await unavailable.json()), /test-secret|offline/);
});
