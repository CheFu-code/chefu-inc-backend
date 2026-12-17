import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Timestamp } from 'firebase-admin/firestore';
import { sealMfaCredential } from './mfa-pending-credential';
import { trustedDeviceFixture } from './trusted-device.testing';
import { MfaBackupCodeService } from './mfa-backup-code.service';
import { generateDeviceToken, parseDeviceToken, trustedDeviceCookieName, TRUSTED_DEVICE_TTL_MS } from './trusted-device-token';

void test('verified second factor registers only a hashed token and sets secure fixed-lifetime cookie', async () => {
  const f = trustedDeviceFixture();
  const id = await f.register();
  const record = f.records.get(`auth_trusted_devices/${id}`)!;
  const cookie = f.cookies.at(-1)!;
  assert.equal(record.version, 2);
  assert.equal(record.uid, 'alice');
  assert.equal(record.expiresAt.toMillis() - record.createdAt.toMillis(), TRUSTED_DEVICE_TTL_MS);
  assert.equal(cookie.options.httpOnly, true);
  assert.equal(cookie.options.sameSite, 'lax');
  assert.equal(cookie.options.path, '/');
  assert.equal(cookie.options.domain, undefined);
  assert.equal(record.browserName, 'Chrome');
  assert.equal(record.operatingSystem, 'Windows');
  assert.equal(record.deviceType, 'desktop');
  assert.equal(record.tokenHash.length, 64);
  assert.ok(!JSON.stringify(record).includes(cookie.value.split('.')[2]));
  assert.equal(await f.service.verify('alice', f.request), true);
  const list = await f.service.list('alice', f.request);
  assert.equal(list.devices[0].isCurrent, true);
  assert.ok(!JSON.stringify(list).includes(record.tokenHash));
});

void test('unverified, stale, wrong-account and future factor proofs cannot establish trust', async () => {
  const f = trustedDeviceFixture();
  for (const proof of [undefined, { uid: 'other', factor: 'totp', verifiedAt: Date.now() },
    { uid: 'alice', factor: 'signup', verifiedAt: Date.now() },
    { uid: 'alice', factor: 'totp', verifiedAt: Date.now() - 300001 },
    { uid: 'alice', factor: 'totp', verifiedAt: Date.now() + 60000 }]) {
    await assert.rejects(f.service.register('alice', proof as any, f.request, f.response));
  }
  f.user.multiFactor.enrolledFactors = [{}];
  await assert.rejects(f.register(), /authenticator/);
  assert.equal(f.records.size, 0);
});

void test('missing, tampered, unsigned, cross-account, expired and revoked tokens fail closed', async () => {
  for (const kind of ['missing', 'tampered', 'unsigned', 'account', 'expired', 'revoked', 'disabled', 'unverified', 'extended', 'factor']) {
    const f = trustedDeviceFixture(), id = await f.register();
    const data = f.records.get(`auth_trusted_devices/${id}`)!;
    if (kind === 'missing') delete f.request.cookies[trustedDeviceCookieName()];
    if (kind === 'tampered') f.request.cookies[trustedDeviceCookieName()] += 'x';
    if (kind === 'unsigned') f.request.cookies[trustedDeviceCookieName()] = 'a'.repeat(48);
    if (kind === 'expired') data.expiresAt = Timestamp.fromMillis(Date.now() - 1);
    if (kind === 'revoked') data.revokedAt = Timestamp.now();
    if (kind === 'extended') data.expiresAt = Timestamp.fromMillis(data.createdAt.toMillis() + TRUSTED_DEVICE_TTL_MS + 1);
    if (kind === 'disabled') f.user.disabled = true;
    if (kind === 'unverified') f.user.emailVerified = false;
    if (kind === 'factor') data.factor = 'signup';
    assert.equal(await f.service.verify(kind === 'account' ? 'other' : 'alice', f.request), false, kind);
  }
});

void test('rotation preserves identity and original expiration, and rejects replayed secrets', async () => {
  const f = trustedDeviceFixture(), id = await f.register();
  const record = f.records.get(`auth_trusted_devices/${id}`)!;
  const expiry = record.expiresAt.toMillis();
  const oldCookie = f.request.cookies[trustedDeviceCookieName()];
  assert.equal(await f.service.verify('alice', f.request, f.response), true);
  assert.notEqual(f.request.cookies[trustedDeviceCookieName()], oldCookie);
  assert.equal(parseDeviceToken(f.request.cookies[trustedDeviceCookieName()])?.id, id);
  assert.equal(f.records.get(`auth_trusted_devices/${id}`)!.expiresAt.toMillis(), expiry);
  assert.equal(f.cookies.at(-1)!.options.expires.getTime(), expiry);
  const oldRequest = { ...f.request, cookies: { [trustedDeviceCookieName()]: oldCookie } };
  assert.equal(await f.service.verify('alice', oldRequest as any, f.response), false);
  assert.equal(await f.service.verify('alice', f.request), true);
});

