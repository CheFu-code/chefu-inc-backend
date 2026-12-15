import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { v2 as cloudinary } from 'cloudinary';
import sharp from 'sharp';
import { MAX_STORAGE_BYTES } from './cloudence.constants';
import { CloudenceService } from './cloudence.service';
import { CloudenceBillingService } from './cloudence-billing.service';
import type { CloudencePlanEmailService } from './cloudence-plan-email.service';
import { GooglePlayPublisherService } from './google-play-publisher.service';
import type { CloudenceFileDocument } from './cloudence.types';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';
import type { RuntimeLimitService } from '../../common/runtime-limit.service';
import {
  ClamAvUnavailableError,
  type ClamAvScannerService,
} from '../../common/clamav-scanner.service';
import {
  CloudinaryStorageCapacityError,
  isCloudinaryStorageCapacityError,
  type CloudinaryStorageService,
} from '../../common/cloudinary-storage.service';

const viewer = { uid: 'viewer', email: 'viewer@example.com', roles: ['user'] };

test('upload preflight is owner-only, excludes unavailable files and validates fingerprint requests', async () => {
  const hash = 'a'.repeat(64);
  const f = fixture([
    { ...file('foreign', 'other'), originalSha256: hash, originalSize: 10 },
    { ...file('deleted'), originalSha256: hash, originalSize: 10, isDeleted: true },
    { ...file('purging'), originalSha256: hash, originalSize: 10, isPurging: true },
    { ...file('version'), originalSha256: hash, originalSize: 10, versionParentId: 'parent' },
    { ...file('gone'), originalSha256: hash, originalSize: 10, storageDeletionStatus: 'complete' },
  ]);
  assert.deepEqual(await f.service.checkUploadDuplicate(viewer, { sha256: hash, size: 10 }), { duplicate: false });
  assert.equal(f.fileQueries(), 1, 'a miss must not issue a second legacy-fingerprint query');
  f.records.set('cloudenceFiles/own', { ...file('own'), originalSha256: hash, originalSize: 10 });
  assert.deepEqual(await f.service.checkUploadDuplicate(viewer, { sha256: hash.toUpperCase(), size: 10 }), { duplicate: true, name: 'own.txt' });
  assert.deepEqual(await f.service.checkUploadDuplicate(viewer, { sha256: hash, size: 11 }), { duplicate: false });
  for (const body of [{ sha256: 'bad', size: 1 }, { sha256: hash, size: -1 }, { sha256: hash, size: '10' }, { sha256: hash, size: 1.5 }])
    await assert.rejects(f.service.checkUploadDuplicate(viewer, body), /valid SHA-256/);
});

test('original fingerprint recognizes sanitized images and never leaks internal fingerprints', async () => withUploadConfig(async () => {
  const f = fixture();
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#008080' } }).jpeg().withMetadata().toBuffer();
  const hash = createHash('sha256').update(bytes).digest('hex');
  const result = await f.service.upload(viewer, bytes, 'original.jpg', 'image/jpeg');
  const stored = f.records.get(`cloudenceFiles/${result.id}`)!;
  assert.equal(stored.originalSha256, hash);
  assert.equal(stored.originalSize, bytes.length);
  assert.notEqual(stored.sha256, hash);
  assert.equal('originalSha256' in result, false);
  assert.deepEqual(await f.service.checkUploadDuplicate(viewer, { sha256: hash, size: bytes.length }), { duplicate: true, name: 'original.jpg' });
  delete stored.originalSha256; delete stored.originalSize;
  assert.deepEqual(await f.service.checkUploadDuplicate(viewer, { sha256: hash, size: bytes.length }), { duplicate: false });
  const repeat = await f.service.upload(viewer, bytes, 'renamed.jpg', 'image/jpeg');
  assert.equal(repeat.duplicate, true);
  assert.equal(f.records.get(`cloudenceFiles/${result.id}`)!.originalSha256, hash);
}));

test('legacy preflight matches unchanged bytes and verified repeats teach sanitized records their original fingerprint', async () => withUploadConfig(async () => {
  const f = fixture();
  const bytes = Buffer.from('legacy content');
  const hash = createHash('sha256').update(bytes).digest('hex');
  f.records.set('cloudenceFiles/old', { ...file('old'), sha256: hash, size: bytes.length });
  assert.deepEqual(await f.service.checkUploadDuplicate(viewer, { sha256: hash, size: bytes.length }), { duplicate: true, name: 'old.txt' });
  const result = await f.service.upload(viewer, bytes, 'renamed.txt', 'text/plain');
  assert.equal(result.duplicate, true); assert.equal(f.uploads.length, 0);
  assert.equal(f.records.get('cloudenceFiles/old')!.originalSha256, hash);
}));

function file(id: string, uid = viewer.uid, email = viewer.email): CloudenceFileDocument {
  return {
    id, ownerId: uid, owner: { id: uid, email, fullName: email.split('@')[0] },
    name: `${id}.txt`, type: 'document', extension: 'txt', size: 10,
    url: 'https://example.com/file.txt', publicId: `cloudence/${uid}/${id}`, resourceType: 'raw',
    deliveryType: 'authenticated',
    users: [viewer.email, 'other@example.com'], isDeleted: false,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  };
}

