import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { NotificationsService } from './notifications.service';
import { normalizeNotificationPreferences } from './notification-preferences';
import { ResendTopicsClient } from './resend-topics-client';
import { ResendTopicsWorker } from './resend-topics-worker';
import { ResendTopicsWebhook } from './resend-topics-webhook';
import { resendTopicIds, topicSyncRef, topicSubscriptions } from './resend-topics';
import { topicFixture } from './resend-topics.testing';

function environment(context: TestContext, name: string, value: string) {
  const previous = process.env[name];
  process.env[name] = value;
  context.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
}

void test('Topic mapping includes exactly the four supplied IDs and never security or activity', () => {
  const subscriptions = topicSubscriptions(normalizeNotificationPreferences({ newsletters: true, general: false }));
  assert.equal(subscriptions.length, 4);
  assert.deepEqual(subscriptions.find(topic => topic.id === resendTopicIds.newsletters), {
    id: '09ae7646-e144-444b-94af-0627f0d74799', subscription: 'opt_in',
  });
  assert.equal(subscriptions.filter(topic => topic.subscription === 'opt_out').length, 3);
});

void test('saving Topics atomically queues the latest combined choices; security stays separate', async () => {
  const fixture = topicFixture();
  const service = new NotificationsService(fixture.firebase);
  const user = { uid: 'alice', email: fixture.email, roles: [] };
  const ref = topicSyncRef(fixture.db, fixture.email);
  await service.updatePreferences(user, { newsletters: true });
  const initial = fixture.rows.get(ref.path).revision;
  await service.updatePreferences(user, { promotions: true });
  await service.updatePreferences(user, { newsletters: false });
  const job = fixture.rows.get(ref.path);
  assert.notEqual(job.revision, initial);
  assert.equal(job.pending, true);
  assert.deepEqual(job.patch, { newsletters: false, promotions: true });
  assert.equal(fixture.rows.get(`users/${fixture.email}`).emailPreferences.newsletters, false);
  await service.updatePreferences(user, { security: false });
  assert.equal(fixture.rows.get(ref.path).revision, job.revision);
});

void test('worker retries provider failures and preserves jobs changed during delivery', async () => {
  const fixture = topicFixture();
  const service = new NotificationsService(fixture.firebase);
  const user = { uid: 'alice', email: fixture.email, roles: [] };
  const ref = topicSyncRef(fixture.db, fixture.email);
  await service.updatePreferences(user, { newsletters: true });
  let fails = true;
  let changes = false;
  const client = { sync: async () => {
    if (fails) throw new Error('provider unavailable');
    if (changes) { changes = false; await service.updatePreferences(user, { newsletters: false }); }
  } } as unknown as ResendTopicsClient;
  const worker = new ResendTopicsWorker(fixture.firebase, client);
  await worker.deliver(ref);
  assert.equal(fixture.rows.get(ref.path).pending, true);
  assert.ok(fixture.rows.get(ref.path).nextDueAt > Date.now());
  fails = false;
  changes = true;
  await worker.deliver(ref);
  assert.equal(fixture.rows.get(ref.path).pending, true);
  await worker.deliver(ref);
  assert.equal(fixture.rows.get(ref.path).pending, false);
  assert.equal(fixture.rows.get(ref.path).nextDueAt, undefined);
  await service.updatePreferences(user, { promotions: true });
  assert.deepEqual(fixture.rows.get(ref.path).patch, { promotions: true });
});

void test('multiple workers cannot deliver the same contact concurrently', async () => {
  const fixture = topicFixture();
  const service = new NotificationsService(fixture.firebase);
  await service.updatePreferences({ uid: 'alice', email: fixture.email, roles: [] }, { general: true });
  let calls = 0;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const client = { sync: async () => { calls++; await waiting; } } as unknown as ResendTopicsClient;
  const ref = topicSyncRef(fixture.db, fixture.email);
  const first = new ResendTopicsWorker(fixture.firebase, client).deliver(ref);
  await new Promise(resolve => setImmediate(resolve));
  await new ResendTopicsWorker(fixture.firebase, client).deliver(ref);
  assert.equal(calls, 1);
  release();
  await first;
});

void test('new Resend Contacts receive explicit saved choices instead of Topic defaults', async context => {
  environment(context, 'RESEND_API_KEY', 'test-only');
  const requests: Array<{ url: string; body: any }> = [];
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    requests.push({ url, body: options.body ? JSON.parse(String(options.body)) : null });
    return requests.length === 1 ? new Response('', { status: 404 }) : Response.json({ id: 'contact' });
  });
  await new ResendTopicsClient().sync('alice+test@example.test',
    normalizeNotificationPreferences({ newsletters: true }), { newsletters: true });
  assert.match(requests[0].url, /alice%2Btest%40example.test/);
  assert.equal(requests[1].body.unsubscribed, false);
  assert.deepEqual(requests[1].body.topics, topicSubscriptions(normalizeNotificationPreferences({ newsletters: true })));
});

