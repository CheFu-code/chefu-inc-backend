import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { COLLECTION, QUOTA_COLLECTION } from './cloudence.constants';
import { RETENTION_BATCH, RETENTION_LEGACY_MS, RETENTION_POLL_MS } from './cloudence-work';
import { file, libraryFixture, owner } from './testing/library-fixture.testing';

const START = Date.parse('2026-12-10T00:00:00+02:00');
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  const f = libraryFixture();
  const retention = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  const seed = (id = 'file', patch: Record<string, unknown> = {}) => {
    f.records.set(`${COLLECTION}/${id}`, {
      ...file(id), isDeleted: true, retained: true, retentionKind: 'file',
      purgeAfter: new Date(START - 1).toISOString(), cleanupAfter: new Date(START - 1).toISOString(), ...patch,
    });
  };
  const stored = (id = 'file') => f.records.get(`${COLLECTION}/${id}`);
  const quota = (bytes: number) => f.records.set(`${QUOTA_COLLECTION}/${owner.uid}`, {
    used: bytes, image: { size: 0 }, document: { size: bytes }, video: { size: 0 }, audio: { size: 0 }, other: { size: 0 },
  });
  return { ...f, retention, seed, stored, quota };
}

void test('24h idle main polling costs exactly 288 empty-query reads and zero writes; hourly legacy adds 48 reads', async t => {
  const f = fixture(t);
  for (let tick = 0; tick < 288; tick++) {
    t.mock.timers.setTime(START + tick * RETENTION_POLL_MS);
    await f.retention.cleanup();
  }
  assert.equal(f.operations.queries.length, 288);
  assert.equal(f.operations.emptyQueryReads, 288);
  assert.equal(f.operations.documentReads, 0);
  assert.equal(f.operations.writes, 0);
  assert.equal(f.operations.estimatedIndexReads, 0);
  assert.deepEqual(f.operations.queries[0].orders, ['cleanupAfter']);
  assert.deepEqual(f.operations.queries[0].filters.map(([field, op]) => [field, op]), [['isDeleted', '=='], ['cleanupAfter', '<=']]);
  for (let hour = 0; hour < 24; hour++) await f.retention.cleanupLegacy();
  assert.equal(f.operations.emptyQueryReads, 312);
  assert.equal(f.operations.documentReads, 24);
  assert.equal(f.operations.writes, 0);
});

void test('startup schedules five-minute main polling and hourly legacy checks; disabled workers schedule nothing', t => {
  const f = fixture(t), intervals: number[] = [];
  const original = process.env.CLOUDENCE_RETENTION_WORKER_ENABLED;
  t.after(() => { f.retention.onModuleDestroy(); if (original === undefined) delete process.env.CLOUDENCE_RETENTION_WORKER_ENABLED; else process.env.CLOUDENCE_RETENTION_WORKER_ENABLED = original; });
  t.mock.method(globalThis, 'setInterval', (_fn: unknown, ms: number) => { intervals.push(ms); return { unref() {} }; });
  t.mock.method(globalThis, 'clearInterval', () => {});
  t.mock.method(globalThis, 'setTimeout', () => ({ unref() {} }));
  t.mock.method(globalThis, 'clearTimeout', () => {});
  process.env.CLOUDENCE_RETENTION_WORKER_ENABLED = 'false';
  f.retention.onModuleInit(); assert.equal(intervals.length, 0);
  delete process.env.CLOUDENCE_RETENTION_WORKER_ENABLED;
  f.retention.onModuleInit(); assert.deepEqual(intervals, [RETENTION_POLL_MS, RETENTION_LEGACY_MS]);
});

void test('an expired file and retained versions are deleted and accounted once, while recovery stays expired', async t => {
  const f = fixture(t);
  f.seed('parent', { versions: ['version'] });
  f.seed('version', { versionParentId: 'parent', cleanupAfter: undefined, purgeAfter: undefined });
  f.quota(20);
  await assert.rejects(f.retention.restore(owner, 'parent'), /no longer/);
  await f.retention.cleanup();
  assert.equal(f.deleted.length, 2);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
  const writes = f.operations.writes;
  await f.retention.cleanup();
  await f.retention.purge('parent', owner.uid);
  assert.equal(f.operations.writes, writes);
  assert.equal(f.deleted.length, 2);
});

void test('restore wins after a stale discovery snapshot; the transactional claim never deletes the restored file', async t => {
  const f = fixture(t);
  f.seed('file', { purgeAfter: new Date(START + 60000).toISOString() });
  f.quota(10);
  const purge = f.retention.purge.bind(f.retention);
  t.mock.method(f.retention, 'purge', async (...args: Parameters<typeof purge>) => {
    await f.retention.restore(owner, 'file');
    return purge(...args);
  });
  await f.retention.cleanup();
  assert.equal(f.stored().isDeleted, false);
  assert.equal(f.deleted.length, 0);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 10);
});

void test('two workers discover the same file; a live claim excludes the other worker and restore', async t => {
  const f = fixture(t); f.seed(); f.quota(10);
  let release!: () => void, entered!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let deletes = 0;
  t.mock.method(f.r2, 'delete', async () => { deletes++; entered(); await hold; });
  const replica = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  const runs = Promise.all([f.retention.cleanup(), replica.cleanup()]);
  await started;
  await assert.rejects(replica.restore(owner, 'file'), /no longer/);
  release(); await runs;
  assert.equal(deletes, 1);
  assert.equal(f.operations.queries.filter(query => query.selected?.includes('cleanupAfter') && query.returned === 1).length, 2);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
  assert.equal(f.operations.writesByPath[`${QUOTA_COLLECTION}/owner`], 1);
});