function fixture(
  files: CloudenceFileDocument[] = [],
  createBilling?: (
    firebase: FirebaseAdminService,
  ) => CloudenceBillingService,
) {
  const records = new Map<string, Record<string, unknown>>(
    files.map((value) => [`cloudenceFiles/${value.id}`, value]),
  );
  const authNames = new Map<string, string>();
  const authCalls: string[] = [];
  const profileBatches: string[][] = [];
  let failProfiles = false;
  let failTransactions = false;
  const versions = new Map<string, number>();
  let epoch = 0;
  let fileQueries = 0;
  const operations = { quotaReads: 0, quotaWrites: 0 };
  const transactionReads: string[] = [];
  const snapshot = (key: string) => {
    const value = records.get(key);
    const cloned = value ? structuredClone(value) : undefined;
    return { id: key.split('/').at(-1), exists: !!value, data: () => cloned };
  };
  function write(key: string, data: Record<string, unknown>, merge = false) {
    if (key.startsWith('cloudence_quotas/')) operations.quotaWrites++;
    const next = merge ? { ...records.get(key) } : {} as Record<string, unknown>;
    for (const [field, value] of Object.entries(data)) {
      if (value instanceof FieldValue && value.isEqual(FieldValue.delete())) delete next[field];
      else if (value !== undefined) next[field] = value;
    }
    records.set(key, next);
    versions.set(key, (versions.get(key) || 0) + 1);
    epoch++;
  }
  const doc = (key: string) => ({
    key,
    get: async () => snapshot(key),
    set: async (data: Record<string, unknown>, options?: { merge?: boolean }) => { write(key, data, options?.merge); },
  });
  function collection(name: string, filters: Array<(data: Record<string, unknown>) => boolean> = []) {
    return {
      doc: (id: string) => doc(`${name}/${id}`),
      // Composite candidates are checked again by the production predicate;
      // the fixture applies the owner equality, without copying SDK internals.
      where: (field: string, op: string, value: unknown) => typeof field !== 'string' ? collection(name, filters) : collection(name, [...filters, (data) =>
        op === 'array-contains' ? (data[field] as unknown[]).includes(value) : data[field] === value]),
      orderBy: () => collection(name, filters),
      limit: () => collection(name, filters),
      select: () => collection(name, filters),
      get: async () => { if (name === 'cloudenceFiles') fileQueries++; return ({ docs: [...records.entries()]
        .filter(([key, data]) => key.startsWith(`${name}/`) && filters.every((filter) => filter(data)))
        .map(([key]) => snapshot(key)) }); },
    };
  }
  const db = {
    collection,
    runTransaction: async <T>(operation: (transaction: any) => Promise<T>): Promise<T> => {
      if (failTransactions) throw new Error('Quota store unavailable');
      for (let retry = 0; retry < 20; retry++) {
        const reads = new Map<string, number>();
        let queryEpoch: number | undefined;
        const writes: Array<{ key: string; data: Record<string, unknown>; merge?: boolean }> = [];
        const transaction = {
          get: async (target: { key?: string; get(): Promise<unknown> }) => {
            if (target.key) {
              transactionReads.push(target.key);
              if (target.key.startsWith('cloudence_quotas/')) operations.quotaReads++;
              reads.set(target.key, versions.get(target.key) || 0);
              return snapshot(target.key);
            }
            queryEpoch = epoch;
            return target.get();
          },
          set: (ref: { key: string }, data: Record<string, unknown>) => { writes.push({ key: ref.key, data }); },
          update: (ref: { key: string }, data: Record<string, unknown>) => { writes.push({ key: ref.key, data, merge: true }); },
        };
        const result = await operation(transaction);
        if ([...reads].some(([key, version]) => (versions.get(key) || 0) !== version) || (queryEpoch !== undefined && queryEpoch !== epoch)) continue;
        writes.forEach(({ key, data, merge }) => write(key, data, merge));
        return result;
      }
      throw new Error('Transaction retry limit exceeded');
    },
    getAll: async (...refs: Array<{ key: string }>) => {
      profileBatches.push(refs.map((ref) => ref.key));
      if (failProfiles) throw new Error('Profile store unavailable');
      return refs.map((ref) => snapshot(ref.key));
    },
  };
  const firebase = {
    db: () => db,
    auth: () => ({ getUser: async (uid: string) => {
      authCalls.push(uid);
      if (!authNames.has(uid)) throw new Error('Account unavailable');
      return { displayName: authNames.get(uid) };
    } }),
  };
  const firebaseAdmin = firebase as unknown as FirebaseAdminService;
  const billing = createBilling?.(firebaseAdmin);
  const uploads: string[] = [];
  const deletions: string[] = [];
  const r2Uploads: Array<{ key: string; contentType: string; sha256: string; buffer: Buffer }> = [];
  const r2Deletions: string[] = [];
  const uploadOptions: unknown[] = [];
  const deletionTypes: unknown[] = [];
  let uploadHandler: (() => Promise<void>) | undefined;
  let r2UploadHandler: (() => Promise<void>) | undefined;
  let r2DeleteFailure: unknown;
  let uploadFailure: unknown;
  let malwareScanHandler: (buffer: Buffer) => boolean | Promise<boolean> =
    (_buffer) => true;
  const malwareScans: Buffer[] = [];
  const service = new CloudenceService(
    firebaseAdmin,
    { reserve: async () => ({ limited: false }) } as unknown as RuntimeLimitService,
    {
      uploadBuffer: async (_buffer: Buffer, options: unknown) => {
        uploadOptions.push(options);
        if (uploadFailure) throw uploadFailure;
        const id = `asset-${uploads.length}`;
        uploads.push(id);
        await uploadHandler?.();
        return { secure_url: 'https://example.com/upload.txt', public_id: id, resource_type: 'raw' };
      },
      delete: async (id: string, _resourceType: string, deliveryType: string) => { deletions.push(id); deletionTypes.push(deliveryType); },
    } as unknown as CloudinaryStorageService,
    undefined,
    undefined,
    {
      uploadBuffer: async (key: string, buffer: Buffer, contentType: string, sha256: string) => {
        r2Uploads.push({ key, contentType, sha256, buffer });
        await r2UploadHandler?.();
      },
      openContent: async (_key: string, options: { range?: string }) =>
        new Response('r2-content', {
          status: options.range ? 206 : 200,
          headers: options.range ? { 'Content-Range': 'bytes 0-2/11' } : {},
        }),
      delete: async (key: string) => {
        r2Deletions.push(key);
        if (r2DeleteFailure) {
          const error = r2DeleteFailure;
          r2DeleteFailure = undefined;
          throw error;
        }
      },
    } as unknown as import('../../common/cloudflare-r2-storage.service').CloudflareR2StorageService,
    billing,
    undefined,
    {
      scan: async (buffer: Buffer) => {
        malwareScans.push(buffer);
        return malwareScanHandler(buffer);
      },
    } as unknown as ClamAvScannerService,
  );
  return {
    service,
    records,
    operations,
    fileQueries: () => fileQueries,
    transactionReads,
    authNames,
    authCalls,
    profileBatches,
    uploads,
    deletions,
    r2Uploads,
    r2Deletions,
    uploadOptions,
    deletionTypes,
    malwareScans,
    setUploadHandler: (handler: () => Promise<void>) => { uploadHandler = handler; },
    setR2UploadHandler: (handler: () => Promise<void>) => { r2UploadHandler = handler; },
    failR2Delete: (error: unknown) => { r2DeleteFailure = error; },
    failCloudinaryUpload: (error: unknown) => { uploadFailure = error; },
    setMalwareScanHandler: (handler: (buffer: Buffer) => boolean | Promise<boolean>) => { malwareScanHandler = handler; },
    failProfiles: () => { failProfiles = true; },
    failTransactions: () => { failTransactions = true; },
  };
}