void test('existing Contacts update only requested Topics and only explicit opt-in lifts global unsubscribe', async context => {
  environment(context, 'RESEND_API_KEY', 'test-only');
  const requests: Array<{ method: string; body: any }> = [];
  context.mock.method(globalThis, 'fetch', async (_url: string, options: RequestInit) => {
    requests.push({ method: options.method || 'GET', body: options.body ? JSON.parse(String(options.body)) : null });
    return Response.json({ id: 'contact', unsubscribed: true });
  });
  const client = new ResendTopicsClient();
  await client.sync('alice@example.test', normalizeNotificationPreferences(null), { newsletters: false });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].body, [{ id: resendTopicIds.newsletters, subscription: 'opt_out' }]);
  await client.sync('alice@example.test', normalizeNotificationPreferences({ newsletters: true }), { newsletters: true });
  assert.deepEqual(requests.at(-1)?.body, { unsubscribed: false });
});

void test('reading subscriptions paginates and respects global unsubscribe', async context => {
  environment(context, 'RESEND_API_KEY', 'test-only');
  let globalUnsubscribe = false;
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.includes('/topics')) return Response.json({ id: 'contact', unsubscribed: globalUnsubscribe });
    return url.includes('after=')
      ? Response.json({ data: [{ id: resendTopicIds.newsletters, subscription: 'opt_in' }], has_more: false })
      : Response.json({ data: [{ id: resendTopicIds.general, subscription: 'opt_out' }], has_more: true });
  });
  const client = new ResendTopicsClient();
  assert.equal((await client.readPreferences('alice@example.test'))?.newsletters, true);
  globalUnsubscribe = true;
  assert.deepEqual(await client.readPreferences('alice@example.test'), {
    newsletters: false, companyNews: false, promotions: false, general: false,
  });
});

async function signedRequest(email: string, type = 'contact.topics.updated') {
  const { Webhook } = await import('svix');
  const secret = `whsec_${Buffer.from('a-test-signing-secret-with-32-bytes').toString('base64')}`;
  const body = JSON.stringify({ type, data: { email, topics: [{ id: resendTopicIds.newsletters, subscription: 'opt_in' }] } });
  const timestamp = new Date();
  const request: any = { rawBody: Buffer.from(body), headers: {
    'svix-id': 'msg_test', 'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
    'svix-signature': new Webhook(secret).sign('msg_test', timestamp, body),
  } };
  return { request, secret };
}

void test('verified webhooks reconcile current provider state, ignore stale payload values, and deduplicate writes', async context => {
  const fixture = topicFixture();
  const { request, secret } = await signedRequest(fixture.email);
  environment(context, 'RESEND_WEBHOOK_SECRET', secret);
  fixture.rows.get(`users/${fixture.email}`).emailPreferences.newsletters = true;
  let reads = 0;
  const client = { readPreferences: async () => {
    reads++;
    return { newsletters: false, companyNews: false, promotions: false, general: false };
  } } as unknown as ResendTopicsClient;
  const webhook = new ResendTopicsWebhook(fixture.firebase, client);
  await webhook.handle(request);
  const profile = fixture.rows.get(`users/${fixture.email}`);
  assert.equal(profile.emailPreferences.newsletters, false);
  assert.equal(profile.emailPreferences.security, true);
  assert.equal(fixture.rows.get(topicSyncRef(fixture.db, fixture.email).path).pending, undefined);
  await webhook.handle(request);
  assert.deepEqual(fixture.rows.get(`users/${fixture.email}`), profile);
  const unknown = await signedRequest('unknown@example.test');
  await webhook.handle(unknown.request);
  assert.equal(reads, 2);
});

void test('webhooks reject tampered or expired signatures and retry while app changes are pending', async context => {
  const fixture = topicFixture();
  const { request, secret } = await signedRequest(fixture.email);
  environment(context, 'RESEND_WEBHOOK_SECRET', secret);
  const webhook = new ResendTopicsWebhook(fixture.firebase, {} as ResendTopicsClient);
  await assert.rejects(webhook.handle({ ...request, rawBody: Buffer.from('{}') }), /signature/);
  await assert.rejects(webhook.handle({ ...request, headers: { ...request.headers, 'svix-timestamp': '1' } }), /signature/);
  await new NotificationsService(fixture.firebase).updatePreferences({ uid: 'alice', email: fixture.email, roles: [] }, { newsletters: true });
  await assert.rejects(webhook.handle(request), /sync is in progress/);
});

void test('Nest preserves the exact signed body for the public webhook endpoint', async context => {
  const fixture = topicFixture();
  const { request, secret } = await signedRequest(fixture.email, 'contact.updated');
  environment(context, 'RESEND_WEBHOOK_SECRET', secret);
  @Module({
    controllers: [ResendTopicsWebhook],
    providers: [
      { provide: FirebaseAdminService, useValue: fixture.firebase },
      { provide: ResendTopicsClient, useValue: { readPreferences: async () => ({
        newsletters: false, general: false, promotions: false, companyNews: false,
      }) } },
    ],
  })
  class TestModule {}
  const app = await NestFactory.create<NestExpressApplication>(TestModule, {
    bodyParser: false, rawBody: true, logger: false,
  });
  app.useBodyParser('json', { limit: '4mb' });
  await app.listen(0, '127.0.0.1');
  context.after(() => app.close());
  const response = await fetch(`${await app.getUrl()}/notifications/resend/webhook`, {
    method: 'POST', headers: { ...request.headers, 'Content-Type': 'application/json' },
    body: request.rawBody,
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { received: true });
  const tampered = await fetch(`${await app.getUrl()}/notifications/resend/webhook`, {
    method: 'POST', headers: { ...request.headers, 'Content-Type': 'application/json' }, body: '{}',
  });
  assert.equal(tampered.status, 400);
});
