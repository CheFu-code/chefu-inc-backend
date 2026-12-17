import 'reflect-metadata';
process.env.AUTH_SESSION_SECRET = 'test-only-auth-mfa-signing-secret-32-characters';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { Timestamp } from 'firebase-admin/firestore';
import { AuthSessionRoutes } from './auth-session.routes';
import { OAuthService } from './oauth.service';
import { AuthOnboardingRoutes } from './auth-onboarding.routes';
import { AuthControllerBase } from './auth.controller.base';
import { ResendService } from '../email/resend.service';
import { afterSuccessfulAuthResponse, authStage, shouldRefreshDetectedCountry } from './auth-performance';
import { phoneContact } from './phone-contact';

const logger = { log() {}, warn() {}, error() {} };
const request: any = { ip: '127.0.0.1', headers: {}, cookies: {}, socket: {} };

void test('session reuse validates the cookie and returns its contact profile without writes', async () => {
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  const calls: unknown[][] = [];
  let decoded: any = { uid: 'uid', email: 'alice@example.test', email_verified: true };
  Object.assign(controller, {
    firebaseAdmin: { auth: () => ({ verifySessionCookie: async (...args: unknown[]) => {
      calls.push(args);
      if (decoded instanceof Error) throw decoded;
      return decoded;
    } }) },
    resolveSessionAppId: () => 'root',
    getUserProfile: async () => ({ apps: {} }),
  });
  const res = response();
  const check = (cookie?: string) => controller.getSessionStatus('root', { cookies: { __session: cookie } }, res);
  assert.deepEqual(await check(), { authenticated: false });
  assert.equal(calls.length, 0);
  assert.deepEqual(await check('signed-cookie'), { authenticated: true, ...phoneContact({}) });
  assert.deepEqual(calls, [['signed-cookie', true]]);
  assert.equal(res.getHeader('Cache-Control'), 'private, no-store');
  assert.equal(res.cookies.length, 0, 'reuse never renews cookies');
  for (const invalid of [new Error('revoked'), new Error('expired'), { ...decoded, email_verified: false }, { uid: 'uid', email_verified: true }]) {
    decoded = invalid;
    assert.deepEqual(await check('invalid-cookie'), { authenticated: false });
  }
});

void test('session reuse checks current admin roles without trusting session metadata', async () => {
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  let roles = ['user'];
  Object.assign(controller, {
    firebaseAdmin: { auth: () => ({ verifySessionCookie: async () => ({ uid: 'uid', email: 'alice@example.test', email_verified: true }) }) },
    resolveSessionAppId: (app: string) => app,
    getUserProfile: async () => ({ roles, apps: {} }),
  });
  const req = { cookies: { __session: 'cookie', __session_meta: 'forged-admin' } };
  assert.deepEqual(await controller.getSessionStatus('admin', req, response()), { authenticated: false });
  roles = ['admin'];
  assert.deepEqual(await controller.getSessionStatus('admin', req, response()), { authenticated: true, ...phoneContact({}) });
});

