import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExecutionContext, HttpException } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { AuthController } from './auth.controller';
import { RecaptchaService } from './recaptcha.service';
import { RecaptchaGuard, RECAPTCHA_ACTIONS } from './recaptcha.guard';
import { RuntimeLimitService } from '../../common/runtime-limit.service';

const valid = () => ({ success: true, action: 'login', hostname: 'accounts.example.test', score: 0.9,
  challenge_ts: new Date().toISOString() });
const status = (expected: number) => (error: unknown) => {
  assert.ok(error instanceof HttpException);
  assert.equal(error.getStatus(), expected);
  assert.doesNotMatch(error.message, /secret-value|token-value|accounts\.example/);
  return true;
};

void test('verification validates Google responses and fails closed', async t => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };
  t.after(() => { global.fetch = originalFetch; process.env = originalEnv; });
  process.env.RECAPTCHA_SECRET_KEY = 'secret-value';
  process.env.RECAPTCHA_ALLOWED_HOSTNAMES = 'accounts.example.test,localhost';
  process.env.RECAPTCHA_MIN_SCORE = '0.5';
  const service = new RecaptchaService();
  let calls = 0;
  const mock = (payload: unknown, httpStatus = 200) => {
    global.fetch = async (url, options) => {
      calls++;
      assert.equal(url, 'https://www.google.com/recaptcha/api/siteverify');
      assert.equal(options?.method, 'POST');
      assert.equal(options?.redirect, 'error');
      assert.equal((options?.body as URLSearchParams).get('secret'), 'secret-value');
      assert.equal((options?.body as URLSearchParams).get('response'), 'token-value');
      assert.ok(options?.signal);
      return new Response(JSON.stringify(payload), { status: httpStatus });
    };
  };
  await t.test('success and exact threshold', async () => {
    mock(valid()); await service.verify('token-value', 'login');
    mock({ ...valid(), score: 0.5 }); await service.verify('token-value', 'login');
  });
  await t.test('missing and malformed tokens never call Google', async () => {
    const before = calls;
    for (const token of [undefined, null, '']) await assert.rejects(service.verify(token, 'login'), status(400));
    for (const token of [42, {}, [], ' ', 'a'.repeat(16385)]) await assert.rejects(service.verify(token, 'login'), status(403));
    assert.equal(calls, before);
  });
  for (const [name, changes] of Object.entries({
    invalid: { success: false, 'error-codes': ['invalid-input-response'] },
    expired: { success: false, 'error-codes': ['timeout-or-duplicate'] },
    'old timestamp': { challenge_ts: new Date(Date.now() - 121000).toISOString() },
    'future timestamp': { challenge_ts: new Date(Date.now() + 60000).toISOString() },
    'missing timestamp': { challenge_ts: undefined },
    'wrong action': { action: 'register' },
    'wrong hostname': { hostname: 'evil.example.test' },
    'hostname suffix attack': { hostname: 'accounts.example.test.evil.test' },
    'low score': { score: 0.49 },
    'missing score': { score: undefined },
    'string score': { score: '0.9' },
    'out of range score': { score: 1.1 },
    'nonboolean success': { success: 'true' },
  })) await t.test(name, async () => {
    mock({ ...valid(), ...changes });
    await assert.rejects(service.verify('token-value', 'login'), status(403));
  });
  await t.test('reused tokens are rejected by Google', async () => {
    mock(valid()); await service.verify('token-value', 'login');
    mock({ success: false, 'error-codes': ['timeout-or-duplicate'] });
    await assert.rejects(service.verify('token-value', 'login'), status(403));
  });
  await t.test('network failure, HTTP failure, malformed response, secret failure', async () => {
    global.fetch = async () => { throw new Error('network failure'); };
    await assert.rejects(service.verify('token-value', 'login'), status(503));
    for (const [payload, code] of [[{}, 500], [null, 200], [{ success: false, 'error-codes': ['invalid-input-secret'] }, 200]] as const) {
      mock(payload, code); await assert.rejects(service.verify('token-value', 'login'), status(503));
    }
    global.fetch = async () => new Response('invalid JSON');
    await assert.rejects(service.verify('token-value', 'login'), status(503));
  });
  await t.test('timeout aborts the pending verification', async () => {
    global.fetch = async (_url, options) => new Promise((_resolve, reject) => {
      options?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
    await assert.rejects(service.verify('token-value', 'login'), status(503));
  });
  await t.test('missing and invalid configuration fails closed', async () => {
    mock(valid());
    for (const score of ['NaN', '-1', '1.1', '']) {
      process.env.RECAPTCHA_MIN_SCORE = score;
      await assert.rejects(service.verify('token-value', 'login'), status(503));
    }
    process.env.RECAPTCHA_MIN_SCORE = '0.5';
    process.env.RECAPTCHA_ALLOWED_HOSTNAMES = '';
    await assert.rejects(service.verify('token-value', 'login'), status(503));
    process.env.RECAPTCHA_ALLOWED_HOSTNAMES = 'accounts.example.test';
    delete process.env.RECAPTCHA_SECRET_KEY;
    await assert.rejects(service.verify('token-value', 'login'), status(503));
  });
});

function context(handler: Function, body: Record<string, unknown>) {
  return { getHandler: () => handler, switchToHttp: () => ({
    getRequest: () => ({ body, headers: {}, socket: {}, ip: '127.0.0.1' }),
    getResponse: () => ({ setHeader() {} }),
  }) } as unknown as ExecutionContext;
}

void test('actual auth routes are guarded before handlers, with tokens removed from auth data', async () => {
  assert.ok(Reflect.getMetadata(GUARDS_METADATA, AuthController).includes(RecaptchaGuard));
  const expected = {
    login: 'login', createPasswordSession: 'login', completeDeviceAuth: 'login',
    sendEmailVerificationCode: 'register', verifyEmailVerificationCode: 'register',
    requestPasswordReset: 'forgot_password',
  };
  assert.deepEqual(RECAPTCHA_ACTIONS, expected);
  let calls = 0;
  const limits = { reserve: async () => ({ limited: false }) } as unknown as RuntimeLimitService;
  for (const [method, action] of Object.entries(expected)) {
    const handler = AuthController.prototype[method as keyof AuthController] as Function;
    assert.equal(typeof handler, 'function', method);
    const body = { recaptchaToken: 'token-value', email: 'alice@example.test', password: 'unchanged' };
    const guard = new RecaptchaGuard({ verify: async (token, expectedAction) => {
      calls++;
      assert.equal(token, 'token-value'); assert.equal(expectedAction, action);
      assert.equal('recaptchaToken' in body, false);
    } } as RecaptchaService, limits);
    assert.equal(await guard.canActivate(context(handler, body)), true);
    assert.deepEqual(body, { email: 'alice@example.test', password: 'unchanged' });
    const rejecting = new RecaptchaGuard({ verify: async () => { throw new HttpException('denied', 403); } } as unknown as RecaptchaService, limits);
    await assert.rejects(rejecting.canActivate(context(handler, {})), status(403));
  }
  assert.equal(calls, 6);
  const limited = new RecaptchaGuard({ verify: async () => { assert.fail('must rate limit before Google'); } } as unknown as RecaptchaService,
    { reserve: async () => ({ limited: true, retryAfterSeconds: 60 }) } as unknown as RuntimeLimitService);
  await assert.rejects(limited.canActivate(context(AuthController.prototype.login, { recaptchaToken: 'token-value' })), status(429));
  assert.equal(await limited.canActivate(context(AuthController.prototype.getSessionStatus, {})), true);
});