test('existing owned and shared files use their own account names without exposing shared recipients', async () => {
  const f = fixture([file('owned'), file('shared', 'owner', 'owner@example.com'), file('shared-2', 'owner', 'owner@example.com')]);
  f.records.set('users/viewer@example.com', { fullname: 'Viewer Name' });
  f.records.set('users/owner@example.com', {
    fullname: '  Actual Owner  ',
    profilePicture: 'https://example.com/owner.png',
  });
  const result = await f.service.list(viewer, {});
  const owned = result.documents.find((item) => item.id === 'owned');
  assert.equal(owned?.owner.fullName, 'Viewer Name');
  assert.equal(owned?.owner.email, viewer.email);
  for (const shared of result.documents.filter((item) => item.id.startsWith('shared'))) {
    assert.equal(shared.owner.fullName, 'Actual Owner');
    assert.equal(shared.owner.id, 'owner');
    assert.equal(shared.owner.avatar, 'https://example.com/owner.png');
    assert.equal(shared.owner.email, undefined);
    assert.deepEqual(shared.users, []);
  }
  assert.equal(f.profileBatches.length, 1);
  assert.equal(f.profileBatches[0].length, 2);
  assert.deepEqual(f.authCalls, []);
  // Reading old documents fixes the response without changing stored files.
  assert.equal((f.records.get('cloudenceFiles/shared')?.owner as { fullName: string }).fullName, 'owner');
});

test('name lookup uses first and last names, then Firebase display names for old placeholders', async () => {
  const f = fixture([file('owned'), file('shared', 'owner', 'owner@example.com')]);
  f.records.set('users/viewer@example.com', { fullname: ' ', firstName: 'First', lastName: 'Last' });
  f.records.set('users/owner@example.com', { fullname: 'owner' });
  f.authNames.set('owner', 'Firebase Owner');
  const result = await f.service.list(viewer, {});
  assert.equal(result.documents.find((item) => item.id === 'owned')?.owner.fullName, 'First Last');
  assert.equal(result.documents.find((item) => item.id === 'shared')?.owner.fullName, 'Firebase Owner');
});

test('profile failures preserve saved owner names and empty lists skip profile reads', async () => {
  const saved = file('owned');
  saved.owner.fullName = 'Saved Name';
  const f = fixture([saved]);
  f.failProfiles();
  assert.equal((await f.service.list(viewer, {})).documents[0].owner.fullName, 'Saved Name');
  const empty = fixture();
  assert.deepEqual((await empty.service.list(viewer, {})).documents, []);
  assert.deepEqual(empty.profileBatches, []);
});

test('sharing an old file refreshes and persists its account owner name', async () => {
  const f = fixture([file('owned')]);
  f.records.set('users/viewer@example.com', { fullname: 'Account Name' });
  const result = await f.service.update(viewer, 'owned', { users: ['friend@example.com'] });
  assert.equal(result.owner.fullName, 'Account Name');
  assert.equal((f.records.get('cloudenceFiles/owned')?.owner as { fullName: string }).fullName, 'Account Name');
});

test('new uploads store the account owner name', async () => {
  const f = fixture();
  f.records.set('users/viewer@example.com', { fullname: 'Account Name' });
  f.records.set('cloudence_quotas/viewer', { used: 0 });
  const keys = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET'];
  const previous = keys.map((key) => process.env[key]);
  keys.forEach((key) => { process.env[key] = 'test-value'; });
  try {
    const result = await f.service.upload(viewer, Buffer.from('Plain file content'), 'notes.txt', 'text/plain');
    assert.equal(result.owner.fullName, 'Account Name');
    assert.equal((f.records.get(`cloudenceFiles/${result.id}`)?.owner as { fullName: string }).fullName, 'Account Name');
  } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
});

function quota(used: number) {
  return { used, image: { size: 0, latestDate: '' }, document: { size: used, latestDate: '' }, video: { size: 0, latestDate: '' }, audio: { size: 0, latestDate: '' }, other: { size: 0, latestDate: '' } };
}

async function withUploadConfig(operation: () => Promise<void>) {
  const keys = ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'CLOUDENCE_UPLOAD_STORAGE'];
  const previous = keys.map((key) => process.env[key]);
  keys.forEach((key) => { process.env[key] = 'test-value'; });
  // These existing cases cover the supported Cloudinary rollback and capacity fallback.
  process.env.CLOUDENCE_UPLOAD_STORAGE = 'cloudinary';
  try { await operation(); } finally {
    keys.forEach((key, index) => {
      if (previous[index] === undefined) delete process.env[key];
      else process.env[key] = previous[index];
    });
  }
}

