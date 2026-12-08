import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CloudenceStorageEmailService, STORAGE_EMAIL_COLLECTION, STORAGE_EMAIL_COOLDOWN_MS } from './cloudence-storage-email.service';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { CloudenceService } from './cloudence.service';

function fixture(t: TestContext) {
  const env = { RESEND_API_KEY: 're_test_only', CLOUDENCE_STORAGE_WARNING_TEMPLATE_ID: 'test-template-id' };
  for (const [key, value] of Object.entries(env)) {
    const before = process.env[key];
    process.env[key] = value;
    t.after(() => { if (before === undefined) delete process.env[key]; else process.env[key] = before; });
  }
  const records = new Map<string, Record<string, unknown>>();
  const snapshot = (ref: { key: string }) => ({ data: () => structuredClone(records.get(ref.key)) });
  let queue: Promise<unknown> = Promise.resolve();
  const db = {
    collection: (name: string) => ({ doc: (id: string) => {
      const ref = { key: `${name}/${id}`, get: async () => snapshot(ref) };
      return ref;
    } }),
    runTransaction: <T>(work: (tx: unknown) => Promise<T>): Promise<T> => {
      const result = queue.then(() => work({
        get: async (ref: { key: string }) => snapshot(ref),
        set: (ref: { key: string }, value: Record<string, unknown>) => records.set(ref.key, structuredClone(value)),
      }));
      queue = result.catch(() => {});
      return result;
    },
  };
  const user = { email: 'delivered@resend.dev', displayName: '<Alex & Sam>', disabled: false };
  const firebase = {
    db: () => db,
    auth: () => ({ getUser: async (id: string) => { assert.equal(id, 'owner'); return user; } }),
  } as unknown as FirebaseAdminService;
  const requests: RequestInit[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    assert.equal(url, 'https://api.resend.com/emails');
    requests.push(init);
    return Response.json({}, { status });
  });
  const service = new CloudenceStorageEmailService(firebase);
  return {
    service, firebase, requests, records, user, key: `${STORAGE_EMAIL_COLLECTION}/owner`,
    setStatus: (value: number) => { status = value; },
  };
}

void test('sends at exactly 80% using the saved account and template variables, with no inline HTML', async t => {
  const f = fixture(t);
  await f.service.send('owner', 0.8 * 2 * 1024 ** 3, 2 * 1024 ** 3);
  assert.equal(f.requests.length, 1);
  const body = JSON.parse(String(f.requests[0].body));
  assert.deepEqual(body.to, ['delivered@resend.dev']);
  assert.equal(body.template.id, 'storage-limit-warning');
  assert.deepEqual(body.template.variables, {
    CUSTOMER_NAME: '&lt;Alex &amp; Sam&gt;', USED_PERCENT: '80',
    USED_STORAGE: '1.6 GB', TOTAL_STORAGE: '2 GB', YEAR: String(new Date().getUTCFullYear()),
  });
  assert.equal('html' in body, false);
  assert.equal('text' in body, false);
  assert.ok(f.requests[0].signal);
});

void test('below threshold, invalid quota and disabled users send nothing', async t => {
  const f = fixture(t);
  for (const [used, total] of [[79, 100], [80, 0], [NaN, 100], [80, Infinity]]) {
    await f.service.send('owner', used, total);
  }
  f.user.disabled = true;
  await new CloudenceStorageEmailService(f.firebase).send('owner', 90, 100);
  f.user.disabled = false;
  f.user.email = '';
  await new CloudenceStorageEmailService(f.firebase).send('owner', 90, 100);
  assert.equal(f.requests.length, 0);
});

void test('storage warning emails send even when quota alerts are disabled', async t => {
  const f = fixture(t);
  f.records.set('cloudence_notification_preferences/owner', { quotaAlertsEnabled: false });
  await f.service.send('owner', 90, 100);
  assert.equal(f.requests.length, 1);
});

void test('Firestore leases suppress duplicate sends across concurrent service instances', async t => {
  const f = fixture(t);
  const other = new CloudenceStorageEmailService(f.firebase);
  await Promise.all([f.service.send('owner', 80, 100), f.service.send('owner', 90, 100), other.send('owner', 100, 100)]);
  await new CloudenceStorageEmailService(f.firebase).send('owner', 100, 100);
  assert.equal(f.requests.length, 1);
  assert.ok(f.records.get(f.key)?.sentAt);
});

void test('storage-full and over-quota accounts qualify; successful sends have a seven-day cooldown', async t => {
  const f = fixture(t);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  await f.service.send('owner', 120, 100);
  now = Date.parse(String(f.records.get(f.key)?.sentAt)) + STORAGE_EMAIL_COOLDOWN_MS - 1;
  await new CloudenceStorageEmailService(f.firebase).send('owner', 120, 100);
  assert.equal(f.requests.length, 1);
  now += 2;
  await new CloudenceStorageEmailService(f.firebase).send('owner', 125, 100);
  assert.equal(f.requests.length, 2);
  assert.notDeepEqual(f.requests[0].headers, f.requests[1].headers);
});

void test('failed sends are harmless and reuse the original payload and idempotency key on retry', async t => {
  const f = fixture(t);
  f.setStatus(503);
  await f.service.send('owner', 80, 100);
  assert.equal(f.records.get(f.key)?.sentAt, undefined);
  f.setStatus(200);
  await f.service.send('owner', 95, 100);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].body, f.requests[1].body);
  assert.deepEqual(f.requests[0].headers, f.requests[1].headers);
});

void test('changing the saved recipient after a failure rebuilds the request rather than emailing the old address', async t => {
  const f = fixture(t);
  f.setStatus(503);
  await f.service.send('owner', 80, 100);
  f.user.email = 'new-recipient@example.test';
  f.setStatus(200);
  await f.service.send('owner', 90, 100);
  assert.deepEqual(JSON.parse(String(f.requests[1].body)).to, ['new-recipient@example.test']);
  assert.notDeepEqual(f.requests[0].headers, f.requests[1].headers);
});

void test('missing credentials and storage failures do not break storage requests', async t => {
  const f = fixture(t);
  delete process.env.RESEND_API_KEY;
  await f.service.send('owner', 80, 100);
  assert.equal(f.requests.length, 0);
  process.env.RESEND_API_KEY = 're_test_only';
  const broken = new CloudenceStorageEmailService({ db: () => { throw new Error('Unavailable'); } } as unknown as FirebaseAdminService);
  await assert.doesNotReject(broken.send('owner', 80, 100));
});

void test('usage requests check eligibility even when the account quota is cached', async () => {
  const sends: unknown[][] = [];
  const service = {
    getCachedQuota: () => ({ used: 90 }),
    billing: { getEntitlement: async () => ({ all: 100, plan: 'free', expiresAt: null }) },
    storageEmail: { send: async (...args: unknown[]) => { sends.push(args); } },
    loadQuota: () => { throw new Error('Must reuse the quota cache'); },
  } as unknown as CloudenceService;
  const usage = await CloudenceService.prototype.usage.call(service, { uid: 'owner', email: 'owner@example.test', roles: ['user'] });
  assert.equal(usage.used, 90);
  assert.deepEqual(sends, [['owner', 90, 100]]);
});
