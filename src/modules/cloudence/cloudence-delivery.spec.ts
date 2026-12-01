import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { edgeContentUrl, assertDeliveryWorker } from './cloudence-delivery';
import { CloudenceService } from './cloudence.service';
import { CloudenceFileDocument } from './cloudence.types';
import { validateCloudflareR2Env } from '../../common/env/env';

test('startup validation requires valid delivery configuration when edge delivery is enabled', () => {
  const env = { CLOUDFLARE_R2_ACCOUNT_ID: 'test', CLOUDFLARE_R2_BUCKET: 'private',
    CLOUDFLARE_R2_ACCESS_KEY_ID: 'key', CLOUDFLARE_R2_SECRET_ACCESS_KEY: 'secret',
    CLOUDENCE_R2_DELIVERY_URL: 'https://files.example.com', CLOUDENCE_DELIVERY_SECRET: 's'.repeat(32) };
  assert.equal(validateCloudflareR2Env(env).missing.length, 0);
  assert.ok(validateCloudflareR2Env({ ...env, CLOUDENCE_DELIVERY_SECRET: '' }).missing.some(item => item.name === 'CLOUDENCE_DELIVERY_SECRET'));
  assert.ok(validateCloudflareR2Env({ ...env, CLOUDENCE_R2_DELIVERY_URL: 'http://files.example.com' }).missing.some(item => item.name === 'CLOUDENCE_R2_DELIVERY_URL'));
  assert.ok(validateCloudflareR2Env({ ...env, CLOUDENCE_UPLOAD_STORAGE: 'invalid' }).missing.some(item => item.name === 'CLOUDENCE_UPLOAD_STORAGE'));
});

test('edge URL is enabled only for private R2 files and a configured HTTPS origin', t => {
  const previous = { ...process.env }; t.after(() => { process.env = previous; });
  const file = { id: 'one', storageProvider: 'r2' } as CloudenceFileDocument;
  delete process.env.CLOUDENCE_R2_DELIVERY_URL;
  assert.equal(edgeContentUrl(file), undefined);
  process.env.CLOUDENCE_R2_DELIVERY_URL = 'https://files.example.com';
  assert.equal(edgeContentUrl(file, true), 'https://files.example.com/cloudence/files/one/content?download=1');
  assert.equal(edgeContentUrl({ ...file, storageProvider: 'cloudinary' }), undefined);
  for (const value of ['http://files.example.com', 'https://user:pass@files.example.com', 'https://files.example.com/path']) {
    process.env.CLOUDENCE_R2_DELIVERY_URL = value;
    assert.throws(() => edgeContentUrl(file));
  }
});

test('delivery metadata requires the worker secret in addition to a user session', t => {
  const previous = { ...process.env }; t.after(() => { process.env = previous; });
  process.env.CLOUDENCE_DELIVERY_SECRET = 's'.repeat(32);
  assert.throws(() => assertDeliveryWorker(undefined), { status: 403 });
  assert.throws(() => assertDeliveryWorker('wrong'), { status: 403 });
  assert.doesNotThrow(() => assertDeliveryWorker('s'.repeat(32)));
  delete process.env.CLOUDENCE_DELIVERY_SECRET;
  assert.throws(() => assertDeliveryWorker('anything'), { status: 503 });
});

test('each edge grant rechecks ownership, sharing, expiry, deletion, and migration state', async () => {
  const file = { id: 'one', storageProvider: 'r2', storageKey: 'cloudence/owner/one', ownerId: 'owner',
    name: 'one.png', type: 'image', users: ['friend@example.com'], deliveryType: 'authenticated' } as CloudenceFileDocument;
  let reads = 0;
  const service = Object.create(CloudenceService.prototype) as CloudenceService;
  Object.assign(service, { firebaseAdmin: { db: () => ({ collection: () => ({ doc: () => ({
    get: async () => { reads++; return { data: () => ({ ...file }) }; },
  }) }) }) } });
  const owner = { uid: 'owner', email: 'owner@example.com', roles: [] };
  const friend = { uid: 'friend', email: 'friend@example.com', roles: [] };
  assert.deepEqual(await service.getDeliveryGrant(friend, 'one', true), { key: file.storageKey, name: file.name });
  file.users = [];
  await assert.rejects(service.getDeliveryGrant(friend, 'one', false), { status: 403 });
  file.users = [friend.email]; file.shareExpiresAt = '2000-01-01';
  await assert.rejects(service.getDeliveryGrant(friend, 'one', false), { status: 403 });
  await service.getDeliveryGrant(owner, 'one', false);
  file.isDeleted = true;
  await assert.rejects(service.getDeliveryGrant(owner, 'one', false), { status: 404 });
  file.isDeleted = false; file.deliveryType = 'upload';
  await assert.rejects(service.getDeliveryGrant(owner, 'one', false), { status: 503 });
  assert.equal(reads, 6);
});
