import 'reflect-metadata';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertCloudenceUploadSize, cloudenceUploadLimit, MAX_PRO_UPLOAD_BYTES } from './cloudence-upload-limits';
import { CloudenceService } from './cloudence.service';
import { MAX_STORAGE_BYTES, MAX_SUBSCRIBED_STORAGE_BYTES } from './cloudence.constants';

const MB = 1024 * 1024;
void test('Pro doubles each existing file-type limit without changing free limits', () => {
  for (const [name, mime, free] of [
    ['a.svg', 'image/svg+xml', 5], ['a.txt', 'text/plain', 10], ['a.json', 'application/json', 10],
    ['a.png', 'image/png', 20], ['a.pdf', 'application/pdf', 25], ['a.docx', 'application/octet-stream', 25],
    ['a.mp4', 'video/mp4', 50], ['a.bin', 'application/octet-stream', 50], ['A.JPG', 'IMAGE/JPEG', 20],
  ] as const) {
    assert.equal(cloudenceUploadLimit(name, mime, 'free').maxBytes, free * MB);
    assert.equal(cloudenceUploadLimit(name, mime, '50gb').maxBytes, free * 2 * MB);
    assert.equal(cloudenceUploadLimit(name, mime, '100gb').maxBytes, free * 5 * MB);
    assert.doesNotThrow(() => assertCloudenceUploadSize(name, mime, free * 5 * MB, '100gb'));
    assert.throws(() => assertCloudenceUploadSize(name, mime, free * 5 * MB + 1, '100gb'), /File size/);
    assert.doesNotThrow(() => assertCloudenceUploadSize(name, mime, free * MB, 'free'));
    assert.throws(() => assertCloudenceUploadSize(name, mime, free * MB + 1, 'free'), /File size/);
    assert.doesNotThrow(() => assertCloudenceUploadSize(name, mime, free * 2 * MB, '50gb'));
    assert.throws(() => assertCloudenceUploadSize(name, mime, free * 2 * MB + 1, '50gb'), /File size/);
  }
  assert.equal(MAX_PRO_UPLOAD_BYTES, 100 * MB);
});

void test('service uses the server entitlement before accepting a file for content scanning', async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.CLOUDINARY_CLOUD_NAME = 'test'; process.env.CLOUDINARY_API_KEY = 'test'; process.env.CLOUDINARY_API_SECRET = 'test';
  const service = Object.create(CloudenceService.prototype) as any;
  const reachedScan = new Error('content-scan');
  let plan: 'free' | '50gb' = 'free';
  Object.assign(service, {
    billing: { getEntitlement: async (uid: string) => { assert.equal(uid, 'owner'); return { plan, all: MAX_SUBSCRIBED_STORAGE_BYTES }; } },
    assertSafeExtension: () => {}, assertSafeBuffer: () => { throw reachedScan; },
  });
  const user = { uid: 'owner', email: 'owner@example.test', roles: [] };
  const oversizedForFree = { length: 60 * MB } as Buffer;
  await assert.rejects(service.upload(user, oversizedForFree, 'video.mp4', 'video/mp4'), /50 MB/);
  plan = '50gb';
  await assert.rejects(service.upload(user, oversizedForFree, 'video.mp4', 'video/mp4'), error => error === reachedScan);
  await assert.rejects(service.upload(user, { length: 100 * MB + 1 } as Buffer, 'video.mp4', 'video/mp4'), /100 MB/);
});

void test('subscription expiration during upload rejects the commit and removes the staged storage asset', async t => {
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  process.env.CLOUDINARY_CLOUD_NAME = 'test'; process.env.CLOUDINARY_API_KEY = 'test'; process.env.CLOUDINARY_API_SECRET = 'test';
  let staged = 0, cleaned = 0, written = 0;
  const query: any = { where: () => query, limit: () => query, get: async () => ({ docs: [] }) };
  const db = { collection: () => query, runTransaction: async (callback: any) => callback({ set: () => { written++; } }) };
  const service = Object.create(CloudenceService.prototype) as any;
  Object.assign(service, {
    firebaseAdmin: { db: () => db },
    billing: { getEntitlement: async (_uid: string, transaction?: unknown) => transaction
      ? { plan: 'free', all: MAX_STORAGE_BYTES } : { plan: '50gb', all: MAX_SUBSCRIBED_STORAGE_BYTES } },
    // These checks have their own regression coverage; focus this fixture on commit-time entitlement changes.
    assertSafeBuffer: () => {}, assertNoSecretLeak: () => {}, getOwnedStorageBytes: async () => 0,
    malwareScanner: { scan: async () => true },
    withOwnerProfiles: async (items: unknown[]) => items,
    cloudflareR2Storage: { uploadBuffer: async () => { staged++; }, delete: async () => { cleaned++; } },
    logger: { warn() {}, error() {} },
  });
  await assert.rejects(service.upload({ uid: 'owner', email: 'owner@example.test', roles: [] },
    Buffer.alloc(10 * MB + 1, 'a'), 'notes.txt', 'text/plain'), /10 MB/);
  assert.equal(staged, 1); assert.equal(cleaned, 1); assert.equal(written, 0);
});
