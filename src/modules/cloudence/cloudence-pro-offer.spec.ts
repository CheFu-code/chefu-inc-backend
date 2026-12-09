import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { CloudenceBillingService } from './cloudence-billing.service';
import { CloudenceProOfferEmailService } from './cloudence-pro-offer-email.service';
import { eligibleForProOffer, PRO_OFFER_DELAY, PRO_OFFER_END, proOfferPayload } from './cloudence-pro-offer';

const now = Date.parse('2026-12-09T10:00:00+02:00');
function eligibleProfile() {
  return {
    uid: 'owner', createdAt: Timestamp.fromMillis(now - PRO_OFFER_DELAY), accountStatus: 'active',
    emailPreferences: { marketing: true },
    metadata: {
      registrationAppId: 'cloudence', registrationClientId: 'cloudence-mobile',
      registrationPlatform: 'mobile', registrationSource: 'web', registrationOs: 'android',
    },
  };
}

void test('only Android mobile signups at least 15 minutes old qualify before the deadline', () => {
  const profile = eligibleProfile();
  assert.equal(eligibleForProOffer(profile, now), true);
  assert.equal(eligibleForProOffer({ ...profile, createdAt: Timestamp.fromMillis(now - PRO_OFFER_DELAY + 1) }, now), false);
  assert.equal(eligibleForProOffer(profile, PRO_OFFER_END - 1), true);
  assert.equal(eligibleForProOffer(profile, PRO_OFFER_END), false);
  for (const registrationOs of ['ios', undefined]) {
    assert.equal(eligibleForProOffer({ ...profile, metadata: { ...profile.metadata, registrationOs } }, now), false);
  }
  for (const patch of [{ registrationPlatform: 'web' }, { registrationClientId: 'cloudence-web' }, { registrationAppId: 'root' }]) {
    assert.equal(eligibleForProOffer({ ...profile, metadata: { ...profile.metadata, ...patch } }, now), false);
  }
  for (const patch of [{ accountStatus: 'deleted' }, { createdAt: null }]) {
    assert.equal(eligibleForProOffer({ ...profile, ...patch }, now), false);
  }
  for (const emailPreferences of [{ marketing: false }, {}, undefined]) {
    assert.equal(eligibleForProOffer({ ...profile, emailPreferences }, now), true);
  }
});

function fixture(t: TestContext) {
  t.mock.method(Date, 'now', () => now);
  for (const [key, value] of Object.entries({ RESEND_API_KEY: 're_test_only' })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const records = new Map<string, any>();
  const snapshot = (key: string) => ({ data: () => records.get(key) });
  const db = {
    collection: (collection: string) => ({ doc: (id: string) => ({
      id, key: `${collection}/${id}`, get: async () => snapshot(`${collection}/${id}`),
    }) }),
    runTransaction: async <T>(work: (tx: any) => Promise<T>): Promise<T> => {
      const task = queue.then(() => work({
        get: async (ref: { key: string }) => snapshot(ref.key),
        set: (ref: { key: string }, value: unknown) => records.set(ref.key, value),
      }));
      queue = task.catch(() => {});
      return task;
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  const profileRef = db.collection('users').doc('owner@example.test');
  records.set(profileRef.key, eligibleProfile());
  const user = { uid: 'owner', email: 'owner@example.test', emailVerified: true, disabled: false, displayName: '<Alice>' };
  const firebase = { db: () => db, auth: () => ({ getUser: async () => user }) } as unknown as FirebaseAdminService;
  let plan = 'free';
  const billing = { getEntitlement: async () => ({ plan }) } as unknown as CloudenceBillingService;
  let status = 200;
  const requests: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init: RequestInit) => {
    requests.push(init);
    return Response.json({}, { status });
  });
  const service = new CloudenceProOfferEmailService(firebase, billing);
  const send = () => service.send(profileRef as any);
  return { send, requests, user, records, profileRef, setStatus: (next: number) => { status = next; }, setPlan: (next: string) => { plan = next; } };
}

void test('template payload escapes names, uses the Pro offer alias, and avoids promising an unverified price', () => {
  const payload = proOfferPayload('owner@example.test', '<Alice>');
  assert.equal(payload.template.id, 'cloudence-pro-35-off');
  assert.equal(payload.template.variables.CUSTOMER_NAME, '&lt;Alice&gt;');
  assert.match(payload.template.variables.OFFER_TERMS, /31 December 2026/);
  assert.equal('html' in payload, false);
});

void test('concurrent requests, restarts and later sweeps send only once', async t => {
  const f = fixture(t);
  await Promise.all([f.send(), f.send(), f.send()]);
  await f.send();
  assert.equal(f.requests.length, 1);
});

void test('failed sends retry identical payloads with the same provider key', async t => {
  const f = fixture(t);
  f.setStatus(503);
  await f.send();
  f.setStatus(200);
  await f.send();
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[0].body, f.requests[1].body);
  assert.deepEqual(f.requests[0].headers, f.requests[1].headers);
});

void test('paid, disabled, unverified and changed-email accounts never receive an offer', async t => {
  const f = fixture(t);
  f.setPlan('50gb'); await f.send();
  f.setPlan('100gb'); await f.send();
  f.setPlan('free');
  f.user.disabled = true; await f.send(); f.user.disabled = false;
  f.user.emailVerified = false; await f.send(); f.user.emailVerified = true;
  f.user.email = 'different@example.test'; await f.send(); f.user.email = f.profileRef.id;
  assert.equal(f.requests.length, 0);
});

void test('eligible Android accounts receive the offer even with marketing emails disabled', async t => {
  const f = fixture(t);
  f.records.set(f.profileRef.key, { ...eligibleProfile(), emailPreferences: { marketing: false } });
  await f.send();
  assert.equal(f.requests.length, 1);
});

void test('missing API key, expired campaign, or ambiguous retries older than 23 hours send nothing', async t => {
  const f = fixture(t);
  delete process.env.RESEND_API_KEY; await f.send();
  process.env.RESEND_API_KEY = 're_test_only';
  t.mock.method(Date, 'now', () => PRO_OFFER_END); await f.send();
  t.mock.method(Date, 'now', () => now);
  f.setStatus(503); await f.send();
  f.setStatus(200);
  t.mock.method(Date, 'now', () => now + 23 * 60 * 60_000); await f.send();
  assert.equal(f.requests.length, 1);
});
