import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CloudencePlanEmailService } from './cloudence-plan-email.service';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { SUBSCRIPTION_TOKEN_COLLECTION } from './cloudence.constants';

function fixture(t: TestContext) {
  for (const [key, value] of Object.entries({
    RESEND_API_KEY: 're_test_only',
    CLOUDENCE_PLAN_EMAIL_FROM: 'Cloudence <notifications@chefu.co.za>',
  })) {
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
        set: (ref: { key: string }, value: Record<string, unknown>) => {
          records.set(ref.key, { ...records.get(ref.key), ...structuredClone(value) });
        },
      }));
      queue = result.catch(() => {});
      return result;
    },
  };
  const firebase = {
    db: () => db,
    auth: () => ({ getUser: async (uid: string) => {
      assert.equal(uid, 'owner');
      return { email: 'owner@example.test', displayName: '<b>Alice & Bob</b>' };
    } }),
  } as unknown as FirebaseAdminService;
  const subscription = {
    tokenHash: 'hashed-token', status: 'SUBSCRIPTION_STATE_ACTIVE',
    expiresAt: new Date(Date.now() + 86400_000).toISOString(),
  };
  const key = `${SUBSCRIPTION_TOKEN_COLLECTION}/${subscription.tokenHash}`;
  records.set(key, { userId: 'owner', productId: 'cloudence_pro_monthly' });
  const requests: RequestInit[] = [];
  let status = 200;
  t.mock.method(globalThis, 'fetch', async (url: unknown, init: RequestInit) => {
    assert.equal(url, 'https://api.resend.com/emails');
    requests.push(init);
    return Response.json({}, { status });
  });
  const service = new CloudencePlanEmailService(firebase);
  return { service, subscription, requests, records, key, setStatus: (value: number) => { status = value; } };
}

void test('uses the saved account email, escapes template text, and suppresses concurrent and later duplicates', async t => {
  const f = fixture(t);
  const send = () => f.service.send('owner', 'cloudence_pro_monthly', f.subscription);
  await Promise.all([send(), send(), send()]);
  await send();
  assert.equal(f.requests.length, 1);
  const body = JSON.parse(String(f.requests[0].body));
  assert.deepEqual(body.to, ['owner@example.test']);
  assert.equal(body.template.id, 'subscription-activation');
  assert.equal(body.template.variables.CUSTOMER_NAME, '&lt;b&gt;Alice &amp; Bob&lt;/b&gt;');
  assert.equal(body.template.variables.PLAN_NAME, 'Pro');
  assert.equal(body.template.variables.STORAGE, '50 GB');
  assert.equal('html' in body, false);
  assert.equal('text' in body, false);
  assert.ok(f.requests[0].signal);
});

void test('failed sends are harmless and later retries preserve the payload and idempotency key', async t => {
  const f = fixture(t);
  f.setStatus(503);
  await f.service.send('owner', 'cloudence_pro_plus_monthly', f.subscription);
  f.setStatus(200);
  await f.service.send('owner', 'cloudence_pro_plus_monthly', { ...f.subscription, expiresAt: new Date(Date.now() + 172800_000).toISOString() });
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].body, f.requests[1].body);
  assert.deepEqual(f.requests[0].headers, f.requests[1].headers);
  assert.equal(JSON.parse(String(f.requests[1].body)).template.variables.STORAGE, '100 GB');
});

void test('missing API key, non-active states, expired access and replaced tokens send nothing', async t => {
  const f = fixture(t);
  for (const status of ['SUBSCRIPTION_STATE_PENDING', 'SUBSCRIPTION_STATE_EXPIRED', 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD', 'SUBSCRIPTION_STATE_CANCELED']) {
    await f.service.send('owner', 'cloudence_pro_monthly', { ...f.subscription, status });
  }
  await f.service.send('owner', 'cloudence_pro_monthly', { ...f.subscription, expiresAt: '2000-01-01T00:00:00Z' });
  f.records.set(f.key, { userId: 'owner', replacedBy: 'new-token-hash' });
  await f.service.send('owner', 'cloudence_pro_monthly', f.subscription);
  delete process.env.RESEND_API_KEY;
  await f.service.send('owner', 'cloudence_pro_monthly', f.subscription);
  assert.equal(f.requests.length, 0);
});
