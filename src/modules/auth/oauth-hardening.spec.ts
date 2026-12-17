import 'reflect-metadata';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { OAuthService } from './oauth.service';
import { oauthMemory } from './oauth-memory.testing';
import { revokeOAuthRefreshTokens } from './oauth-revocation';
import { parseOAuthJwt } from './oauth-input';
import { assertOAuthSigningKey } from './oauth-signing-key';
import { SecurityEventsService } from './security-events.service';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const request: any = { method: 'POST', path: '/oauth/token', headers: {}, ip: '127.0.0.1' };
const client = { id: 'cloudence-mobile', appId: 'cloudence', scopes: ['openid'], redirectUris: ['cloudence://sso-callback'] };
function refreshFixture() {
  const raw = 'original-refresh-token';
  const memory = oauthMemory({ [`oauth_refresh_tokens/${hash(raw)}`]: {
    appId: 'cloudence', clientId: client.id, uid: 'alice', email: 'alice@example.test',
    familyId: 'family', generation: 0, roles: ['user'], scopes: ['openid'], expiresAt: Date.now() + 60_000,
    usedAt: null, revokedAt: null, tokenHash: hash(raw),
  } });
  const service: any = Object.create(OAuthService.prototype);
  let nonce = 0, minted = 0;
  Object.assign(service, {
    firebaseAdmin: { db: () => memory.db }, issueRefreshTokens: true, persistentMobileClientIds: new Set(),
    appsService: { resolveOauthClient: async () => client, isConfidentialClient: async () => false },
    logger: { warn: () => {} }, dpopRequired: false, issuer: 'https://api.chefu.co.za', tokenTtlSeconds: 300,
    refreshTokenTtlMs: 60_000, randomToken: () => `next-token-${++nonce}`,
    signJwt: () => { minted++; return 'access-token'; },
  });
  return { ...memory, service, raw, minted: () => minted,
    refresh: (token = raw) => service.token({ grant_type: 'refresh_token', client_id: client.id, refresh_token: token }, request) };
}

void test('rotation preserves its existing two reads/two writes; replay commits revocation before rejecting', async () => {
  const f = refreshFixture();
  const rotated = await f.refresh();
  assert.deepEqual(f.stats, { reads: 2, writes: 2 });
  const child = `oauth_refresh_tokens/${hash(rotated.refresh_token)}`;
  await assert.rejects(f.refresh(), /reuse detected/);
  assert.equal(f.minted(), 1, 'replay must never mint access or refresh credentials');
  assert.ok(f.rows.get(child)?.revokedAt, 'the live replacement was committed as revoked');
  assert.equal(f.stats.writes, 3, 'only the live leaf is updated');
  await assert.rejects(f.refresh(rotated.refresh_token), /no longer valid/);
  await assert.rejects(f.refresh(), /reuse detected/);
  assert.equal(f.stats.writes, 3, 'repeated replay does not rewrite revoked records');
});

void test('two concurrent refreshes cannot both succeed; replay invalidates the winning replacement', async () => {
  const f = refreshFixture();
  const outcomes = await Promise.allSettled([f.refresh(), f.refresh()]);
  assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length, 1);
  const winner = outcomes.find(outcome => outcome.status === 'fulfilled') as PromiseFulfilledResult<any>;
  await assert.rejects(f.refresh(winner.value.refresh_token), /no longer valid/);
});

void test('revocation batches cover many devices and leave other accounts/apps and rotated ancestors untouched', async () => {
  const rows: Record<string, Record<string, unknown>> = {};
  for (let i = 0; i < 405; i++) rows[`oauth_refresh_tokens/${i}`] = { uid: 'alice', appId: 'cloudence', usedAt: null, revokedAt: null };
  rows['oauth_refresh_tokens/bob'] = { uid: 'bob', appId: 'cloudence', usedAt: null, revokedAt: null };
  rows['oauth_refresh_tokens/other-app'] = { uid: 'alice', appId: 'liftwise', usedAt: null, revokedAt: null };
  rows['oauth_refresh_tokens/used'] = { uid: 'alice', appId: 'cloudence', usedAt: 1, revokedAt: null };
  const f = oauthMemory(rows);
  await revokeOAuthRefreshTokens({ db: () => f.db } as any, { uid: 'alice', appId: 'cloudence', reason: 'test' });
  assert.equal(f.stats.writes, 405);
  for (let i = 0; i < 405; i++) assert.ok(f.rows.get(`oauth_refresh_tokens/${i}`)?.revokedAt);
  for (const id of ['bob', 'other-app', 'used']) assert.equal(f.rows.get(`oauth_refresh_tokens/${id}`)?.revokedAt, null);
});

