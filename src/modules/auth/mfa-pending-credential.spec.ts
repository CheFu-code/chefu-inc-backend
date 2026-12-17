import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMfaCredential, sealMfaCredential } from './mfa-pending-credential';
import { MfaBackupCodeService } from './mfa-backup-code.service';

process.env.AUTH_SESSION_SECRET = 'test-only-mfa-proof-secret-at-least-32-characters';

void test('MFA recovery requires a signed, account-bound, unexpired primary challenge', () => {
  const credential = sealMfaCredential('provider-pending-credential', 'alice@example.test', 1000);
  assert.equal(openMfaCredential(credential, 'alice@example.test', true, 1001), 'provider-pending-credential');
  assert.throws(() => openMfaCredential(credential, 'bob@example.test', true, 1001));
  assert.throws(() => openMfaCredential(credential, 'alice@example.test', true, 1300));
  assert.throws(() => openMfaCredential(`${credential}.trailing`, 'alice@example.test', true, 1001));
  assert.throws(() => openMfaCredential('made-up-token-that-used-to-pass-the-length-check', 'alice@example.test', true));
  const parts = credential.split('.');
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  parts[1] = Buffer.from(JSON.stringify({ ...payload, email: 'bob@example.test' })).toString('base64url');
  assert.throws(() => openMfaCredential(parts.join('.'), 'bob@example.test', true, 1001));
  assert.equal(openMfaCredential('raw-legacy-provider-token', 'alice@example.test'), 'raw-legacy-provider-token', 'TOTP rollout retains provider verification');
});

void test('forged recovery challenges fail before rate counters, Firebase lookups or Firestore writes', async () => {
  const unavailable = () => assert.fail('no external access before challenge validation');
  const service = new MfaBackupCodeService({ auth: unavailable, db: unavailable } as any, { reserve: unavailable } as any, {} as any);
  await assert.rejects(service.consumeBackupCode({ email: 'alice@example.test', code: 'CHFU-ABCDEF-123456',
    mfaPendingCredential: 'an-arbitrary-string-long-enough-for-the-old-check' }), /Start sign-in again/);
});