void test('OAuth authorization with a saved phone contact issues the registered PKCE code without a phone gate', async () => {
  const service: any = Object.create(OAuthService.prototype);
  const codes: any[] = [];
  let revoked = false;
  const client = { id: 'liftwise-mobile', appId: 'liftwise', scopes: ['openid', 'profile'], redirectUris: ['liftwise://sso-callback', 'https://myaccount.chefu.co.za/app/liftwise/sso-callback'] };
  Object.assign(service, {
    logger, issuer: 'https://api.chefu.co.za', accountUrl: 'https://myaccount.chefu.co.za', authorizationCodeTtlMs: 60_000,
    appsService: { resolveOauthClient: (id: string) => id === client.id ? client : null },
    firebaseAdmin: {
      auth: () => ({ verifySessionCookie: async (cookie: string, checkRevoked: boolean) => {
        assert.equal(cookie, 'real-session'); assert.equal(checkRevoked, true);
        if (revoked) throw new Error('revoked');
        return { uid: 'uid', email: 'alice@example.test', email_verified: true, auth_time: 123 };
      } }),
      db: () => ({ collection: () => ({ doc: () => ({ get: async () => ({ data: () => ({ phone: '+27821234567' }) }), set: async (data: unknown) => { codes.push(data); } }) }) }),
    },
  });
  const params = { client_id: client.id, redirect_uri: client.redirectUris[0], response_type: 'code', code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', scope: 'openid profile', state: 'state-that-is-long-enough', nonce: 'nonce-that-is-long-enough' };
  const req = { ...request, cookies: { __session: 'real-session' } };
  const destination = new URL((await service.authorize(params, req)).redirectTo);
  assert.equal(destination.searchParams.get('state'), params.state);
  assert.ok(destination.searchParams.get('code'));
  assert.equal(codes[0].codeChallenge, params.code_challenge);
  assert.equal(codes[0].uid, 'uid');
  await assert.rejects(service.authorize({ ...params, redirect_uri: 'https://evil.example' }, req));
  await assert.rejects(service.authorize({ ...params, code_challenge_method: 'plain' }, req));
  revoked = true;
  const expired = new URL((await service.authorize(params, req)).redirectTo);
  assert.equal(expired.origin, 'https://myaccount.chefu.co.za');
  assert.equal(expired.pathname, '/login');
  assert.equal(codes.length, 1, 'invalid requests and revoked sessions issue no codes');
});

function response() {
  const headers = new Map<string, unknown>();
  const cookies: unknown[] = [];
  return Object.assign(new EventEmitter(), {
    statusCode: 200, destroyed: false, headersSent: false, cookies,
    setHeader: (name: string, value: unknown) => headers.set(name, value),
    getHeader: (name: string) => headers.get(name),
    cookie: (...args: unknown[]) => cookies.push(args), clearCookie() {},
  }) as any;
}

void test('browser password sessions skip custom tokens; legacy login retains its response and rate limit', async t => {
  const originalKey = process.env.FIREBASE_WEB_API_KEY;
  process.env.FIREBASE_WEB_API_KEY = 'test-key';
  t.after(() => {
    if (originalKey === undefined) delete process.env.FIREBASE_WEB_API_KEY;
    else process.env.FIREBASE_WEB_API_KEY = originalKey;
  });
  let customTokens = 0;
  let rateLimits = 0;
  let sessions = 0;
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  Object.assign(controller, {
    logger,
    enforceAuthRateLimit: async () => { rateLimits++; },
    inspectPasswordForBreach: async () => {},
    firebaseAdmin: { auth: () => ({ createCustomToken: async () => { customTokens++; return 'custom'; } }) },
    createSession: async (...args: any[]) => { sessions++; assert.equal(args[0], 'Bearer id'); return { ok: true }; },
  });
  let upstream: any = { idToken: 'id', localId: 'uid', refreshToken: 'refresh', expiresIn: '3600' };
  let ok = true;
  t.mock.method(globalThis, 'fetch', async () => ({ ok, json: async () => upstream }));
  const credentials = { email: 'alice@example.test', password: 'test-password' };
  assert.deepEqual(await controller.createPasswordSession(credentials, 'root', request, response()), { ok: true });
  assert.equal(customTokens, 0);
  const legacy = await controller.login(credentials, request);
  assert.equal(legacy.customToken, 'custom');
  assert.equal(legacy.idToken, 'id');
  assert.equal(legacy.refreshToken, 'refresh');
  assert.equal(customTokens, 1);
  assert.equal(rateLimits, 2);

  for (const successfulResponse of [false, true]) {
    ok = successfulResponse;
    upstream = { mfaPendingCredential: 'pending', mfaInfo: [{ mfaEnrollmentId: 'totp', totpInfo: {} }] };
    await assert.rejects(controller.createPasswordSession(credentials, 'root', request, response()), (error: any) => {
      assert.equal(error.getStatus(), 409);
      assert.equal(error.getResponse().mfaRequired, true);
      return true;
    });
  }
  ok = false;
  upstream = { error: { message: 'INVALID_LOGIN_CREDENTIALS' } };
  await assert.rejects(controller.createPasswordSession(credentials, 'root', request, response()), (error: any) => error.getStatus() === 401);
  assert.equal(sessions, 1, 'failures never reach session creation');
  assert.equal(customTokens, 1);
  assert.equal(rateLimits, 5, 'all attempts still enforce rate limits');
});

function sessionSetup(app = 'root') {
  const events: string[] = [];
  const decoded: any = { uid: 'uid', email: 'alice@example.test', email_verified: true, auth_time: Math.floor(Date.now() / 1000) };
  const auth = {
    verifyIdToken: async (_token: string, revoked: boolean) => { assert.equal(revoked, true); events.push('verify'); return decoded; },
    createSessionCookie: async () => { events.push('cookie'); return 'session'; },
  };
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  Object.assign(controller, {
    logger,
    firebaseAdmin: { auth: () => auth, projectId: () => 'test-project' },
    resolveSessionAppId: () => app,
    ensureUserProfile: async () => { events.push('sync'); },
    consumeSignupSignInAlertSuppression: async () => false,
    isTrustedAuthDevice: async () => false,
    getUserProfile: async () => { events.push('profile'); return { apps: {}, roles: ['user'], fullname: 'Alice', securityEmailsEnabled: false }; },
    sessionSigner: { sign: () => 'signed-meta' },
  });
  const res = response();
  return { controller, auth, decoded, events, res, signIn: () => controller.createSession('Bearer test-id', app, request, res) };
}

void test('sessions check app access before persistence and load fresh metadata after synchronization', async () => {
  const state = sessionSetup();
  assert.equal((await state.signIn()).ok, true);
  assert.deepEqual(state.events, ['verify', 'profile', 'cookie', 'sync', 'profile']);
  assert.equal(state.res.cookies.length, 2);
});

void test('admin access still checks current roles before creating a session or writing profiles', async () => {
  const state = sessionSetup('admin');
  await assert.rejects(state.signIn(), (error: any) => error.getStatus() === 403);
  assert.deepEqual(state.events, ['verify', 'profile']);
  assert.ok(state.res.cookies.length > 0, 'existing sessions are explicitly cleared');
  assert.ok(state.res.cookies.every((cookie: any[]) => cookie[1] === '' && cookie[2].maxAge === 0));
});

void test('valid admins retain both role checks and the final fresh metadata read', async () => {
  const state = sessionSetup('admin');
  state.controller.getUserProfile = async () => { state.events.push('profile'); return { apps: {}, roles: ['admin'] }; };
  await state.signIn();
  assert.deepEqual(state.events, ['verify', 'profile', 'cookie', 'sync', 'profile']);
});

void test('revoked, unverified, old-auth and failed profile writes never issue browser cookies', async () => {
  for (const failure of ['revoked', 'unverified', 'old-auth', 'profile']) {
    const state = sessionSetup();
    if (failure === 'revoked') state.auth.verifyIdToken = async () => { throw new Error('revoked'); };
    if (failure === 'unverified') state.decoded.email_verified = false;
    if (failure === 'old-auth') state.decoded.auth_time = 1;
    if (failure === 'profile') state.controller.ensureUserProfile = async () => { throw new Error('write failed'); };
    await assert.rejects(state.signIn());
    assert.equal(state.res.cookies.length, 0, failure);
    if (failure !== 'profile') assert.ok(!state.events.includes('cookie'), failure);
  }
});

void test('profile synchronization commits two merge writes atomically and awaits security activity', async () => {
  for (const fail of [false, true]) {
    const events: string[] = [];
    const writes: any[] = [];
    const appRef = { id: 'root', get: async () => ({ exists: false, data: () => undefined }) };
    const userRef = { id: 'alice@example.test', get: async () => ({ data: () => ({ createdAt: Timestamp.now(), roles: ['user'], fullname: 'Alice' }) }), collection: () => ({ doc: () => appRef }) };
    const controller: any = Object.create(AuthControllerBase.prototype);
    Object.assign(controller, {
      logger,
      firebaseAdmin: { db: () => ({
        collection: () => ({ doc: () => userRef }),
        batch: () => ({ set: (...args: any[]) => writes.push(args), commit: async () => { events.push('commit'); if (fail) throw new Error('unavailable'); } }),
      }) },
      securityEvents: { recordAccountActivity: async () => { events.push('activity'); } },
    });
    const task = controller.ensureUserProfile({ uid: 'uid', email: 'alice@example.test' }, 'root');
    if (fail) await assert.rejects(task, /unavailable/);
    else await task;
    assert.equal(writes.length, 2, 'same two billable writes');
    assert.deepEqual(writes.map(write => write[2]), [{ merge: true }, { merge: true }]);
    assert.deepEqual(writes.map(write => write[0]), [userRef, appRef]);
    assert.deepEqual(events, fail ? ['commit'] : ['commit', 'activity']);
  }
});

void test('informational welcome email waits for a successful response; aborts and errors do not send it', async () => {
  for (const outcome of ['success', 'error', 'closed', 'destroyed']) {
    const res = response();
    let sent = 0;
    if (outcome === 'error') res.statusCode = 500;
    if (outcome === 'destroyed') res.destroyed = true;
    afterSuccessfulAuthResponse(res, async () => { sent++; }, () => assert.fail('unexpected failure'));
    await Promise.resolve();
    assert.equal(sent, 0);
    if (outcome === 'closed') res.emit('close');
    res.emit('finish');
    res.emit('finish');
    await Promise.resolve();
    assert.equal(sent, outcome === 'success' ? 1 : 0);
    assert.equal(res.listenerCount('finish'), 0);
    assert.equal(res.listenerCount('close'), 0);
  }
  const res = response();
  const failure = new Error('email unavailable');
  let reported: unknown;
  afterSuccessfulAuthResponse(res, async () => { throw failure; }, error => { reported = error; });
  res.emit('finish');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reported, failure);
});