test('concurrent uploads cannot exceed quota and rejected assets are cleaned up', async () => withUploadConfig(async () => {
  const f = fixture();
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  f.records.set('cloudence_quotas/viewer', quota(MAX_STORAGE_BYTES - 10));
  let release!: () => void;
  const bothUploading = new Promise<void>((resolve) => { release = resolve; });
  f.setUploadHandler(async () => { if (f.uploads.length === 2) release(); await bothUploading; });
  const results = await Promise.allSettled([
    f.service.upload(viewer, Buffer.from('abcdef'), 'one.txt', 'text/plain'),
    f.service.upload(viewer, Buffer.from('abcdef'), 'two.txt', 'text/plain'),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(f.records.get('cloudence_quotas/viewer')?.used, MAX_STORAGE_BYTES - 4);
  assert.equal([...f.records.keys()].filter((key) => key.startsWith('cloudenceFiles/')).length, 1);
  assert.equal(f.deletions.length, 1);
}));

test('verified 50 GB subscriptions are enforced in the upload transaction', async () => withUploadConfig(async () => {
  const paid = fixture([], (firebase) =>
    new CloudenceBillingService(
      firebase,
      {} as GooglePlayPublisherService,
      {} as CloudencePlanEmailService,
    ),
  );
  paid.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  paid.records.set('cloudence_quotas/viewer', quota(MAX_STORAGE_BYTES - 1));
  paid.records.set('cloudence_subscriptions/viewer', {
    subscriptions: {
      cloudence_pro_monthly: {
        tokenHash: 'stored-hash',
        status: 'SUBSCRIPTION_STATE_ACTIVE',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      },
    },
  });

  await paid.service.upload(viewer, Buffer.from('x'), 'one.txt', 'text/plain');
  assert.equal(paid.records.get('cloudence_quotas/viewer')?.used, MAX_STORAGE_BYTES);
  assert.equal((await paid.service.usage(viewer)).all, 50 * 1024 * 1024 * 1024);
}));

test('concurrent uploads retain the exact total and cold quota initialization includes legacy files', async () => withUploadConfig(async () => {
  const f = fixture([file('legacy')]);
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  await Promise.all([
    f.service.upload(viewer, Buffer.from('abc'), 'one.txt', 'text/plain'),
    f.service.upload(viewer, Buffer.from('abcdef'), 'two.txt', 'text/plain'),
  ]);
  assert.equal(f.records.get('cloudence_quotas/viewer')?.used, 19);
  assert.equal((f.records.get('cloudence_quotas/viewer')?.document as { size: number }).size, 19);
  assert.equal((await f.service.usage(viewer)).used, 19);
}));

test('concurrent deletes decrement quota once and edits cannot restore a deleted file', async () => {
  const f = fixture([file('owned')]);
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  f.records.set('cloudence_quotas/viewer', quota(10));
  const results = await Promise.allSettled([
    f.service.remove(viewer, 'owned'), f.service.remove(viewer, 'owned'),
    f.service.update(viewer, 'owned', { name: 'renamed.txt' }),
  ]);
  assert.equal(results.slice(0, 2).filter((result) => result.status === 'fulfilled').length, 2);
  assert.equal(f.records.get('cloudence_quotas/viewer')?.used, 0);
  assert.equal(f.records.get('cloudenceFiles/owned')?.isDeleted, true);
});

test('concurrent rename and sharing updates preserve both changes', async () => {
  const f = fixture([file('owned')]);
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  await Promise.all([
    f.service.update(viewer, 'owned', { name: 'renamed.txt' }),
    f.service.update(viewer, 'owned', { users: ['friend@example.com'] }),
  ]);
  assert.equal(f.records.get('cloudenceFiles/owned')?.name, 'renamed.txt');
  assert.deepEqual(f.records.get('cloudenceFiles/owned')?.users, ['friend@example.com']);
});

test('expiry-only updates support future dates and clearing but reject past dates and non-owners', async () => {
  const f = fixture([file('owned')]);
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  const future = new Date(Date.now() + 86_400_000).toISOString();
  assert.equal((await f.service.update(viewer, 'owned', { shareExpiresAt: future })).shareExpiresAt, future);
  await assert.rejects(f.service.update(viewer, 'owned', { shareExpiresAt: '2000-01-01' }), /future/);
  await assert.rejects(f.service.update({ uid: 'other', email: 'other@example.com', roles: [] }, 'owned', { shareExpiresAt: future }), /owner/);
  const cleared = await f.service.update(viewer, 'owned', { shareExpiresAt: '' });
  assert.equal(cleared.shareExpiresAt, undefined);
  assert.equal('shareExpiresAt' in f.records.get('cloudenceFiles/owned')!, false);
  assert.equal(cleared.isOwner, true);
  await assert.rejects(f.service.update(viewer, 'owned', { name: 'changed.pdf' }), /format/);
});

test('quota lookup failures stop uploads before sending an asset to storage', async () => withUploadConfig(async () => {
  const f = fixture();
  f.failTransactions();
  await assert.rejects(f.service.upload(viewer, Buffer.from('content'), 'test.txt', 'text/plain'), /Quota store unavailable/);
  assert.deepEqual(f.uploads, []);
}));

test('upload validation blocks executable extensions and disguised executable content', async () => withUploadConfig(async () => {
  const f = fixture();
  f.records.set('cloudence_quotas/viewer', { used: 0 });
  const executable = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  const attempts = [
    ['payload.exe', 'application/octet-stream'],
    ['payload.EXE', 'application/octet-stream'],
    ['payload.png', 'image/png'],
    ['payload.txt', 'text/plain'],
    ['payload.exe.txt', 'text/plain'],
  ] as const;

  for (const [name, contentType] of attempts) {
    await assert.rejects(
      f.service.upload(viewer, executable, name, contentType),
      /blocked|Executable/,
    );
  }

  assert.deepEqual(f.uploads, []);
  assert.deepEqual(f.r2Uploads, []);
  assert.equal(f.malwareScans.length, 0);
}));

test('malware detection rejects Cloudence uploads before writing them to storage', async () => withUploadConfig(async () => {
  const f = fixture();
  f.setMalwareScanHandler(() => false);
  f.records.set('cloudence_quotas/viewer', { used: 0 });
  await assert.rejects(
    f.service.upload(viewer, Buffer.from('file contents'), 'notes.txt', 'text/plain'),
    /potentially unsafe/,
  );
  assert.equal(f.malwareScans.length, 1);
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(f.r2Uploads, []);
}));

test('malware scanner outages fail closed before Cloudence storage writes', async () => withUploadConfig(async () => {
  const f = fixture();
  f.setMalwareScanHandler(() => {
    throw new ClamAvUnavailableError('ENOENT');
  });
  f.records.set('cloudence_quotas/viewer', { used: 0 });
  await assert.rejects(
    f.service.upload(viewer, Buffer.from('file contents'), 'notes.txt', 'text/plain'),
    (error: unknown) =>
      error instanceof ClamAvUnavailableError && error.getStatus() === 503,
  );
  assert.deepEqual(f.uploads, []);
  assert.deepEqual(f.r2Uploads, []);
}));

test('expired sharing hides files from recipients and blocks download requests', async () => {
  const shared = file('shared', 'owner', 'owner@example.com');
  shared.shareExpiresAt = '2000-01-01T00:00:00Z';
  const f = fixture([shared]);
  assert.deepEqual((await f.service.list(viewer, {})).documents, []);
  await assert.rejects(f.service.getDownloadUrl(viewer, 'shared'), /expired/);
});

test('owner names are reused without extra profile reads until the display cache expires', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const f = fixture([file('owned')]);
  f.records.set('users/viewer@example.com', {
    fullname: 'Original Name',
    profilePicture: 'https://example.com/original.png',
  });
  await f.service.list(viewer, {});
  f.records.set('users/viewer@example.com', {
    fullname: 'New Name',
    profilePicture: 'https://example.com/new.png',
  });
  const cached = (await f.service.list(viewer, {})).documents[0].owner;
  assert.equal(cached.fullName, 'Original Name');
  assert.equal(cached.avatar, 'https://example.com/original.png');
  assert.equal(f.profileBatches.length, 1);
  now += 5 * 60_000 + 1;
  const refreshed = (await f.service.list(viewer, {})).documents[0].owner;
  assert.equal(refreshed.fullName, 'New Name');
  assert.equal(refreshed.avatar, 'https://example.com/new.png');
  assert.equal(f.profileBatches.length, 2);
});

test('overlapping cold quota requests share one database lookup and initialization', async () => {
  const f = fixture();
  await Promise.all(Array.from({ length: 10 }, () => f.service.usage(viewer)));
  assert.deepEqual(f.operations, { quotaReads: 1, quotaWrites: 1 });
  await f.service.usage(viewer);
  assert.deepEqual(f.operations, { quotaReads: 1, quotaWrites: 1 });
});

test('warm uploads use only the authoritative quota read and write while enforcing the cap', async () => withUploadConfig(async () => {
  const f = fixture();
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  f.records.set('cloudence_quotas/viewer', quota(0));
  await f.service.usage(viewer);
  const before = { ...f.operations };
  await f.service.upload(viewer, Buffer.from('content'), 'test.txt', 'text/plain');
  assert.equal(f.operations.quotaReads - before.quotaReads, 1);
  assert.equal(f.operations.quotaWrites - before.quotaWrites, 1);
  assert.equal((await f.service.usage(viewer)).used, 7);
  assert.equal(f.operations.quotaReads - before.quotaReads, 1);
  // Simulate another server taking the remaining space while this instance has a cached low total.
  f.records.set('cloudence_quotas/viewer', quota(MAX_STORAGE_BYTES));
  await assert.rejects(f.service.upload(viewer, Buffer.from('different'), 'retry.txt', 'text/plain'), /quota/);
  assert.equal(f.deletions.length, 1);
}));

test('recipient deltas preserve concurrent additions and removals', async () => {
  const f = fixture([file('owned')]);
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  await Promise.all([
    f.service.update(viewer, 'owned', { addUsers: ['alice@example.com'] }),
    f.service.update(viewer, 'owned', { addUsers: ['bob@example.com'] }),
    f.service.update(viewer, 'owned', { removeUsers: ['other@example.com'] }),
  ]);
  assert.deepEqual((f.records.get('cloudenceFiles/owned')?.users as string[]).sort(), [viewer.email, 'alice@example.com', 'bob@example.com'].sort());
  await assert.rejects(f.service.update(viewer, 'owned', { addUsers: ['invalid'] }), /valid email/);
  await assert.rejects(f.service.update(viewer, 'owned', { users: [], addUsers: [] }), /either/);
});

test('new uploads use protected storage and responses expose only authenticated API URLs', async () => withUploadConfig(async () => {
  const f = fixture();
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  const result = await f.service.upload(viewer, Buffer.from('content'), 'test.txt', 'text/plain');
  assert.equal((f.uploadOptions[0] as { type: string }).type, 'authenticated');
  const stored = f.records.get(`cloudenceFiles/${result.id}`)!;
  assert.equal(stored.deliveryType, 'authenticated');
  assert.equal('signedUrl' in result, false);
  assert.match(result.url, /\/cloudence\/files\/[^/]+\/content$/);
  assert.doesNotMatch(result.url, /cloudinary/);
}));

void test('Cloudinary capacity errors upload privately to R2 and use the authenticated content endpoint', async () => withUploadConfig(async () => {
  const f = fixture();
  f.records.set('users/viewer@example.com', { fullname: 'Viewer' });
  f.failCloudinaryUpload(new CloudinaryStorageCapacityError());
  const result = await f.service.upload(viewer, Buffer.from('content'), 'fallback.txt', 'text/plain');
  const stored = f.records.get(`cloudenceFiles/${result.id}`)!;
  assert.equal(stored.storageProvider, 'r2');
  assert.equal(stored.url, '');
  assert.equal(f.r2Uploads.length, 1);
  assert.match(f.r2Uploads[0].key, /^cloudence\/viewer\//);
  assert.equal(f.r2Uploads[0].contentType, 'text/plain');
  assert.match(f.r2Uploads[0].sha256, /^[a-f0-9]{64}$/);
  assert.match(result.url, /\/cloudence\/files\/[^/]+\/content$/);
  assert.equal('storageProvider' in result, false);
  assert.equal('storageKey' in result, false);
  const content = await f.service.openContent(viewer, result.id, { range: 'bytes=0-2' });
  assert.equal(content.upstream.status, 206);
  assert.equal(content.upstream.headers.get('content-range'), 'bytes 0-2/11');
  assert.equal(await content.upstream.text(), 'r2-content');
}));

void test('non-capacity Cloudinary errors do not fall back to R2', async () => withUploadConfig(async () => {
  const f = fixture();
  f.failCloudinaryUpload(new Error('Invalid upload preset.'));
  await assert.rejects(
    f.service.upload(viewer, Buffer.from('content'), 'failure.txt', 'text/plain'),
    /Invalid upload preset/,
  );
  assert.equal(f.r2Uploads.length, 0);
}));

void test('only Cloudinary storage-capacity messages are eligible for R2 fallback', () => {
  assert.equal(isCloudinaryStorageCapacityError(new Error('Storage limit reached')), true);
  assert.equal(isCloudinaryStorageCapacityError(new Error('Monthly storage quota exceeded')), true);
  assert.equal(isCloudinaryStorageCapacityError({ name: 'StorageLimitExceeded', message: 'Upload failed' }), true);
  assert.equal(isCloudinaryStorageCapacityError({ code: 'StorageLimitExceeded' }), true);
  assert.equal(isCloudinaryStorageCapacityError({ error: { error_code: 'storage_quota_exceeded' } }), true);
  assert.equal(isCloudinaryStorageCapacityError(new Error('Rate limit exceeded')), false);
  assert.equal(isCloudinaryStorageCapacityError({ http_code: 420, message: 'Rate limit exceeded' }), false);
  assert.equal(isCloudinaryStorageCapacityError(new Error('Invalid upload preset')), false);
});

void test('R2 fallback objects are removed if the file record cannot be committed', async () => withUploadConfig(async () => {
  const f = fixture();
  f.failCloudinaryUpload(new CloudinaryStorageCapacityError());
  f.setR2UploadHandler(async () => f.failTransactions());
  await assert.rejects(
    f.service.upload(viewer, Buffer.from('content'), 'fallback.txt', 'text/plain'),
    /Quota store unavailable/,
  );
  assert.equal(f.r2Uploads.length, 1);
  assert.deepEqual(f.r2Deletions, [f.r2Uploads[0].key]);
}));

void test('image EXIF metadata is stripped before an R2 fallback upload', async () => withUploadConfig(async () => {
  const image = await sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 120, g: 40, b: 30 } },
  })
    .jpeg()
    .withMetadata({ exif: { IFD0: { Artist: 'Private Photographer' } } })
    .toBuffer();
  assert.ok((await sharp(image).metadata()).exif);

  const f = fixture();
  f.failCloudinaryUpload(new CloudinaryStorageCapacityError());
  await f.service.upload(viewer, image, 'private.jpg', 'image/jpeg');

  const savedMetadata = await sharp(f.r2Uploads[0].buffer).metadata();
  assert.equal(savedMetadata.exif, undefined);
}));

