import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import { CloudenceSharingDashboardService } from './cloudence-sharing-dashboard.service';
import { CloudenceService } from './cloudence.service';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { COLLECTION, LINK_COLLECTION } from './cloudence.constants';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';

function fixture() {
  const f = libraryFixture();
  const files = Object.create(CloudenceService.prototype) as CloudenceService;
  const service = new CloudenceSharingDashboardService(f.firebase, files, new CloudenceFoldersService(f.firebase), f.billing);
  const add = (id: string, extra = {}) => f.records.set(`${COLLECTION}/${id}`, { ...file(id), users: [], ...extra });
  const link = (id: string, extra = {}) => f.records.set(`${LINK_COLLECTION}/${id}`, {
    ownerId: owner.uid, fileId: 'direct', createdAt: '2026-01-01', expiresAt: Timestamp.fromMillis(Date.now() + 86400000),
    downloads: 3, maxDownloads: 10, revoked: false, passwordHash: 'never-expose-hash', salt: 'never-expose-salt', ...extra,
  });
  return { f, service, add, link };
}

test('outgoing files and folders are owner-scoped, include inherited access and retain per-recipient expirations', async () => {
  const { f, add, service } = fixture();
  add('direct', { users: [stranger.email], shareExpiresAtByUser: { [stranger.email]: null } });
  add('inherited'); add('linked', { protectedLinkRevision: 1 }); add('private');
  add('deleted', { isDeleted: true, users: [stranger.email] });
  add('other', { ownerId: stranger.uid, users: [owner.email] });
  f.records.set('cloudenceFolders/owner', { folders: [{ id: 'project', name: 'Project', section: 'documents', sharedWith: [stranger.email], createdAt: '2026-01-01' }], placements: { inherited: 'project' } });
  const result = await service.read(owner, 'files');
  assert.deepEqual(result.documents.map(value => value.id), ['direct', 'inherited', 'linked']);
  assert.deepEqual(result.documents[0].shareExpiresAtByUser, { [stranger.email]: null });
  assert.equal(result.documents[1].folderId, 'project');
  assert.equal(result.documents[2].hasProtectedLinks, true);
  assert.ok(result.documents.every(value => !('storageKey' in value) && value.isOwner));
  assert.equal((await service.read(owner, 'folders')).folders[0].name, 'Project');
  assert.deepEqual((await service.read(stranger, 'folders')).folders, []);
  assert.deepEqual((await service.read(stranger, 'files')).documents.map(value => value.id), ['other']);
  await assert.rejects(service.read(owner, 'unknown'), /valid sharing view/);
  await assert.rejects(service.read(owner, 'files', '../invalid'), /Invalid sharing page/);
});

test('protected-link history reports actual states and sessions without exposing credentials or another owner', async () => {
  const { f, add, link, service } = fixture();
  add('direct'); add('foreign', { ownerId: stranger.uid, name: 'Private name' });
  link('active'); link('revoked', { revoked: true }); link('expired', { expiresAt: Timestamp.fromMillis(1) });
  link('exhausted', { downloads: 10 }); link('missing', { fileId: 'missing' });
  link('foreign-file', { fileId: 'foreign' }); link('other-owner', { ownerId: stranger.uid });
  const result = await service.read(owner, 'links');
  const statuses = Object.fromEntries(result.links.map(value => [value.id, value.status]));
  assert.deepEqual(statuses, { active: 'active', exhausted: 'limit-reached', expired: 'expired', 'foreign-file': 'unavailable', missing: 'unavailable', revoked: 'revoked' });
  assert.equal(result.links.find(value => value.id === 'active')?.downloads, 3);
  assert.equal(result.links.find(value => value.id === 'foreign-file')?.fileName, 'File unavailable');
  assert.ok(!JSON.stringify(result).includes('never-expose'));
  assert.ok(!JSON.stringify(result).includes('passwordHash'));
  assert.ok(!JSON.stringify(result).includes('Private name'));
  f.plan = 'free';
  assert.equal((await service.read(owner, 'links')).links.find(value => value.id === 'active')?.status, 'plan-inactive');
});

test('cursor pages reach shares beyond the first hundred owned files and retain historical links', async () => {
  const { add, link, service, f } = fixture();
  for (let index = 0; index < 100; index++) add(`file-${String(index).padStart(3, '0')}`);
  add('file-100', { users: [stranger.email] });
  const first = await service.read(owner, 'files');
  assert.equal(first.documents.length, 0);
  assert.equal(first.nextCursor, 'file-099');
  const second = await service.read(owner, 'files', first.nextCursor!);
  assert.equal(second.documents[0].id, 'file-100');
  assert.equal(second.nextCursor, null);
  for (let index = 0; index < 101; index++) link(String(index).padStart(64, '0'), { fileId: 'file-100', revoked: true });
  const history = await service.read(owner, 'links');
  const next = await service.read(owner, 'links', history.nextCursor!);
  assert.equal(history.links.length, 100); assert.equal(next.links.length, 1);
  assert.equal(next.nextCursor, null);
  assert.ok(f.operations.queries.every(query => query.limit === 101 && query.filters[0][0] === 'ownerId'));
});