void test('malformed or duplicate OAuth parameters fail before client registry/database access', async () => {
  const service: any = Object.create(OAuthService.prototype);
  service.appsService = { resolveOauthClient: () => assert.fail('no registry I/O') };
  for (const body of [null, [], { grant_type: ['refresh_token'] }, { code: {} }, { code: 'x'.repeat(16_385) }]) {
    await assert.rejects(service.token(body, request), (error: any) => error.getStatus() === 400);
  }
  await assert.rejects(service.authorize({ response_type: 'code', state: ['first', 'second'] }, request));
});

void test('interactive prompts cannot silently reuse a cookie; none cannot open an interactive login', async () => {
  const f = refreshFixture();
  const params = { client_id: client.id, redirect_uri: client.redirectUris[0], response_type: 'code',
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 's'.repeat(32), nonce: 'n'.repeat(32) };
  f.service.accountUrl = 'https://myaccount.chefu.co.za';
  f.service.getSessionUser = () => assert.fail('interactive prompt must not silently reuse a cookie');
  for (const prompt of ['login', 'select_account']) {
    const url = new URL((await f.service.authorize({ ...params, prompt }, request)).redirectTo);
    assert.equal(url.searchParams.get('prompt'), prompt);
    assert.equal(new URL(url.searchParams.get('returnTo')!).searchParams.get('prompt'), null, 'no prompt redirect loop');
  }
  f.service.getSessionUser = async () => null;
  await assert.rejects(f.service.authorize({ ...params, prompt: 'none' }, request), (error: any) => error.getResponse().error === 'login_required');
});

void test('JWT parser rejects malformed/nonobject/critical/oversized input; signing keys fail closed', () => {
  const jwt = (header: unknown, payload: unknown) => `${Buffer.from(JSON.stringify(header)).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.c2ln`;
  assert.deepEqual(parseOAuthJwt(jwt({ alg: 'RS256' }, { sub: 'alice' })).payload, { sub: 'alice' });
  for (const token of [jwt(null, {}), jwt({}, []), jwt({ crit: ['unknown'] }, {}), jwt({ b64: false }, {}), 'x'.repeat(16_385), 'a.b.c.extra']) {
    assert.throws(() => parseOAuthJwt(token), /Malformed/);
  }
  assert.throws(() => assertOAuthSigningKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey));
  assert.throws(() => assertOAuthSigningKey(generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey));
  assert.doesNotThrow(() => assertOAuthSigningKey(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey));
});

void test('code exchange checks revocation/app boundaries using its existing single profile read', async () => {
  const service: any = Object.create(OAuthService.prototype);
  let reads = 0;
  let profile: any = { roles: ['user'], apps: { cloudence: { enabled: false } } };
  service.firebaseAdmin = { db: () => ({ collection: () => ({ doc: () => ({ get: async () => { reads++; return { data: () => profile }; } }) }) }) };
  await assert.rejects(service.getUserRoles('alice@example.test', 'cloudence', 200), /suspended/);
  profile = { roles: ['user'], oauthRevokedAfter: 100 };
  await assert.rejects(service.getUserRoles('alice@example.test', 'cloudence', 100), /Sign in again/);
  assert.deepEqual(await service.getUserRoles('alice@example.test', 'cloudence', 101), ['user']);
  assert.equal(reads, 3, 'one existing read per attempt');
});

void test('access-token app revocation uses the existing subject lookup and does not revoke unrelated apps', async () => {
  let reads = 0;
  const service = new SecurityEventsService({ db: () => ({ collection: () => ({ doc: () => ({ get: async () => {
    reads++; return { exists: true, data: () => ({ appRevokedAfter: { cloudence: 100 } }) };
  } }) }) }) } as any);
  await assert.rejects(service.assertTokenNotRevoked({ sub: 'alice', app: 'cloudence', iat: 90 }));
  await service.assertTokenNotRevoked({ sub: 'alice', app: 'liftwise', iat: 90 });
  await service.assertTokenNotRevoked({ sub: 'alice', app: 'cloudence', iat: 101 });
  await assert.rejects(service.assertTokenNotRevoked({ sub: 'alice', app: 'cloudence', iat: 200, auth_time: 90 }),
    /revoked/, 'a refresh after revocation must not revive an old authentication');
  await assert.rejects(service.assertTokenNotRevoked({ sub: 'alice', app: 'cloudence', iat: 200, auth_time: 0 }));
  assert.equal(reads, 5);
});

void test('global revocation commits account/code boundaries and invalidates live refresh tokens before completion', async () => {
  const f = refreshFixture();
  const service = new SecurityEventsService({ db: () => f.db } as any);
  const result = await service.publishSubjectRevocation({ uid: 'alice', email: 'alice@example.test', reason: 'admin_role_changed' });
  assert.equal(result.subject, 'alice');
  assert.ok(f.rows.get('users/alice@example.test')?.oauthRevokedAfter);
  assert.ok(f.rows.get('security_subject_revocations/alice')?.revokedAfter);
  assert.ok(f.rows.get(`oauth_refresh_tokens/${hash(f.raw)}`)?.revokedAt);
  await assert.rejects(f.refresh(), /no longer valid/);
});