void test('script bytes renamed to PNG are rejected before reaching storage', async () => withUploadConfig(async () => {
  const f = fixture();
  await assert.rejects(
    f.service.upload(viewer, Buffer.from('console.log("not an image")'), 'payload.png', 'image/png'),
    /PNG signature/,
  );
  assert.equal(f.uploads.length, 0);
  assert.equal(f.r2Uploads.length, 0);
}));

void test('script payload appended to a valid PNG is removed before fallback storage', async () => withUploadConfig(async () => {
  const png = await sharp({
    create: { width: 8, height: 8, channels: 3, background: { r: 120, g: 40, b: 30 } },
  })
    .png()
    .toBuffer();
  const script = Buffer.from('<script>run()</script>');
  const f = fixture();
  f.failCloudinaryUpload(new CloudinaryStorageCapacityError());

  await f.service.upload(viewer, Buffer.concat([png, script]), 'polyglot.png', 'image/png');

  assert.equal(f.r2Uploads[0].buffer.includes(script), false);
}));

void test('deleting an R2-backed file removes the object and retries pending cleanup safely', async () => {
  const stored = {
    ...file('r2-file'),
    storageProvider: 'r2' as const,
    storageKey: 'cloudence/viewer/private-file',
  };
  const f = fixture([stored]);
  f.records.set('cloudence_quotas/viewer', quota(10));
  f.failR2Delete(new Error('R2 temporarily unavailable'));
  await assert.rejects(f.service.remove(viewer, stored.id), /cleanup is pending/);
  assert.equal(f.records.get(`cloudenceFiles/${stored.id}`)?.storageDeletionStatus, 'pending');
  assert.equal(f.records.get('cloudence_quotas/viewer')?.used, 0);
  assert.deepEqual(await f.service.remove(viewer, stored.id), { status: 'success' });
  assert.equal(f.records.get(`cloudenceFiles/${stored.id}`)?.storageDeletionStatus, 'complete');
  assert.equal(f.r2Deletions.length, 2);
  assert.equal(f.records.get('cloudence_quotas/viewer')?.used, 0);
});

