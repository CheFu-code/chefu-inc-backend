import 'reflect-metadata';
import assert from 'node:assert/strict';
import { Logger } from '@nestjs/common';
import { test, type TestContext } from 'node:test';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { LegacyRetentionService } from './testing/legacy-retention.testing';
import { file, libraryFixture, owner } from './testing/library-fixture.testing';
import { cleanupShard, RETENTION_LEGACY_MS, RETENTION_POLL_MS } from './cloudence-work';
import { COLLECTION, QUOTA_COLLECTION } from './cloudence.constants';

const START = Date.parse('2026-12-10T00:00:00+02:00');
type Scenario = 'idle' | 'normal-10' | 'retry-one';

async function measure(t: TestContext, variant: 'old' | 'new', scenario: Scenario) {
  t.mock.timers.setTime(START);
  const f = libraryFixture();
  const count = scenario === 'idle' ? 0 : scenario === 'normal-10' ? 10 : 1;
  for (let index = 0; index < count; index++) {
    const id = `file_${index}`;
    f.records.set(`${COLLECTION}/${id}`, {
      ...file(id), isDeleted: true, retained: true, cleanupShard: cleanupShard(owner.uid),
      cleanupAfter: new Date(START - 1).toISOString(), purgeAfter: new Date(START - 1).toISOString(),
    });
  }
  f.records.set(`${QUOTA_COLLECTION}/owner`, {
    used: count * 10, document: { size: count * 10 }, image: { size: 0 }, audio: { size: 0 }, video: { size: 0 }, other: { size: 0 },
  });
  let attempts = 0;
  t.mock.method(f.r2, 'delete', async () => {
    attempts++;
    if (scenario === 'retry-one' && attempts === 1) throw Error('Mock storage unavailable');
  });
  const worker = variant === 'old'
    ? new LegacyRetentionService(f.firebase, f.billing, f.r2, f.cloudinary)
    : new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  // A deterministic starting shard and zero retry jitter make both workloads
  // reproducible. All files, quotas, failures, instance counts and clocks match.
  if (worker instanceof LegacyRetentionService) (worker as any).nextShard = cleanupShard(owner.uid);
  const interval = variant === 'old' ? 30000 : RETENTION_POLL_MS;
  for (let elapsed = 0; elapsed < 86400000; elapsed += interval) {
    t.mock.timers.setTime(START + elapsed);
    await worker.cleanup();
    if (worker instanceof CloudenceRetentionService && elapsed % RETENTION_LEGACY_MS === 0) await worker.cleanupLegacy();
  }
  assert.equal(attempts, count + (scenario === 'retry-one' ? 1 : 0));
  assert.equal(f.records.get(`${QUOTA_COLLECTION}/owner`).used, 0);
  const ops = f.operations;
  const sumPaths = (entries: Record<string, number>, prefix: string) => Object.entries(entries)
    .filter(([path]) => path.startsWith(prefix)).reduce((sum, [, value]) => sum + value, 0);
  return {
    variant, scenario, instances: 1, pollQueries: ops.queries.length,
    returnedDocumentReads: ops.queries.reduce((sum, query) => sum + query.returned, 0),
    pointReads: Object.values(ops.readsByPath).reduce((sum, value) => sum + value, 0),
    emptyQueryMinimumReads: ops.emptyQueryReads,
    documentReadUnits: ops.documentReads + ops.emptyQueryReads,
    estimatedIndexReadUnits: ops.estimatedIndexReads,
    estimatedTotalReadUnits: ops.documentReads + ops.emptyQueryReads + ops.estimatedIndexReads,
    writes: ops.writes,
    maintenanceReads: sumPaths(ops.readsByPath, 'cloudence_maintenance/'),
    maintenanceWrites: sumPaths(ops.writesByPath, 'cloudence_maintenance/'),
    fileReads: sumPaths(ops.readsByPath, `${COLLECTION}/`),
    fileWrites: sumPaths(ops.writesByPath, `${COLLECTION}/`),
    quotaReads: sumPaths(ops.readsByPath, `${QUOTA_COLLECTION}/`),
    quotaWrites: sumPaths(ops.writesByPath, `${QUOTA_COLLECTION}/`),
  };
}

void test('reproducible 24h old/new retention operation counts, including empty-query minima and separate index billing estimates', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: START });
  t.mock.method(Math, 'random', () => 0);
  t.mock.method(Logger.prototype, 'log', () => {});
  const results = [];
  for (const scenario of ['idle', 'normal-10', 'retry-one'] as const) {
    for (const variant of ['old', 'new'] as const) results.push(await measure(t, variant, scenario));
  }
  const oldIdle = results[0], newIdle = results[1];
  assert.equal(oldIdle.documentReadUnits, 30240, 'reproduces the prior mocked baseline');
  assert.equal(oldIdle.writes, 14400);
  assert.equal(newIdle.documentReadUnits, 336, '288 main + 24 legacy checkpoint reads + 24 legacy empty queries');
  assert.equal(newIdle.writes, 0);
  assert.deepEqual(results.map(row => row.documentReadUnits), [30240, 336, 30279, 375, 30245, 341]);
  assert.deepEqual(results.map(row => row.writes), [14400, 0, 14430, 30, 14405, 5]);
  assert.deepEqual(results.map(row => row.estimatedIndexReadUnits), [0, 0, 0, 0, 4, 1]);
  t.diagnostic(JSON.stringify(results, null, 2));
});
