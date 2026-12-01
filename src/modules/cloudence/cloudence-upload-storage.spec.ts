import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { storeCloudenceUpload } from './cloudence-upload-storage';
import { CloudflareR2StorageService } from '../../common/cloudflare-r2-storage.service';
import { CloudinaryStorageService } from '../../common/cloudinary-storage.service';

const input = { uid: 'owner', email: 'owner@example.com', name: 'note.txt', type: 'document',
  contentType: 'text/plain', sha256: 'a'.repeat(64), buffer: Buffer.from('hello') };

test('R2 is primary by default, without requiring or attempting Cloudinary', async t => {
  const previous = process.env.CLOUDENCE_UPLOAD_STORAGE;
  delete process.env.CLOUDENCE_UPLOAD_STORAGE;
  t.after(() => { if (previous === undefined) delete process.env.CLOUDENCE_UPLOAD_STORAGE; else process.env.CLOUDENCE_UPLOAD_STORAGE = previous; });
  let puts = 0;
  const r2 = { uploadBuffer: async (key: string, bytes: Buffer, mime: string, hash: string) => {
    assert.match(key, /^cloudence\/owner\//); assert.equal(bytes, input.buffer);
    assert.equal(mime, input.contentType); assert.equal(hash, input.sha256); puts++;
  } } as CloudflareR2StorageService;
  const cloudinary = { uploadBuffer: async () => { throw Error('Cloudinary must not be called'); } } as unknown as CloudinaryStorageService;
  const stored = await storeCloudenceUpload(r2, cloudinary, input);
  assert.equal(stored.storageProvider, 'r2');
  assert.equal(puts, 1);
  assert.equal(stored.storedPublicId, '');
  assert.equal(stored.storageUrl, '');
  await assert.rejects(storeCloudenceUpload(undefined, cloudinary, input), /R2 storage is unavailable/);
  const failed = { uploadBuffer: async () => { throw Error('R2 failed'); } } as unknown as CloudflareR2StorageService;
  await assert.rejects(storeCloudenceUpload(failed, cloudinary, input), /R2 failed/);
});