test('owners and shared recipients can read protected files but revoked, expired, deleted, and legacy access fail closed', async (t) => {
  const protectedFile = { ...file('protected'), deliveryType: 'authenticated' as const, resourceType: 'image', type: 'image' as const, extension: 'png', publicId: 'chefu/cloudence/viewer/private-id' };
  const f = fixture([protectedFile]);
  const requested: RequestInit[] = [];
  t.mock.method(cloudinary, 'url', (_id: string, options?: { type?: string; format?: string }) => {
    assert.equal(options?.type, 'authenticated');
    return 'https://res.cloudinary.com/test/image/authenticated/internal-signature/file.png';
  });
  t.mock.method(global, 'fetch', async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    requested.push(init!);
    return new Response('content', { headers: { 'Content-Type': 'image/png' } });
  });
  const shared = { uid: 'friend', email: 'OTHER@EXAMPLE.COM', roles: [] };
  assert.match((await f.service.getDownloadUrl(shared, 'protected')).downloadUrl, /\/content\?download=1$/);
  assert.equal(await (await f.service.openContent(viewer, 'protected')).upstream.text(), 'content');
  assert.equal(await (await f.service.openContent(shared, 'protected', { preview: true })).upstream.text(), 'content');
  await assert.rejects(f.service.openContent({ uid: 'stranger', email: 'stranger@example.com', roles: [] }, 'protected'), /permission/);
  f.records.set('cloudenceFiles/protected', { ...protectedFile, users: [] });
  await assert.rejects(f.service.openContent(shared, 'protected'), /permission/);
  f.records.set('cloudenceFiles/protected', { ...protectedFile, shareExpiresAt: '2000-01-01' });
  await assert.rejects(f.service.openContent(shared, 'protected'), /expired/);
  f.records.set('cloudenceFiles/protected', { ...protectedFile, isDeleted: true });
  await assert.rejects(f.service.openContent(viewer, 'protected'), /not found/);
  f.records.set('cloudenceFiles/protected', { ...protectedFile, deliveryType: 'upload' });
  await assert.rejects(f.service.openContent(viewer, 'protected'), /migration/);
  assert.equal(requested.length, 2, 'Denied requests never fetch storage content');
});

