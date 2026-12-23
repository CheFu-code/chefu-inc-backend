import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { oauthCostFixture } from './oauth-cost.testing';

function authorizationFixture() {
  const f = oauthCostFixture();
  f.firebase.auth = (() => ({ verifySessionCookie: async (_cookie: string, revoked: boolean) => {
    assert.equal(revoked, true);
    return { uid: 'audit-user', email: 'audit@example.test', email_verified: true, auth_time: Math.floor(Date.now() / 1000) };
  } })) as any;
  const request = f.request(); request.cookies.__session = 'existing-session-format';
  const params = { client_id: f.clientId, redirect_uri: f.redirectUri, response_type: 'code',
    state: 'original-state-value', nonce: 'original-nonce-value', code_challenge_method: 'S256',
    code_challenge: 'a'.repeat(43), scope: 'openid profile email' };
  return { ...f, params, request };
}

void test('query authorization includes the advertised issuer while keeping state, session verification and I/O', async () => {
  const f = authorizationFixture();
  assert.equal(f.service.metadata().authorization_response_iss_parameter_supported, true);
  const url = new URL((await f.service.authorize(f.params, f.request)).redirectTo);
  assert.equal(url.searchParams.get('iss'), f.service.issuerUrl());
  assert.equal(url.searchParams.get('state'), f.params.state);
  assert.ok(url.searchParams.get('code'));
  assert.deepEqual(f.stats, { reads: 1, writes: 1 });
});

void test('registered callback errors include issuer; invalid callback URIs never receive redirects', async () => {
  const f = authorizationFixture();
  await assert.rejects(f.service.authorize({ ...f.params, nonce: '' }, f.request), (error: any) => {
    assert.ok(error instanceof BadRequestException);
    const url = new URL((error.getResponse() as { redirect_to: string }).redirect_to);
    assert.equal(url.searchParams.get('iss'), f.service.issuerUrl());
    assert.equal(url.searchParams.get('state'), f.params.state);
    assert.equal(url.searchParams.get('error'), 'invalid_request');
    return true;
  });
  await assert.rejects(f.service.authorize({ ...f.params, redirect_uri: 'https://unregistered.example/callback' }, f.request), (error: any) => {
    assert.equal(error.getResponse().redirect_to, undefined);
    return true;
  });
  assert.deepEqual(f.stats, { reads: 0, writes: 0 });
});

void test('JARM retains its signed issuer and response shape without adding query response parameters', async () => {
  const f = authorizationFixture();
  let claims: any;
  f.service.signJwtPayload = (payload: unknown) => { claims = payload; return 'synthetic-jarm'; };
  const url = new URL((await f.service.authorize({ ...f.params, response_mode: 'jwt' }, f.request)).redirectTo);
  assert.equal(claims.iss, f.service.issuerUrl());
  assert.equal(claims.state, f.params.state);
  assert.equal(url.searchParams.get('response'), 'synthetic-jarm');
  assert.equal(url.searchParams.has('iss'), false);
  assert.equal(url.searchParams.has('code'), false);
});

void test('unauthenticated or interactive clients reach Account without a flow ID and retain the OAuth request', async () => {
  const f = authorizationFixture();
  for (const prompt of [undefined, 'login', 'select_account']) {
    const request = f.request; request.cookies = {};
    const url = new URL((await f.service.authorize({ ...f.params, prompt }, request)).redirectTo);
    assert.equal(url.origin, 'https://myaccount.chefu.co.za');
    assert.equal(url.pathname, '/login');
    assert.equal(url.searchParams.has('flow_id'), false);
    assert.equal(url.searchParams.get('prompt'), prompt ?? null);
    const nested = new URL(url.searchParams.get('returnTo')!);
    for (const [key, value] of Object.entries(f.params)) {
      assert.equal(nested.searchParams.get(key), value);
    }
  }
  assert.deepEqual(f.stats, { reads: 0, writes: 0 });
});
