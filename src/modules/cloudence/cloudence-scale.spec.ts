import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceReportCacheService } from './cloudence-report-cache.service';
import { CloudenceInsightsService } from './cloudence-insights.controller';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { CloudenceLinksService } from './cloudence-links.service';
import { cleanupShard } from './cloudence-work';
import { COLLECTION } from './cloudence.constants';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
test('1,000 concurrent report requests share one scan; a second instance uses the persisted report', async () => {
  const f = libraryFixture(), cache = new CloudenceReportCacheService(f.firebase);
  let scans = 0;
  const build = async () => { scans++; return { scannedAt: 'today', activeBytes: 10 }; };
  const reports = await Promise.all(Array.from({ length: 1000 }, () => cache.load(owner.uid, build)));
  assert.equal(scans, 1); assert.equal(reports.length, 1000);
  const replica = new CloudenceReportCacheService(f.firebase);
  assert.equal((await replica.load(owner.uid, build)).activeBytes, 10); assert.equal(scans, 1);
  const insights = new CloudenceInsightsService(f.firebase, f.billing, cache);
  f.plan = 'free'; await assert.rejects(insights.scan(owner), /Pro Plus/);
});
test('cross-instance leases suppress simultaneous scans and serve stale statistics during a rebuild', async () => {
  const f = libraryFixture(), first = new CloudenceReportCacheService(f.firebase), other = new CloudenceReportCacheService(f.firebase);
  const entered = deferred<void>(), result = deferred<Record<string, unknown>>();
  const pending = first.load(owner.uid, async () => { entered.resolve(); return result.promise; });
  await entered.promise;
  await assert.rejects(other.load(owner.uid, async () => { throw Error('Must not scan'); }), /being prepared/);
  result.resolve({ activeBytes: 10 }); await pending;
  const stored = [...f.records.values()].find(value => value.report);
  stored.freshUntil = Date.now() - 1;
  const enteredAgain = deferred<void>(), resultAgain = deferred<Record<string, unknown>>();
  const pendingAgain = other.load(owner.uid, async () => { enteredAgain.resolve(); return resultAgain.promise; });
  await enteredAgain.promise;
  const third = new CloudenceReportCacheService(f.firebase);
  const stale = await third.load(owner.uid, async () => { throw Error('Must not scan'); });
  assert.equal(stale.stale, true); assert.equal(stale.activeBytes, 10);
  resultAgain.resolve({ activeBytes: 20 }); await pendingAgain;
});
test('report overload bounds scans and avoids an unbounded work queue', async () => {
  const f = libraryFixture(), cache = new CloudenceReportCacheService(f.firebase), finish = deferred<Record<string, unknown>>();
  let active = 0, maximum = 0;
  const pending = Array.from({ length: 20 }, (_, index) => cache.load(`owner-${index}`, async () => {
    active++; maximum = Math.max(maximum, active); try { return await finish.promise; } finally { active--; }
  }));
  // Attach rejection handlers immediately; overload should fail promptly.
  const all = Promise.allSettled(pending);
  await new Promise(resolve => setImmediate(resolve));
  finish.resolve({ activeBytes: 0 });
  const results = await all;
  assert.equal(maximum, 2); assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
});
test('trash uses bounded projected cursor pages, including tied dates and a deleted boundary record', async () => {
  const f = libraryFixture(), retention = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  const date = new Date(Date.now() + 86400000).toISOString();
  for (let index = 0; index < 130; index++) {
    const id = `file_${String(index).padStart(3, '0')}`;
    f.records.set(`${COLLECTION}/${id}`, { ...file(id), isDeleted: true, retained: true, retentionKind: 'file', purgeAfter: date });
  }
  f.records.set(`${COLLECTION}/foreign`, { ...file('foreign'), ownerId: stranger.uid, isDeleted: true, retained: true, retentionKind: 'file', purgeAfter: date });
  const first = await retention.list(owner);
  assert.equal(first.files.length, 50); assert.ok(first.nextCursor);
  f.records.delete(`${COLLECTION}/${first.files.at(-1)!.id}`);
  const second = await retention.list(owner, first.nextCursor!);
  const third = await retention.list(owner, second.nextCursor!);
  assert.equal(third.nextCursor, null);
  assert.equal(new Set([...first.files, ...second.files, ...third.files].map(item => item.id)).size, 130);
  await assert.rejects(retention.list(stranger, first.nextCursor!), /cursor/);
  assert.ok(f.operations.queries.every(query => query.limit === 51 && query.returned <= 51));
  assert.ok(f.operations.queries.every(query => !query.selected?.includes('storageKey')));
});
test('a live purge lease prevents duplicate provider deletion across instances', async () => {
  const f = libraryFixture();
  f.records.set(`${COLLECTION}/file`, { ...file(), isDeleted: true, retained: true });
  const entered = deferred<void>(), finish = deferred<void>(); let deletes = 0;
  (f.r2 as any).delete = async () => { deletes++; entered.resolve(); await finish.promise; };
  const a = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  const b = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  const running = a.purge('file', owner.uid); await entered.promise;
  await assert.rejects(b.purge('file', owner.uid), /already running/);
  finish.resolve(); await running; assert.equal(deletes, 1);
});
test('shard leases stop replica duplication and failed objects back off without starving other jobs', async () => {
  const f = libraryFixture(), past = new Date(Date.now() - 1).toISOString();
  for (const id of ['bad', 'good']) f.records.set(`${COLLECTION}/${id}`, { ...file(id), isDeleted: true, retained: true,
    cleanupShard: cleanupShard(owner.uid), purgeAfter: past, cleanupAfter: past });
  let attempts = 0;
  (f.r2 as any).delete = async (key: string) => { attempts++; if (key.endsWith('/bad')) throw Error('Storage unavailable'); };
  const a = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  const b = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  (a as any).nextShard = cleanupShard(owner.uid); (b as any).nextShard = cleanupShard(owner.uid);
  const results = await Promise.all([a.cleanup(), b.cleanup()]);
  assert.equal(attempts, 2); assert.equal(results.reduce((total, value) => total + (value?.processed || 0), 0), 1);
  const failed = f.records.get(`${COLLECTION}/bad`);
  assert.ok(Date.parse(failed.cleanupAfter) > Date.now()); assert.equal(failed.purgeAfter, past);
  assert.equal(failed.purgeAttempts, 1); assert.equal(f.records.get(`${COLLECTION}/good`).storageDeletionStatus, 'complete');
});
test('scrypt admission bounds expensive hashing under a burst', async () => {
  const f = libraryFixture(), links = new CloudenceLinksService(f.firebase, f.billing, f.limits);
  const results = await Promise.allSettled(Array.from({ length: 20 }, () => (links as any).hashPassword('valid-password', 'salt')));
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 2);
  assert.equal((links as any).activeHashes, 0);
});