test('byte ranges are forwarded only after authorization and raw asset extensions are not duplicated', async (t) => {
  const f = fixture([{ ...file('raw'), deliveryType: 'authenticated', publicId: 'chefu/cloudence/viewer/file.txt' }]);
  t.mock.method(cloudinary, 'url', (_id: string, options?: { type?: string; format?: string }) => {
    assert.equal(options?.format, undefined);
    return 'https://res.cloudinary.com/test/raw/authenticated/internal/file.txt';
  });
  t.mock.method(global, 'fetch', async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get('range'), 'bytes=0-2');
    assert.equal(new Headers(init?.headers).get('accept-encoding'), 'identity');
    return new Response('abc', { status: 206, headers: { 'Content-Range': 'bytes 0-2/10' } });
  });
  assert.equal((await f.service.openContent(viewer, 'raw', { range: 'bytes=0-2' })).upstream.status, 206);
  await assert.rejects(f.service.openContent(viewer, 'raw', { range: 'bytes=0-1,5-6' }), /single byte range/);
});

test('folders validate names and sections, reject duplicates, and preserve concurrent creates', async () => {
  const f = fixture();
  await Promise.all([
    f.service.folders.save(viewer, { section: 'documents', name: '  Invoices  ' }),
    f.service.folders.save(viewer, { section: 'images', name: 'Holidays' }),
  ]);
  const state = await f.service.folders.read(viewer);
  assert.equal(state.folders.length, 2);
  assert.equal(state.folders[0].name, 'Invoices');
  await assert.rejects(f.service.folders.save(viewer, { section: 'documents', name: 'INVOICES' }), /already exists/);
  await f.service.folders.save(viewer, { section: 'images', name: 'Invoices' });
  for (const name of ['', '..', 'bad/name', 'x'.repeat(81)]) await assert.rejects(f.service.folders.save(viewer, { section: 'documents', name }), /folder name/);
  await assert.rejects(f.service.folders.save(viewer, { section: 'invalid', name: 'Valid' }), /valid file section/);
  await assert.rejects(f.service.folders.save({ ...viewer, uid: 'other' }, { id: state.folders[0].id, name: 'Stolen' }), /not found/);
});

test('folder moves are personal and do not change file permissions, storage, or quota', async () => {
  const shared = file('shared', 'owner', 'owner@example.com');
  const f = fixture([shared]);
  const created = await f.service.folders.save(viewer, { section: 'documents', name: 'Work' });
  const folderId = created.folders[0].id;
  await f.service.folders.move(viewer, shared.id, folderId);
  assert.deepEqual(f.records.get('cloudenceFiles/shared'), shared);
  assert.deepEqual(f.operations, { quotaReads: 0, quotaWrites: 0 });
  assert.deepEqual((await f.service.folders.read({ ...viewer, uid: 'owner' })).folders, []);
  const listed = await f.service.list(viewer, { section: 'documents', folderId });
  assert.equal(listed.documents[0].folderId, folderId);
  assert.equal(listed.documents[0].isOwner, false);
  assert.deepEqual(listed.documents[0].users, []);
  const imageFolder = (await f.service.folders.save(viewer, { section: 'images', name: 'Photos' })).folders.find((folder) => folder.section === 'images')!;
  await assert.rejects(f.service.folders.move(viewer, shared.id, imageFolder.id), /same section/);
  await assert.rejects(f.service.list(viewer, { section: 'images', folderId }), /not found/);
  f.records.set('cloudenceFiles/shared', { ...shared, users: [] });
  assert.equal((await f.service.list(viewer, { section: 'documents', folderId })).documents.length, 0);
  await assert.rejects(f.service.folders.move(viewer, shared.id, null), /permission/);
  f.records.set('cloudenceFiles/shared', { ...shared, shareExpiresAt: '2000-01-01' });
  await assert.rejects(f.service.folders.move(viewer, shared.id, folderId), /permission/);
});