void test('timings preserve results and failures, exposing only stage names and durations', async () => {
  const res = response();
  assert.equal(await authStage(res, 'password', async () => 42), 42);
  await assert.rejects(authStage(res, 'verify_token', async () => { throw new Error('private detail'); }), /private detail/);
  assert.match(res.getHeader('Server-Timing'), /^password;dur=\d+\.\d, verify_token;dur=\d+\.\d$/);
});

void test('welcome email uses a bounded request and a hashed per-account idempotency key without retries', async t => {
  const service: any = new ResendService();
  service.getApiKey = () => 'test-key';
  service.logger = logger;
  let calls = 0;
  let upstreamOk = true;
  t.mock.method(globalThis, 'fetch', async (_url: unknown, options: any) => {
    calls++;
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.signal.aborted, false);
    assert.equal(options.headers['Idempotency-Key'], `signup-welcome/${createHash('sha256').update('uid').digest('hex')}`);
    assert.deepEqual(JSON.parse(options.body).to, ['alice@example.test']);
    return { ok: upstreamOk, status: 503, text: async () => 'unavailable' };
  });
  const data = { userId: 'uid', email: 'alice@example.test', appName: 'LiftWise' };
  await service.sendSignupWelcomeEmail(data);
  upstreamOk = false;
  await assert.rejects(service.sendSignupWelcomeEmail(data), /503/);
  assert.equal(calls, 2, 'one request per call, no retry loop');
});

