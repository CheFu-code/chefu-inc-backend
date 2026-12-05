import assert from 'node:assert/strict';
import test from 'node:test';
import { CompanyProductsService } from './company-products.service';
import { GooglePlayListingReader, PLAY_PACKAGES, selectListing, type PlayListing } from './google-play-listing.reader';
import type { FirebaseAdminService } from '../firebase-admin/firebase-admin.service';

const listing = { language: 'en-US', title: 'Published title', shortDescription: 'Published summary' };
function firebase(saved = new Map<string, PlayListing>()) {
  let reads = 0;
  let writes = 0;
  const client = { db: () => ({ collection: (name: string) => {
    assert.equal(name, 'companyPlayListings');
    return { doc: (id: string) => ({
      get: async () => { reads++; return { data: () => saved.get(id) }; },
      set: async (value: PlayListing) => { writes++; saved.set(id, value); },
    }) };
  } }) } as unknown as FirebaseAdminService;
  return { client, saved, counts: () => ({ reads, writes }) };
}

void test('selects configured English locale, then English fallback; rejects malformed data', () => {
  assert.equal(selectListing({ listings: [listing, { ...listing, language: 'en-ZA', title: 'Local title' }] }, 'en-ZA').title, 'Local title');
  assert.equal(selectListing({ listings: [listing] }, 'en-ZA').title, 'Published title');
  for (const value of [{}, { listings: [null, {}] }, { listings: [{ ...listing, title: '' }] }, { listings: [{ ...listing, language: 'fr-FR' }] }]) {
    assert.throws(() => selectListing(value, 'en-ZA'));
  }
});

void test('reads and deletes only its own snapshot, without committing or editing store content', async () => {
  const requests: { url: string; method: string }[] = [];
  const reader = new GooglePlayListingReader(async (url, method) => {
    requests.push({ url, method });
    if (method === 'POST') return { id: 'snapshot-id' };
    if (method === 'GET') return { listings: [listing] };
    return {};
  });
  const result = await reader.read(PLAY_PACKAGES[0]);
  assert.equal(result.title, listing.title);
  assert.deepEqual(requests.map(item => item.method), ['POST', 'GET', 'DELETE']);
  assert.ok(requests[1].url.endsWith('/edits/snapshot-id/listings'));
  assert.ok(requests[2].url.endsWith('/edits/snapshot-id'));
  await assert.rejects(reader.read('unknown.package'));
  assert.equal(requests.length, 3);
});

void test('cleans up the snapshot even when a listing request fails', async () => {
  const methods: string[] = [];
  const reader = new GooglePlayListingReader(async (_url, method) => {
    methods.push(method);
    if (method === 'POST') return { id: 'our-snapshot' };
    if (method === 'GET') throw new Error('upstream failure');
    return {};
  });
  await assert.rejects(reader.read(PLAY_PACKAGES[0]));
  assert.deepEqual(methods, ['POST', 'GET', 'DELETE']);
});

void test('unconfigured identity returns no listings and makes no database reads', async () => {
  const db = firebase();
  assert.deepEqual(await new CompanyProductsService(db.client, null).getListings(), { listings: [] });
  assert.deepEqual(db.counts(), { reads: 0, writes: 0 });
});

void test('deduplicates simultaneous refreshes and persists daily results across service instances', async () => {
  const db = firebase();
  let snapshots = 0;
  const reader = new GooglePlayListingReader(async (_url, method) => {
    if (method === 'POST') { snapshots++; return { id: 'snapshot' }; }
    return method === 'GET' ? { listings: [listing] } : {};
  });
  const service = new CompanyProductsService(db.client, reader);
  const results = await Promise.all([service.getListings(), service.getListings()]);
  assert.equal(results[0].listings.length, 4);
  assert.deepEqual(results[0], results[1]);
  assert.equal(snapshots, 4);
  await service.getListings();
  assert.equal(snapshots, 4);
  const restarted = new CompanyProductsService(db.client, reader);
  await restarted.getListings();
  assert.equal(snapshots, 4);
  assert.equal(db.counts().writes, 4);
});

void test('upstream failure keeps last good data and backs off instead of retrying on each visit', async () => {
  const db = firebase(new Map(PLAY_PACKAGES.map(packageName => [packageName, {
    packageName, ...listing, updatedAt: new Date(Date.now() - 2 * 86400_000).toISOString(),
  }])));
  let attempts = 0;
  const reader = new GooglePlayListingReader(async () => { attempts++; throw new Error('secret upstream response'); });
  const service = new CompanyProductsService(db.client, reader);
  const result = await service.getListings();
  assert.equal(result.listings.length, 4);
  assert.equal(result.listings[0].title, listing.title);
  await service.getListings();
  assert.equal(attempts, 4);
  assert.equal(db.counts().writes, 0);
});

void test('malformed upstream listings are omitted when no previous value exists', async () => {
  const db = firebase();
  const reader = new GooglePlayListingReader(async (_url, method) => method === 'POST' ? { id: 'ours' } : {});
  assert.deepEqual(await new CompanyProductsService(db.client, reader).getListings(), { listings: [] });
});

void test('concurrent apps use sequential, isolated snapshots for the shared identity', async () => {
  const methods: string[] = [];
  const reader = new GooglePlayListingReader(async (_url, method) => {
    methods.push(method);
    if (method === 'POST') return { id: 'snapshot' };
    return method === 'GET' ? { listings: [listing] } : {};
  });
  await Promise.all([reader.read(PLAY_PACKAGES[0]), reader.read(PLAY_PACKAGES[1])]);
  assert.deepEqual(methods, ['POST', 'GET', 'DELETE', 'POST', 'GET', 'DELETE']);
});
