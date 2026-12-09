import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { CloudenceProOfferEmailService } from './cloudence-pro-offer-email.service';
import { CloudenceProOfferWorker } from './cloudence-pro-offer-worker.service';
import { PRO_OFFER_END } from './cloudence-pro-offer';

function fixture(t: TestContext) {
  const now = Date.parse('2026-12-09T10:00:00+02:00');
  t.mock.method(Date, 'now', () => now);
  for (const [key, value] of Object.entries({ RESEND_API_KEY: 're_test_only' })) {
    const previous = process.env[key]; process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  let state: any;
  let after: string | undefined;
  let rows: any[] = [];
  let reads = 0;
  const sent: string[] = [];
  const query = {
    orderBy: () => query,
    limit: (value: number) => { assert.equal(value, 25); return query; },
    startAfter: (id: string) => { after = id; return query; },
    get: async () => { reads++; return { docs: rows, size: rows.length }; },
  };
  const db = {
    collection: (name: string) => name === 'users' ? {
      where: (field: string, operator: string, value: string) => {
        assert.equal(field, 'metadata.registrationClientId');
        assert.equal(operator, '=='); assert.equal(value, 'cloudence-mobile'); return query;
      },
    } : { doc: () => ({}) },
    runTransaction: async (work: (tx: any) => Promise<unknown>) => work({
      get: async () => ({ data: () => state }),
      set: (_ref: unknown, value: unknown) => { state = value; },
    }),
  };
  const worker = new CloudenceProOfferWorker(
    { db: () => db } as unknown as FirebaseAdminService,
    { send: async (ref: { id: string }) => { sent.push(ref.id); } } as unknown as CloudenceProOfferEmailService,
  );
  const row = (id: string, android: boolean) => ({
    id, ref: { id }, data: () => ({
      uid: id, createdAt: Timestamp.fromMillis(now - 16 * 60_000), accountStatus: 'active',
      emailPreferences: { marketing: true },
      metadata: {
        registrationAppId: 'cloudence', registrationPlatform: 'mobile',
        registrationClientId: 'cloudence-mobile', registrationOs: android ? 'android' : 'ios',
      },
    }),
  });
  return {
    worker, sent, row, getState: () => state, getAfter: () => after, getReads: () => reads,
    setRows: (next: any[]) => { rows = next; }, setState: (next: any) => { state = next; },
  };
}

void test('worker delivers only eligible Android registrations and releases its shared lease', async t => {
  const f = fixture(t);
  f.setRows([f.row('android', true), f.row('ios', false)]);
  await f.worker.tick();
  assert.deepEqual(f.sent, ['android']);
  assert.equal(f.getState().leaseUntil, 0);
  assert.equal(f.getState().cursor, '');
});

void test('pagination persists across worker sweeps and a final short page resets the cursor', async t => {
  const f = fixture(t);
  f.setRows(Array.from({ length: 25 }, (_, index) => f.row(`ios-${index}`, false)));
  await f.worker.tick();
  assert.equal(f.getState().cursor, 'ios-24');
  f.setRows([]);
  await f.worker.tick();
  assert.equal(f.getAfter(), 'ios-24');
  assert.equal(f.getState().cursor, '');
});

void test('another instance lease, missing API key, shutdown and deadline prevent scanning', async t => {
  const f = fixture(t);
  f.setState({ leaseUntil: Date.now() + 60_000 }); await f.worker.tick();
  assert.equal(f.getReads(), 0);
  f.setState(undefined);
  delete process.env.RESEND_API_KEY; await f.worker.tick();
  process.env.RESEND_API_KEY = 're_test_only';
  t.mock.method(Date, 'now', () => PRO_OFFER_END); await f.worker.tick();
  f.worker.onModuleDestroy(); await f.worker.tick();
  assert.equal(f.getReads(), 0);
});
