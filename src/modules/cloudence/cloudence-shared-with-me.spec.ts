import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceService } from './cloudence.service';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { COLLECTION } from './cloudence.constants';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';
import { CloudenceBookmarksService } from './cloudence-bookmarks.service';
import { CloudenceArchivesService } from './cloudence-archives.service';

function fixture() {
  const f = libraryFixture();
  const service = Object.create(CloudenceService.prototype) as CloudenceService;
  Object.assign(service, { firebaseAdmin: f.firebase, folders: new CloudenceFoldersService(f.firebase), withOwnerProfiles: async (files: unknown[]) => files });
  const add = (id: string, extra = {}) => f.records.set(`${COLLECTION}/${id}`, { ...file(id), users: [stranger.email, 'other@example.test'], ...extra });
  return { f, service, add };
}

test('received listing only exposes active incoming shares with recipient-safe metadata', async () => {
  const { add, service } = fixture();
  add('active');
  add('expired', { shareExpiresAt: '2000-01-01' });
  add('override', { shareExpiresAt: '2000-01-01', shareExpiresAtByUser: { [stranger.email]: null } });
  add('recipient-expired', { shareExpiresAtByUser: { [stranger.email]: '2000-01-01' } });
  add('deleted', { isDeleted: true });
  add('purging', { isPurging: true });
  add('version', { versionParentId: 'active' });
  add('owned', { ownerId: stranger.uid });
  add('unshared', { users: [owner.email] });
  const result = await service.sharedWithMe({ ...stranger, email: stranger.email.toUpperCase() });
  assert.deepEqual(result.documents.map(value => value.id), ['active', 'override']);
  for (const value of result.documents) {
    assert.equal(value.isOwner, false);
    assert.deepEqual(value.users, []);
    assert.equal('email' in value.owner, false);
    assert.equal('shareExpiresAtByUser' in value, false);
    assert.equal('storageKey' in value, false);
  }
  assert.equal(result.documents.find(value => value.id === 'override')?.shareExpiresAt, undefined);
  assert.deepEqual((await service.sharedWithMe({ uid: 'outsider', email: 'outsider@example.test', roles: [] })).documents, []);
});

test('cursor pages advance past expired shares without reading owned files or repeating rows', async () => {
  const { add, service, f } = fixture();
  for (let index = 0; index < 100; index++) add(`file-${String(index).padStart(3, '0')}`, { shareExpiresAt: '2000-01-01' });
  add('file-100');
  const first = await service.sharedWithMe(stranger);
  assert.deepEqual(first.documents, []);
  assert.equal(first.nextCursor, 'file-099');
  const second = await service.sharedWithMe(stranger, first.nextCursor!);
  assert.deepEqual(second.documents.map(value => value.id), ['file-100']);
  assert.equal(second.nextCursor, null);
  const filesQueries = f.operations.queries.filter(query => query.path === COLLECTION);
  assert.equal(filesQueries.length, 2);
  assert.ok(filesQueries.every(query => query.limit === 101 && query.filters[0][0] === 'users'));
  await assert.rejects(service.sharedWithMe(stranger, '../invalid'), /Invalid shared files page/);
  assert.deepEqual(await service.sharedWithMe({ ...stranger, email: '' }), { documents: [], nextCursor: null, sharedFolders: [], nextFolderCursor: null });
});

test('folder grants include future owner files, permit downloads and ZIPs, and do not reshare third-party files', async () => {
  const { f, service, add } = fixture();
  const folders = new CloudenceFoldersService(f.firebase);
  const folder = { id: 'project', name: 'Project', section: 'documents', createdAt: '2026-01-01' };
  f.records.set('cloudenceFolders/owner', { folders: [folder], placements: { existing: 'project', third: 'project' } });
  add('existing', { users: [] });
  add('third', { users: [], ownerId: 'another-owner' });
  await folders.share(owner, 'project', [stranger.email.toUpperCase()]);
  const received = await service.sharedWithMe(stranger);
  assert.equal(received.sharedFolders[0].name, 'Project');
  assert.equal('sharedWith' in received.sharedFolders[0], false);
  assert.deepEqual((await service.sharedFolderFiles(stranger, 'project')).documents.map(value => value.id), ['existing']);
  assert.equal((await service.getDownloadUrl(stranger, 'existing')).name, 'report.txt');
  await assert.rejects(service.getDownloadUrl(stranger, 'third'), /access/);
  add('future', { users: [] });
  f.records.get('cloudenceFolders/owner').placements.future = 'project';
  assert.deepEqual((await service.sharedFolderFiles(stranger, 'project')).documents.map(value => value.id), ['existing', 'future']);
  const archives = new CloudenceArchivesService(f.firebase, folders, service);
  assert.equal((await archives.prepare(stranger, { folderId: 'project' })).documents.length, 2);
  const bookmarks = new CloudenceBookmarksService(f.firebase, folders, service);
  await bookmarks.set(stranger, 'starred', 'existing', true);
  assert.equal((await bookmarks.starredFiles(stranger)).documents[0].id, 'existing');
  assert.deepEqual((await service.sharedWithMe({ uid: 'outsider', email: 'outsider@example.test', roles: [] })).sharedFolders, []);
  await assert.rejects(folders.share(stranger, 'project', ['someone@example.test']), /not found/);
});

test('moving files or revoking a folder removes inherited access while independent file shares survive', async () => {
  const { f, service, add } = fixture();
  const folders = new CloudenceFoldersService(f.firebase);
  f.records.set('cloudenceFolders/owner', { folders: [{ id: 'project', name: 'Project', section: 'documents', createdAt: '2026-01-01' }], placements: { inherited: 'project', direct: 'project' } });
  add('inherited', { users: [] }); add('direct');
  await folders.share(owner, 'project', [stranger.email]);
  await folders.moveMany(stranger, ['inherited'], null); // Recipient can organize, not mutate the owner's placement.
  assert.equal(f.records.get('cloudenceFolders/owner').placements.inherited, 'project');
  await folders.moveMany(owner, ['inherited'], null);
  await assert.rejects(service.getDownloadUrl(stranger, 'inherited'), /access/);
  await folders.moveMany(owner, ['inherited'], 'project');
  await folders.share(owner, 'project', []);
  await assert.rejects(service.getDownloadUrl(stranger, 'inherited'), /access/);
  assert.equal((await service.getDownloadUrl(stranger, 'direct')).name, 'report.txt');
  await assert.rejects(service.sharedFolderFiles(stranger, 'project'), /not found/);
  assert.deepEqual((await folders.received(stranger)).folders, []);
  await folders.share(owner, 'project', [stranger.email]);
  await folders.save(owner, { id: 'project', remove: true });
  await assert.rejects(service.getDownloadUrl(stranger, 'inherited'), /access/);
  await assert.rejects(folders.share(owner, 'missing', [stranger.email]), /not found/);
  for (const users of [['bad'], [owner.email], new Array(51).fill(stranger.email)]) {
    await assert.rejects(folders.share(owner, 'project', users), /valid|up to/);
  }
});
