import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { CloudenceVersionsService } from './cloudence-versions.service';
import { writeVersion } from './cloudence-versions';
import { readCloudenceQuota } from './cloudence-quota';
import { COLLECTION, LINK_COLLECTION, QUOTA_COLLECTION } from './cloudence.constants';
import { analyzeInsights } from './cloudence-insights.controller';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';
import { cleanupShard } from './cloudence-work';

function setup() {
  const f = libraryFixture(); f.records.set(`${COLLECTION}/file`, file());
  const retention = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  (retention as any).nextShard = cleanupShard(owner.uid);
  const versions = new CloudenceVersionsService(f.firebase, f.billing, retention);
  const quota = () => f.db.runTransaction((tx: any) => readCloudenceQuota(f.db, tx, owner.uid));
  return { f, retention, versions, quota };
}
test('paid deletion retains quota, revokes links and sharing, and recovery keeps links revoked', async () => {
  const { f, retention, quota } = setup(); f.plan = '50gb';
  f.records.set('cloudenceFolders/owner', { folders: [], placements: { file: 'folder' } });
  f.records.set(`${LINK_COLLECTION}/link`, { ownerId: owner.uid, fileId: 'file', revoked: false, expiresAt: Timestamp.fromMillis(Date.now() + 86400000) });
  await assert.rejects(retention.trash(stranger, 'file'), /owner/);
  assert.equal((await retention.trash(owner, 'file')).recoveryDays, 7);
  assert.equal((await quota()).used, 10); assert.equal(f.deleted.length, 0);
  assert.equal(f.records.get(`${LINK_COLLECTION}/link`).revoked, true);
  assert.deepEqual(f.records.get(`${COLLECTION}/file`).users, []);
  assert.deepEqual(f.records.get('cloudenceFolders/owner').placements, {});
  await retention.restore(owner, 'file');
  assert.equal((await quota()).used, 10);
  assert.deepEqual(f.records.get(`${COLLECTION}/file`).users, []);
  assert.equal(f.records.get(`${LINK_COLLECTION}/link`).revoked, true);
});
test('free files purge immediately; concurrent retries decrement quota once', async () => {
  const { f, retention, quota } = setup(); f.plan = 'free';
  await retention.trash(owner, 'file');
  assert.equal((await quota()).used, 0);
  await Promise.all([retention.purge('file', owner.uid), retention.purge('file', owner.uid)]);
  assert.equal((await quota()).used, 0);
  await assert.rejects(retention.restore(owner, 'file'), /no longer/);
});
test('failed deletion remains accounted for and cannot be restored during purge', async () => {
  const { f, retention, quota } = setup();
  await retention.trash(owner, 'file'); f.failDelete = true;
  await assert.rejects(retention.purge('file', owner.uid), /unavailable/);
  assert.equal((await quota()).used, 10);
  await assert.rejects(retention.restore(owner, 'file'), /no longer/);
  f.failDelete = false; await retention.purge('file', owner.uid);
  assert.equal((await quota()).used, 0);
});
test('expiry prevents recovery and cleanup removes parent and retained versions', async () => {
  const { f, retention, quota } = setup();
  await f.db.runTransaction((tx: any) => writeVersion(f.db, tx, owner.uid, { ...file(), size: 20, storageKey: 'cloudence/new' }));
  assert.equal((await quota()).used, 30);
  await retention.trash(owner, 'file');
  f.records.get(`${COLLECTION}/file`).purgeAfter = new Date(Date.now() - 1).toISOString();
  f.records.get(`${COLLECTION}/file`).cleanupAfter = new Date(Date.now() - 1).toISOString();
  await assert.rejects(retention.restore(owner, 'file'), /no longer/);
  await retention.cleanup(); assert.equal((await quota()).used, 0); assert.equal(f.deleted.length, 2);
});
test('versions keep five snapshots, prevent foreign access, and swap bytes without quota changes', async () => {
  const { f, retention, versions, quota } = setup();
  for (let index = 0; index < 7; index++) await f.db.runTransaction((tx: any) => writeVersion(f.db, tx, owner.uid, { ...file(), size: 20 + index, storageKey: `cloudence/${index}` }));
  assert.equal((await versions.list(owner, 'file')).versions.length, 5);
  await assert.rejects(versions.list(stranger, 'file'), /owner/);
  const id = f.records.get(`${COLLECTION}/file`).versions[0], before = (await quota()).used;
  const previousSize = f.records.get(`${COLLECTION}/${id}`).size;
  await versions.restore(owner, 'file', id);
  assert.equal(f.records.get(`${COLLECTION}/file`).size, previousSize);
  assert.equal((await quota()).used, before);
  f.plan = '50gb'; await assert.rejects(versions.restore(owner, 'file', id), /Pro Plus/);
  await versions.remove(owner, 'file', id);
  assert.ok((await quota()).used < before);
  await retention.cleanup();
  const expired = [...f.records.values()].filter(value => value.versionParentId && value.storageDeletionStatus === 'complete');
  assert.equal(expired.length, 3);
  assert.ok(f.records.has(`${QUOTA_COLLECTION}/owner`));
});
test('insights separate current, deleted and version bytes and expose only safe file fields', () => {
  const report = analyzeInsights([file(), { ...file('trash', 20), isDeleted: true, retained: true },
    { ...file('version', 30), isDeleted: true, retained: true, versionParentId: 'file' },
    { ...file('complete', 40), isDeleted: true, retained: false, storageDeletionStatus: 'complete' }], true);
  assert.equal(report.activeBytes, 10); assert.equal(report.trashBytes, 20); assert.equal(report.versionBytes, 30);
  assert.equal(report.categories.find(item => item.type === 'document')?.count, 1);
  assert.equal(report.truncated, true); assert.deepEqual(Object.keys(report.largestFiles[0]).sort(), ['id', 'name', 'size']);
});
