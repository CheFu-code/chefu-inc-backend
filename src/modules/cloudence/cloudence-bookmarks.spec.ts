import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceBookmarksService, BOOKMARK_COLLECTION } from './cloudence-bookmarks.service';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { CloudenceService } from './cloudence.service';
import { COLLECTION } from './cloudence.constants';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';

function fixture() {
  const f = libraryFixture();
  const folders = new CloudenceFoldersService(f.firebase);
  // Exercise the real public DTO without constructing storage/billing dependencies.
  const files = Object.create(CloudenceService.prototype) as CloudenceService;
  const service = new CloudenceBookmarksService(f.firebase, folders, files);
  f.records.set(`${COLLECTION}/file`, file());
  f.records.set('cloudenceFolders/owner', { folders: [{ id: 'folder', name: 'Work', section: 'documents', createdAt: '2026-01-01' }], placements: { file: 'folder' } });
  return { f, service };
}

test('stars and pins are account-private, validate access, and need no paid plan', async () => {
  const { f, service } = fixture();
  f.plan = 'free';
  await service.set(owner, 'starred', 'file', true);
  await service.set(owner, 'pinned', 'folder', true);
  assert.deepEqual((await service.read(owner)).starred, ['file']);
  assert.deepEqual((await service.read(owner)).pinned, ['folder']);
  assert.deepEqual((await service.read(stranger)).starred, []);
  await assert.rejects(service.set(stranger, 'starred', 'file', true), /permission/);
  await assert.rejects(service.set(stranger, 'pinned', 'folder', true), /not found/);
  for (const [kind, id, enabled] of [['starred', '../file', true], ['starred', '__proto__', true], ['starred', 'file', 'true'], ['wrong', 'file', true]]) {
    await assert.rejects(service.set(owner, kind, id, enabled), /valid/);
  }
});

test('concurrent updates preserve other bookmarks and repeated writes are idempotent', async () => {
  const { f, service } = fixture();
  await Promise.all([service.set(owner, 'starred', 'file', true), service.set(owner, 'pinned', 'folder', true)]);
  const writes = f.operations.writes;
  await service.set(owner, 'starred', 'file', true);
  assert.equal(f.operations.writes, writes);
  assert.deepEqual(f.records.get(`${BOOKMARK_COLLECTION}/owner`), { starred: ['file'], pinned: ['folder'] });
  f.records.delete(`${COLLECTION}/file`);
  await service.set(owner, 'starred', 'file', false);
  assert.deepEqual((await service.read(owner)).starred, []);
  assert.deepEqual((await service.read(owner)).pinned, ['folder']);
});

test('shared stars recheck expiration, revocation and deletion; response strips private metadata', async () => {
  const { f, service } = fixture();
  const friend = { ...stranger, email: 'friend@example.test' };
  await service.set(friend, 'starred', 'file', true);
  const result = await service.starredFiles(friend);
  assert.equal(result.documents.length, 1);
  assert.deepEqual(result.documents[0].users, []);
  assert.equal('ownerId' in result.documents[0], false);
  assert.equal('storageKey' in result.documents[0], false);
  assert.equal('email' in result.documents[0].owner, false);
  f.records.set(`${COLLECTION}/file`, { ...file(), shareExpiresAt: '2020-01-01T00:00:00Z' });
  assert.equal((await service.starredFiles(friend)).documents.length, 0);
  f.records.set(`${COLLECTION}/file`, { ...file(), users: [] });
  assert.equal((await service.starredFiles(friend)).documents.length, 0);
  f.records.set(`${COLLECTION}/file`, { ...file(), isDeleted: true });
  assert.equal((await service.starredFiles(friend)).documents.length, 0);
  await service.set(friend, 'starred', 'file', false);
});

test('starred pagination is bounded and deleted pins do not consume pin capacity', async () => {
  const { f, service } = fixture();
  const ids = Array.from({ length: 101 }, (_, i) => `f${i}`);
  for (const id of ids) f.records.set(`${COLLECTION}/${id}`, file(id));
  f.records.set(`${BOOKMARK_COLLECTION}/owner`, { starred: ids, pinned: Array.from({ length: 100 }, (_, i) => `removed${i}`) });
  const first = await service.starredFiles(owner);
  assert.equal(first.documents.length, 100);
  assert.equal(first.nextOffset, 100);
  assert.equal((await service.starredFiles(owner, 100)).documents.length, 1);
  assert.equal((await service.starredFiles(owner, 100)).nextOffset, null);
  await assert.rejects(service.starredFiles(owner, -1), /offset/);
  await service.set(owner, 'pinned', 'folder', true);
  assert.deepEqual((await service.read(owner)).pinned, ['folder']);
});