test('renaming and deleting folders preserve files and return placements to the section', async () => {
  const original = file('owned');
  const f = fixture([original]);
  const folder = (await f.service.folders.save(viewer, { section: 'documents', name: 'Drafts' })).folders[0];
  await f.service.folders.move(viewer, original.id, folder.id);
  await f.service.folders.save(viewer, { id: folder.id, name: 'Final' });
  assert.equal((await f.service.folders.read(viewer)).folders[0].name, 'Final');
  await f.service.folders.save(viewer, { id: folder.id, remove: true });
  const state = await f.service.folders.read(viewer);
  assert.equal(state.folders.length, 0);
  assert.deepEqual(state.placements, {});
  assert.deepEqual(f.records.get('cloudenceFiles/owned'), original);
  await assert.rejects(f.service.folders.move(viewer, original.id, folder.id), /not found/);
});

test('folder pages read only their selected files instead of relying on the recent-file query window', async () => {
  const f = fixture([file('a'), file('b'), file('c'), file('unrelated')]);
  const folder = (await f.service.folders.save(viewer, { section: 'documents', name: 'Archive' })).folders[0];
  for (const id of ['a', 'b', 'c']) await f.service.folders.move(viewer, id, folder.id);
  const first = await f.service.list(viewer, { section: 'documents', folderId: folder.id, limit: 2 });
  assert.equal(first.nextOffset, 2);
  assert.deepEqual(first.documents.map((file) => file.id), ['a', 'b']);
  assert.deepEqual(f.profileBatches[0], ['cloudenceFiles/a', 'cloudenceFiles/b']);
  const next = await f.service.list(viewer, { section: 'documents', folderId: folder.id, offset: 2, limit: 2 });
  assert.deepEqual(next.documents.map((file) => file.id), ['c']);
  assert.equal(next.nextOffset, undefined);
});

test('folder uploads place files atomically and clean up assets if the folder disappears during upload', async () => withUploadConfig(async () => {
  const f = fixture();
  const folder = (await f.service.folders.save(viewer, { section: 'documents', name: 'Uploads' })).folders[0];
  const result = await f.service.upload(viewer, Buffer.from('content'), 'test.txt', 'text/plain', folder.id);
  assert.equal((await f.service.folders.read(viewer)).placements[result.id], folder.id);
  f.setUploadHandler(async () => { await f.service.folders.save(viewer, { id: folder.id, remove: true }); });
  await assert.rejects(f.service.upload(viewer, Buffer.from('other'), 'second.txt', 'text/plain', folder.id), /not found/);
  assert.equal(f.deletions.length, 1);
  assert.equal((await f.service.usage(viewer)).used, 7);
}));

test('bulk folder moves are bounded, atomic, and preserve concurrent organization', async () => {
  const f = fixture([file('a'), file('b'), file('c'), { ...file('denied', 'stranger'), users: [] }]);
  const folder = (await f.service.folders.save(viewer, { section: 'documents', name: 'Work' })).folders[0];
  await assert.rejects(f.service.folders.moveMany(viewer, ['a', 'denied'], folder.id), /permission/);
  assert.deepEqual((await f.service.folders.read(viewer)).placements, {});
  await assert.rejects(f.service.folders.moveMany(viewer, Array(51).fill('a'), folder.id), /50/);
  await assert.rejects(f.service.folders.moveMany(viewer, [], folder.id), /valid files/);
  await assert.rejects(f.service.folders.moveMany(viewer, ['bad/path'], folder.id), /valid files/);
  await Promise.all([f.service.folders.moveMany(viewer, ['a', 'b', 'a'], folder.id), f.service.folders.moveMany(viewer, ['c'], folder.id)]);
  assert.deepEqual((await f.service.folders.read(viewer)).placements, { a: folder.id, b: folder.id, c: folder.id });
  assert.deepEqual(f.operations, { quotaReads: 0, quotaWrites: 0 });
  assert.equal(f.uploads.length, 0);
});

test('explicit folder cleanup is bounded and removes stale placements without modifying live files', async () => {
  const live = file('live');
  const f = fixture([live]);
  const folder = (await f.service.folders.save(viewer, { section: 'documents', name: 'Work' })).folders[0];
  const placements = Object.fromEntries([...Array.from({ length: 150 }, (_, index) => [`deleted-${String(index).padStart(3, '0')}`, folder.id]), ['live', folder.id]]);
  f.records.set('cloudenceFolders/viewer', { folders: [folder], placements });
  const reads = f.transactionReads.length;
  await f.service.folders.save(viewer, { id: folder.id, name: 'Current' });
  assert.equal(f.transactionReads.length - reads, 21, 'Mutation cleanup reads only metadata plus 20 placements');
  assert.equal(Object.keys((await f.service.folders.read(viewer)).placements).length, 131);
  const checked = f.transactionReads.length;
  const first = await f.service.folders.cleanup(viewer);
  assert.equal(first.checked, 100);
  assert.equal(first.cleaned, 100);
  assert.equal(f.transactionReads.length - checked, 101);
  assert.equal(first.remaining, 31);
  const last = await f.service.folders.cleanup(viewer);
  assert.equal(last.cleaned, 30);
  assert.equal(last.remaining, 0);
  assert.deepEqual((await f.service.folders.read(viewer)).placements, { live: folder.id });
  assert.deepEqual(f.records.get('cloudenceFiles/live'), live);
});

test('file deletion clears its owner placement in the same transaction', async () => {
  const f = fixture([file('owned')]);
  const folder = (await f.service.folders.save(viewer, { section: 'documents', name: 'Work' })).folders[0];
  await f.service.folders.move(viewer, 'owned', folder.id);
  await f.service.remove(viewer, 'owned');
  assert.equal((await f.service.folders.read(viewer)).placements.owned, undefined);
  assert.equal(f.records.get('cloudenceFiles/owned')?.isDeleted, true);
});

test('cleanup removes nonexistent folder references without extra file reads', async () => {
  const f = fixture([file('owned')]);
  f.records.set('cloudenceFolders/viewer', { folders: [], placements: { owned: 'missing-folder' } });
  const result = await f.service.folders.cleanup(viewer);
  assert.equal(result.cleaned, 1);
  assert.equal(f.transactionReads.length, 1);
  assert.deepEqual((await f.service.folders.read(viewer)).placements, {});
});