test('legacy uncounted deletions do not subtract live storage again, and completed tombstones receive TTL', async () => {
  const f = libraryFixture();
  f.records.set(`${COLLECTION}/legacy`, { ...file('legacy', 100), isDeleted: true, storageDeletionStatus: 'pending' });
  f.records.set(`${COLLECTION}/live`, file('live', 10));
  const retention = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  await retention.purge('legacy', owner.uid);
  assert.equal(f.records.get('cloudence_quotas/owner').used, 10);
  assert.ok(f.records.get(`${COLLECTION}/legacy`).metadataExpiresAt.toMillis() > Date.now());
  assert.equal(f.records.get(`${COLLECTION}/live`).metadataExpiresAt, undefined);
});

test('legacy cleanup checkpoints advance past sharded retries instead of repeatedly scanning the first page', async () => {
  const f = libraryFixture(), past = new Date(Date.now() - 1).toISOString();
  for (let index = 0; index < 50; index++) {
    const id = `new_${String(index).padStart(3, '0')}`;
    f.records.set(`${COLLECTION}/${id}`, { ...file(id), isDeleted: true, retained: true, purgeAfter: past,
      cleanupShard: cleanupShard(owner.uid), cleanupAfter: new Date(Date.now() + 3600000).toISOString() });
  }
  f.records.set(`${COLLECTION}/zzz_legacy`, { ...file('zzz_legacy'), isDeleted: true, retained: true, purgeAfter: past });
  const retention = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  await retention.cleanup(); assert.equal(f.deleted.length, 0);
  f.records.get('cloudence_maintenance/retention-legacy').leaseUntil = 0;
  await retention.cleanup(); assert.deepEqual(f.deleted, ['cloudence/owner/zzz_legacy']);
});