void test('storage failure backs off, survives restart, and legacy checks cannot move a retry ahead of its due time', async t => {
  const f = fixture(t); f.seed(); f.quota(10);
  let attempts = 0;
  t.mock.method(f.r2, 'delete', async () => { if (++attempts === 1) throw Error('Storage unavailable'); });
  await f.retention.cleanup();
  const retryAt = Date.parse(f.stored().cleanupAfter), deadline = f.stored().purgeAfter;
  assert.ok(retryAt >= START + 60000 && retryAt <= START + 70000);
  assert.equal(f.stored().purgeAttempts, 1);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 10);
  const replica = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  t.mock.timers.setTime(retryAt - 1);
  await replica.cleanup(); await replica.cleanupLegacy();
  // Recheck a stale candidate directly too: the claim must honor cleanupAfter.
  await replica.purge('file', undefined, true);
  assert.equal(attempts, 1); assert.equal(f.stored().purgeAfter, deadline);
  await assert.rejects(replica.restore(owner, 'file'), /no longer/);
  t.mock.timers.setTime(retryAt);
  await replica.cleanup(); await replica.cleanup();
  assert.equal(attempts, 2);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
  assert.equal(f.operations.writesByPath[`${QUOTA_COLLECTION}/owner`], 1);
});

void test('a crashed claim remains excluded until its deadline, then an idempotent storage retry completes once', async t => {
  const f = fixture(t);
  f.seed('file', { isPurging: true, purgeLeaseToken: 'crashed-instance', purgeLeaseUntil: START + 120000,
    cleanupAfter: new Date(START + 120000).toISOString() });
  f.quota(10);
  await f.retention.cleanup(); assert.equal(f.deleted.length, 0);
  await f.retention.cleanupLegacy(); assert.equal(f.deleted.length, 0);
  t.mock.timers.setTime(START + RETENTION_POLL_MS);
  await f.retention.cleanup(); await f.retention.cleanup();
  assert.equal(f.deleted.length, 1);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
  assert.equal(f.operations.writesByPath[`${QUOTA_COLLECTION}/owner`], 1);
});

void test('storage success followed by a lost completion transaction retries idempotently and decrements quota once', async t => {
  const f = fixture(t); f.seed(); f.quota(10);
  const runTransaction = f.db.runTransaction.bind(f.db);
  let transactions = 0, providerCalls = 0;
  const storedKeys = new Set(['cloudence/owner/file']);
  t.mock.method(f.db, 'runTransaction', async (...args: any[]) => {
    if (++transactions === 2) throw Error('Process lost before completion commit');
    return runTransaction(...args);
  });
  t.mock.method(f.r2, 'delete', async (key: string) => { providerCalls++; storedKeys.delete(key); });
  await f.retention.cleanup();
  assert.equal(storedKeys.size, 0);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 10);
  t.mock.timers.setTime(START + RETENTION_POLL_MS);
  const replica = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  await replica.cleanup(); await replica.cleanup();
  assert.equal(providerCalls, 2);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
  assert.equal(f.operations.writesByPath[`${QUOTA_COLLECTION}/owner`], 1);
});

void test('legacy pagination reaches old files behind modern retries, survives restart, and writes no unchanged checkpoint', async t => {
  const f = fixture(t);
  for (let index = 0; index < 50; index++) f.seed(`a_retry_${index}`, { cleanupAfter: new Date(START + 86400000).toISOString() });
  for (let index = 0; index < 51; index++) f.seed(`z_legacy_${String(index).padStart(2, '0')}`, { cleanupAfter: undefined, cleanupShard: 9 });
  f.quota(1010);
  await f.retention.cleanupLegacy(); assert.equal(f.deleted.length, 0);
  const replica = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  t.mock.timers.setTime(START + RETENTION_LEGACY_MS);
  await replica.cleanupLegacy(); assert.equal(f.deleted.length, 50);
  t.mock.timers.setTime(START + 2 * RETENTION_LEGACY_MS);
  await replica.cleanupLegacy(); assert.equal(f.deleted.length, 51);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 500);
  assert.equal(f.operations.writesByPath['cloudence_maintenance/retention-legacy'], 3);
  assert.equal(f.operations.documentReads + f.operations.emptyQueryReads, 260);
  assert.equal(f.operations.estimatedIndexReads, 3);
  assert.equal(f.operations.writes, 156);
  // The remaining page contains retries only. It may advance once, then reset;
  // unchanged short pages after that must not keep writing progress.
  await replica.cleanupLegacy(); await replica.cleanupLegacy();
  const writes = f.operations.writes;
  const next = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  // A genuinely empty collection with an empty checkpoint causes zero writes.
  f.records.clear(); await next.cleanupLegacy(); await next.cleanupLegacy();
  assert.equal(f.operations.writes, writes);
});

void test('a backlog is bounded to 100 roots per main tick and drains in five-minute pages', async t => {
  const f = fixture(t);
  for (let index = 0; index < RETENTION_BATCH + 1; index++) f.seed(`file_${index}`);
  f.quota(1010);
  await f.retention.cleanup(); assert.equal(f.deleted.length, RETENTION_BATCH);
  assert.equal(f.operations.queries.length, 1);
  assert.equal(f.operations.queries[0].limit, RETENTION_BATCH);
  t.mock.timers.setTime(START + RETENTION_POLL_MS);
  await f.retention.cleanup(); assert.equal(f.deleted.length, 101);
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
});
