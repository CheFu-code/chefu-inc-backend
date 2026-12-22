import assert from 'node:assert/strict';
import test from 'node:test';
import * as Sentry from '@sentry/nestjs';
import type { ErrorEvent } from '@sentry/nestjs';
import { privateHttpBreadcrumb, privateSentryData, privateSentryEvent, sentryPrivacyOptions } from './sentry-privacy';

void test('automatic Sentry collection excludes auth-bearing data without enabling paid signals', () => {
  assert.deepEqual(privateSentryData.httpBodies, []);
  for (const key of ['userInfo', 'cookies', 'urlQueryParams', 'databaseQueryData', 'stackFrameVariables'] as const) {
    assert.equal(privateSentryData[key], false);
  }
  assert.deepEqual(privateSentryData.httpHeaders, { request: false, response: false });
  assert.equal('tracesSampleRate' in privateSentryData, false);
});

void test('auth error serialization removes request secrets and nested return URLs but preserves diagnostics', () => {
  const event: ErrorEvent = {
    type: undefined,
    event_id: 'event-id',
    level: 'error',
    tags: { requestId: 'request-id', event: 'auth_denied' },
    exception: { values: [{ type: 'Error', value: 'Authentication service unavailable',
      stacktrace: { frames: [{ filename: 'auth.ts', function: 'createSession', lineno: 10 }] } }] },
    request: {
      method: 'POST',
      url: 'https://api.example.test/auth/session?returnTo=https%3A%2F%2Fapi.example.test%2Foauth%2Fauthorize%3Fstate%3DSENSITIVE#SENSITIVE',
      headers: { authorization: 'Bearer SENSITIVE', cookie: '__session=SENSITIVE' },
      cookies: { __session: 'SENSITIVE' },
      data: { password: 'SENSITIVE', code_verifier: 'SENSITIVE', verificationCode: 'SENSITIVE' },
      query_string: 'nonce=SENSITIVE',
    },
    breadcrumbs: [{ category: 'http', type: 'http', message: 'POST https://id.example.test/?code=SENSITIVE',
      data: { method: 'POST', status_code: 503, url: 'https://user:SENSITIVE@id.example.test/token?code=SENSITIVE',
        request_body: { code_verifier: 'SENSITIVE' }, response_body: { access_token: 'SENSITIVE' } } }],
  };
  const sanitized = privateSentryEvent(event);
  assert.equal(JSON.stringify(sanitized).includes('SENSITIVE'), false);
  assert.equal(sanitized.request?.url, 'https://api.example.test/auth/session');
  assert.equal(sanitized.breadcrumbs?.[0].data?.url, 'https://id.example.test/token');
  assert.equal(sanitized.breadcrumbs?.[0].data?.status_code, 503);
  assert.equal(sanitized.tags?.requestId, 'request-id');
  assert.equal(sanitized.exception?.values?.[0].stacktrace?.frames?.[0].lineno, 10);
});

void test('malformed HTTP URLs are dropped and non-HTTP security breadcrumbs stay intact', () => {
  assert.equal(privateHttpBreadcrumb({ type: 'http', data: { url: 'javascript:SENSITIVE' } }).data?.url, undefined);
  assert.equal(privateHttpBreadcrumb({ type: 'http', data: { url: 'SENSITIVE' } }).data?.url, undefined);
  assert.equal(privateHttpBreadcrumb({ type: 'http', data: { url: '/oauth/token?code=SENSITIVE' } }).data?.url, '/oauth/token');
  assert.equal(privateHttpBreadcrumb({ type: 'http', data: { url: `/share/${'a'.repeat(48)}` } }).data?.url, '/share/[opaque-id]');
  const audit = { category: 'security', message: 'auth_denied', data: { uidHash: 'hashed-user', requestId: 'request-id' } };
  assert.equal(privateHttpBreadcrumb(audit), audit);
});

void test('the installed SDK still delivers sanitized error events using the application privacy options', async t => {
  const sent: unknown[] = [];
  Sentry.init({
    dsn: 'https://public@example.test/1', defaultIntegrations: false,
    ...sentryPrivacyOptions,
    transport: () => ({
      send: async envelope => { sent.push(envelope); return { statusCode: 200 }; },
      flush: async () => true,
    }),
  });
  t.after(async () => { await Sentry.close(1000); });
  Sentry.captureEvent({
    exception: { values: [{ type: 'Error', value: 'Authentication service unavailable' }] },
    tags: { requestId: 'request-id', event: 'auth_error' },
    request: { method: 'POST', url: 'https://api.example.test/oauth/token?code=SENSITIVE',
      data: { code_verifier: 'SENSITIVE' }, headers: { cookie: '__session=SENSITIVE' } },
  });
  assert.equal(await Sentry.flush(1000), true);
  const serialized = JSON.stringify(sent);
  assert.equal(serialized.includes('SENSITIVE'), false);
  assert.ok(serialized.includes('Authentication service unavailable'));
  assert.ok(serialized.includes('request-id'));
  assert.ok(serialized.includes('/oauth/token'));
});
