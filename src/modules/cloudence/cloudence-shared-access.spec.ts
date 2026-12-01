import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceSharedAccessService } from './cloudence-shared-access.service';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import { COLLECTION } from './cloudence.constants';

const recipient = { uid: 'friend', email: ' FRIEND@EXAMPLE.COM ', roles: [] };
function fixture() {
  const original = {
    id: 'image', ownerId: 'owner', name: 'photo.png', size: 100, isDeleted: false,
    storageProvider: 'r2', storageKey: 'original',
    users: ['friend@example.com', 'other@example.com'],
    shareExpiresAtByUser: { 'friend@example.com': null, 'other@example.com': '2099-01-01' },
  };
  const records = new Map<string, any>([
    [`${COLLECTION}/image`, structuredClone(original)],
    ['cloudenceFolders/friend', { folders: [], placements: { image: 'folder', another: 'folder' } }],
    ['cloudenceFolders/owner', { folders: [], placements: { image: 'owner-folder' } }],
    ['cloudence_quotas/owner', { used: 100 }],
  ]);
  let writes = 0;
  const firebase = {
    db: () => ({
      collection: (collection: string) => ({ doc: (id: string) => ({ key: `${collection}/${id}` }) }),
      runTransaction: async (operation: (tx: any) => Promise<void>) => {
        const pending: Array<() => void> = [];
        await operation({
          get: async (ref: { key: string }) => {
            assert.equal(pending.length, 0, 'Firestore reads must precede writes');
            return { data: () => structuredClone(records.get(ref.key)) };
          },
          set: (ref: { key: string }, data: unknown) => pending.push(() => records.set(ref.key, data)),
          update: (ref: { key: string }, data: unknown) => pending.push(() => records.set(ref.key, { ...records.get(ref.key), ...data as object })),
        });
        pending.forEach((write) => { write(); writes++; });
      },
    }),
  } as unknown as FirebaseAdminService;
  return { original, records, get writes() { return writes; }, service: new CloudenceSharedAccessService(firebase, new CloudenceFoldersService(firebase)) };
}

test('recipient leaves without deleting owner storage, quota, or other recipients', async () => {
  const f = fixture();
  assert.deepEqual(await f.service.leave(recipient, 'image'), { status: 'success' });
  const saved = f.records.get(`${COLLECTION}/image`);
  assert.deepEqual(saved.users, ['other@example.com']);
  assert.deepEqual(saved.shareExpiresAtByUser, { 'other@example.com': '2099-01-01' });
  assert.deepEqual({ ...saved, users: f.original.users, shareExpiresAtByUser: f.original.shareExpiresAtByUser, updatedAt: undefined }, { ...f.original, updatedAt: undefined });
  assert.deepEqual(f.records.get('cloudenceFolders/friend').placements, { another: 'folder' });
  assert.deepEqual(f.records.get('cloudenceFolders/owner').placements, { image: 'owner-folder' });
  assert.deepEqual(f.records.get('cloudence_quotas/owner'), { used: 100 });
});

test('owners, unrelated users, and accounts without email cannot leave', async () => {
  for (const user of [
    { uid: 'owner', email: 'owner@example.com', roles: [] },
    { uid: 'stranger', email: 'stranger@example.com', roles: [] },
    { uid: 'friend', email: '', roles: [] },
  ]) {
    const f = fixture();
    await assert.rejects(f.service.leave(user, 'image'), { status: 403 });
    assert.equal(f.writes, 0);
  }
});

test('expired recipients can leave; repeated requests cannot remove another recipient', async () => {
  const f = fixture();
  f.records.get(`${COLLECTION}/image`).shareExpiresAt = '2000-01-01';
  await f.service.leave(recipient, 'image');
  await assert.rejects(f.service.leave(recipient, 'image'), { status: 403 });
  assert.deepEqual(f.records.get(`${COLLECTION}/image`).users, ['other@example.com']);
});

test('missing and deleted files reject removal without writes', async () => {
  const f = fixture();
  await assert.rejects(f.service.leave(recipient, 'missing'), { status: 404 });
  f.records.get(`${COLLECTION}/image`).isDeleted = true;
  await assert.rejects(f.service.leave(recipient, 'image'), { status: 404 });
  assert.equal(f.writes, 0);
});
