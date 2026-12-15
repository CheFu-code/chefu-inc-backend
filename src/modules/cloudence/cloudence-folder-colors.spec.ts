import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { libraryFixture, owner, stranger } from './testing/library-fixture.testing';

function fixture() {
  const f = libraryFixture();
  f.records.set('cloudenceFolders/owner', {
    folders: [{ id: 'work', name: 'Work', section: 'documents', createdAt: '2026-01-01' }], placements: {},
  });
  return { f, service: new CloudenceFoldersService(f.firebase) };
}

test('folder color changes persist, survive renames, reset and skip redundant writes', async () => {
  const { f, service } = fixture();
  const colored = await service.save(owner, { id: 'work', color: '#7C3AED' });
  assert.equal(colored.folders[0].color, '#7c3aed');
  assert.equal(colored.folders[0].name, 'Work');
  const writes = f.operations.writes;
  await service.save(owner, { id: 'work', color: '#7c3aed' });
  assert.equal(f.operations.writes, writes);
  const renamed = await service.save(owner, { id: 'work', name: 'Projects' });
  assert.equal(renamed.folders[0].color, '#7c3aed');
  assert.equal(renamed.folders[0].name, 'Projects');
  const reset = await service.save(owner, { id: 'work', color: null });
  assert.equal('color' in reset.folders[0], false);
  assert.equal((await service.read(owner)).folders[0].name, 'Projects');
});

test('folder colors validate input and cannot modify another account', async () => {
  const { f, service } = fixture();
  for (const color of ['red', '#123', '#ffffff00', 'url(https://example.test)', 123, {}, '']) {
    await assert.rejects(service.save(owner, { id: 'work', color }), /valid folder color/);
  }
  await assert.rejects(service.save(stranger, { id: 'work', color: '#2563eb' }), /not found/);
  await assert.rejects(service.save(owner, { id: 'missing', color: '#2563eb' }), /not found/);
  await assert.rejects(service.save(owner, { id: 'work' }), /name is required/);
  assert.equal(f.operations.writes, 0);
  assert.equal((await service.read(owner)).folders[0].color, undefined);
});