void test('signup stops reminders after verification and finishes session setup before scheduling welcome', async () => {
  const metadata = { registrationSource: 'web', registrationVersion: '0.1.0', deviceType: 'mobile', preferredLanguage: 'en', timezone: 'Africa/Johannesburg' };
  const events: string[] = [];
  const challenge: any = { codeHash: createHash('sha256').update('123456').digest('hex'), expiresAt: Timestamp.fromMillis(Date.now() + 60_000) };
  const db = {
    collection: () => ({ doc: () => ({
      set: async () => { events.push('suppression'); },
      delete: async () => { events.push('stop-reminders'); },
    }) }),
    runTransaction: async (fn: any) => fn({
      get: async () => ({ exists: true, data: () => challenge, get: (key: string) => challenge[key] }),
      update: (_ref: unknown, data: any) => { Object.assign(challenge, data); events.push('claim'); },
      delete: () => { events.push('cleanup'); },
    }),
  };
  const controller: any = Object.create(AuthOnboardingRoutes.prototype);
  Object.assign(controller, {
    logger,
    resolveSessionAppId: () => 'root', enforceAuthRateLimit: async () => { events.push('rate-limit'); },
    firebaseAdmin: { db: () => db, auth: () => ({
      getUserByEmail: async () => { throw { code: 'auth/user-not-found' }; },
      createUser: async (data: any) => { assert.equal(data.emailVerified, true); events.push('user'); return { uid: 'uid' }; },
      createCustomToken: async () => 'custom',
    }) },
    exchangeCustomTokenForIdToken: async () => 'id',
    createSession: async (...args: any[]) => { assert.equal(args[5], true); assert.deepEqual(args[6], { ...metadata, registrationAppId: 'root', registrationPlatform: 'unknown' }); events.push('session'); },
    recordAccountSecurityActivity: async () => { events.push('audit'); },
    resendService: { sendSignupWelcomeEmail: async () => { events.push('welcome'); } },
  });
  const res = response();
  const result = await controller.verifyEmailVerificationCode({ email: 'alice@example.test', code: '123456', password: 'test-password', displayName: 'Alice', metadata }, 'root', request, res);
  assert.equal(result.success, true);
  assert.deepEqual(events, ['rate-limit', 'claim', 'user', 'stop-reminders', 'suppression', 'session', 'cleanup', 'audit']);
  res.emit('finish');
  await Promise.resolve();
  assert.equal(events.at(-1), 'welcome');
});

void test('country updates only on a location change or after one day', () => {
  const now = Date.parse('2026-10-31T00:00:00Z');
  assert.equal(shouldRefreshDetectedCountry(null, null, null, now), false);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'ZA', new Date(now - 1000).toISOString(), now), false);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'ZA', new Date(now - 86400001).toISOString(), now), true);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'GB', new Date(now - 1000).toISOString(), now), true);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'ZA', null, now), true);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'ZA', 'invalid-date', now), true);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'ZA', new Date(now + 1000).toISOString(), now), false);
  assert.equal(shouldRefreshDetectedCountry('ZA', 'ZA', new Date(now + 86400000).toISOString(), now), true);
});