void test('concurrent rotations have a single winner and never clear the winner cookie', async () => {
  const f = trustedDeviceFixture(); await f.register();
  const requests = Array.from({ length: 6 }, () => ({ ...f.request, cookies: { ...f.request.cookies } }));
  const before = f.cookies.length;
  const results = await Promise.all(requests.map(request => f.service.verify('alice', request as any, f.response)));
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal(f.cookies.length, before + 1);
  assert.equal(await f.service.verify('alice', requests[results.indexOf(true)] as any), true);
});

void test('individual and all-device revocation enforce ownership and defeat rotation', async () => {
  const f = trustedDeviceFixture(), first = await f.register(), second = await f.register();
  await assert.rejects(f.service.revoke('bob', first));
  await assert.rejects(f.service.revoke('alice', '../bad'));
  assert.equal(await f.service.revoke('alice', first), 1);
  assert.equal((await f.service.list('alice', f.request)).devices.length, 1);
  await Promise.all([f.service.verify('alice', f.request, f.response), f.service.revoke('alice', undefined, true)]);
  assert.equal(await f.service.verify('alice', f.request), false);
  assert.ok(f.records.get(`auth_trusted_devices/${second}`)?.revokedAt);
  assert.equal((await f.service.list('alice', f.request)).devices.length, 0);
  await f.register();
  assert.equal(await f.service.verify('alice', f.request), true, 'fresh MFA may trust again');
});

void test('password resets invalidate trust while a known session-only logout preserves it', async () => {
  const f = trustedDeviceFixture(); await f.register();
  await f.auth.revokeRefreshTokens();
  f.records.set('auth_trusted_device_state/alice', { sessionOnlyValidAfterMs: Date.parse(f.user.tokensValidAfterTime) });
  assert.equal(await f.service.verify('alice', f.request), true);
  await f.auth.revokeRefreshTokens();
  assert.equal(await f.service.verify('alice', f.request), false);
  await f.service.revokeForCredentialChange('alice');
  assert.ok([...f.records.values()].some(data => data.revokedAt));
});

void test('production uses a host-only Secure HttpOnly cookie; old signing keys invalidate tokens', async t => {
  const before = process.env.NODE_ENV;
  t.after(() => { if (before === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = before; });
  process.env.NODE_ENV = 'production';
  const f = trustedDeviceFixture(); await f.register();
  const cookie = f.cookies.at(-1)!;
  assert.equal(cookie.name, '__Host-chefu_trusted_device');
  assert.equal(cookie.options.secure, true);
  assert.equal(cookie.options.domain, undefined);
  const generated = generateDeviceToken();
  process.env.AUTH_SESSION_SECRET = 'different-test-signing-key-32-characters';
  assert.equal(parseDeviceToken(generated.cookie), null);
});

void test('cleanup removes expired documents without relying on TTL for authorization', async () => {
  const f = trustedDeviceFixture(), id = await f.register();
  f.records.get(`auth_trusted_devices/${id}`)!.expiresAt = Timestamp.fromMillis(Date.now() - 1);
  assert.equal(await f.service.verify('alice', f.request), false);
  assert.equal(await f.service.cleanupExpired(), 1);
  assert.equal(f.records.has(`auth_trusted_devices/${id}`), false);
});

void test('the absolute deadline is measured from MFA verification and stays expired after 90 days', async t => {
  const f = trustedDeviceFixture();
  const verifiedAt = Date.now() - 60_000;
  await f.service.register('alice', { uid: 'alice', factor: 'email_otp', verifiedAt }, f.request, f.response);
  f.request.cookies[trustedDeviceCookieName()] = f.cookies.at(-1)!.value;
  const record = [...f.records.values()][0];
  assert.equal(record.expiresAt.toMillis(), verifiedAt + TRUSTED_DEVICE_TTL_MS);
  t.mock.method(Date, 'now', () => verifiedAt + TRUSTED_DEVICE_TTL_MS + 1);
  assert.equal(await f.service.verify('alice', f.request, f.response), false);
});

void test('enabling stronger MFA invalidates email-based trust immediately', async () => {
  const f = trustedDeviceFixture(); await f.register();
  f.user.multiFactor.enrolledFactors = [{}];
  assert.equal(await f.service.verify('alice', f.request), false);
});

void test('account recovery revokes every trusted browser before issuing recovery authentication', async () => {
  const f = trustedDeviceFixture(); await f.register();
  f.user.multiFactor.enrolledFactors = [{}];
  const { createHash } = await import('node:crypto');
  const code = 'CHFU-ABCDEF-123456';
  f.records.set('users/alice@example.test', { mfaBackupCodes: { codes: [{
    hash: createHash('sha256').update(`alice:${code.replaceAll('-', '')}`).digest('hex'), usedAt: null,
  }], remaining: 1 } });
  const recovery = Object.create(MfaBackupCodeService.prototype) as any;
  Object.assign(recovery, { firebaseAdmin: f.firebase, runtimeLimits: { reserve: async () => ({ limited: false }) },
    securityEvents: { recordAccountActivity: async () => {} }, logger: { warn() {}, error() {} } });
  const result = await recovery.consumeBackupCode({ email: f.user.email, code, mfaPendingCredential: sealMfaCredential('existing-primary-challenge-credential', f.user.email) });
  assert.deepEqual(result, { customToken: 'custom-token' });
  assert.equal(await f.service.verify('alice', f.request), false);
});