void test('/auth/me skips Firebase Auth lookup when the profile already has a phone', async () => {
  let lookups = 0;
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  Object.assign(controller, {
    getUserProfile: async () => ({
      phone: '+27111111111', fullname: 'Alice',
      detectedCountryCode: 'ZA', detectedCountryUpdatedAt: new Date().toISOString(),
    }),
    firebaseAdmin: { auth: () => ({ getUser: async () => { lookups++; throw new Error('unexpected lookup'); } }) },
    getDetectedCountry: () => null,
  });
  const req = { user: { uid: 'uid', email: 'alice@example.test', roles: ['user'] } };
  const result = await controller.getCurrentUser(req, response());
  assert.equal(result.profile.phone, '+27111111111');
  assert.equal(result.user.uid, 'uid');
  assert.equal(lookups, 0);
});

void test('/auth/me never resurrects a removed phone from Firebase Authentication', async () => {
  const writes: unknown[] = [];
  let lookups = 0;
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  Object.assign(controller, {
    getUserProfile: async () => ({
      phone: '', fullname: 'Alice',
      detectedCountryCode: 'ZA', detectedCountryUpdatedAt: new Date().toISOString(),
    }),
    firebaseAdmin: {
      auth: () => ({ getUser: async () => { lookups++; return { phoneNumber: '+27123456789' }; } }),
      db: () => ({ collection: () => ({ doc: () => ({ set: async (value: unknown) => { writes.push(value); } }) }) }),
    },
    getDetectedCountry: () => null,
  });
  const req = { user: { uid: 'uid', email: 'alice@example.test', roles: ['user'] } };
  const result = await controller.getCurrentUser(req, response());
  assert.equal(lookups, 0);
  assert.equal(result.profile.phone, '');
  assert.deepEqual(writes, []);
});

void test('/auth/me skips redundant writes but updates changed country using the existing read', async () => {
  const writes: string[] = [];
  const profile = { phone: '+27111111111', fullname: 'Alice', detectedCountryCode: 'ZA', detectedCountrySource: 'cloudflare', detectedCountryUpdatedAt: new Date().toISOString() };
  const controller: any = Object.create(AuthSessionRoutes.prototype);
  Object.assign(controller, {
    getUserProfile: async () => ({ ...profile }),
    firebaseAdmin: { auth: () => ({ getUser: async () => ({ phoneNumber: '+27111111111' }) }) },
    getDetectedCountry: () => ({ code: 'ZA', source: 'cloudflare' }),
    recordServerDetectedCountry: async () => { writes.push('country'); return true; },
  });
  const req = { user: { uid: 'uid', email: 'alice@example.test', roles: ['user'] } };
  const unchanged = await controller.getCurrentUser(req, response());
  assert.equal(unchanged.profile.detectedCountryCode, 'ZA');
  assert.deepEqual(writes, []);
  controller.getDetectedCountry = () => ({ code: 'GB', source: 'cloudflare' });
  const changed = await controller.getCurrentUser(req, response());
  assert.deepEqual(writes, ['country']);
  assert.equal(changed.profile.detectedCountryCode, 'GB');
});

void test('trusted-device verification overlaps only the final profile read, never the required profile sync', async () => {
  const state = sessionSetup();
  let completeTrust!: (value: boolean) => void;
  let trustStarted = false;
  state.controller.isTrustedAuthDevice = async () => {
    trustStarted = true;
    return new Promise(resolve => { completeTrust = resolve; });
  };
  const pending = state.signIn();
  for (let i = 0; i < 8 && !trustStarted; i += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(trustStarted, true);
  assert.deepEqual(state.events, ['verify', 'profile', 'cookie', 'sync', 'profile']);
  assert.equal(state.res.cookies.length, 0, 'cookies must not be sent before trust is verified');
  completeTrust(false);
  await pending;
  assert.equal(state.res.cookies.length, 2);
});

void test('password and passkey session completion returns the saved contact from the existing profile load', async () => {
  const state = sessionSetup();
  let reads = 0;
  state.controller.getUserProfile = async () => {
    reads++; return { apps: {}, roles: ['user'], fullname: 'Alice', securityEmailsEnabled: false, phone: '+27821234567' };
  };
  const result = await state.signIn();
  assert.equal(result.phone, '+27821234567');
  assert.equal(reads, 2, 'the existing access check and final metadata read');
});
