import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { Writable } from 'node:stream';
import { inflateRawSync } from 'node:zlib';
import { CloudenceArchivesService, MAX_ARCHIVE_BYTES } from './cloudence-archives.service';
import { CloudenceFoldersService } from './cloudence-folders.service';
import { CloudenceService } from './cloudence.service';
import { COLLECTION } from './cloudence.constants';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';

function fixture() {
  const f = libraryFixture();
  const contents = new Map<string, string>();
  const files = { openContent: async (_user: unknown, id: string) => ({ file: f.records.get(`${COLLECTION}/${id}`), upstream: new Response(contents.get(id) || '') }) } as CloudenceService;
  const service = new CloudenceArchivesService(f.firebase, new CloudenceFoldersService(f.firebase), files);
  const add = (id: string, name: string, content: string) => {
    contents.set(id, content);
    f.records.set(`${COLLECTION}/${id}`, { ...file(id), name, size: Buffer.byteLength(content) });
  };
  return { f, files, service, add };
}

// Independent central-directory reader verifies the actual ZIP bytes using Node's inflater.
function unzip(buffer: Buffer) {
  const zip64 = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x06, 0x06]));
  const end = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'ZIP has an end-of-central-directory record');
  const count = zip64 >= 0 ? Number(buffer.readBigUInt64LE(zip64 + 32)) : buffer.readUInt16LE(end + 10);
  let position = zip64 >= 0 ? Number(buffer.readBigUInt64LE(zip64 + 48)) : buffer.readUInt32LE(end + 16);
  const entries: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buffer.readUInt32LE(position), 0x02014b50);
    const method = buffer.readUInt16LE(position + 10), size = buffer.readUInt32LE(position + 20);
    const nameLength = buffer.readUInt16LE(position + 28), extra = buffer.readUInt16LE(position + 30), comment = buffer.readUInt16LE(position + 32);
    const name = buffer.subarray(position + 46, position + 46 + nameLength).toString('utf8');
    const local = buffer.readUInt32LE(position + 42);
    const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const data = buffer.subarray(start, start + size);
    entries[name] = (method === 8 ? inflateRawSync(data) : data).toString('utf8');
    position += 46 + nameLength + extra + comment;
  }
  return entries;
}

async function download(service: CloudenceArchivesService, input: { fileIds?: string[]; folderId?: string }) {
  const chunks: Buffer[] = [];
  const output = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  await service.stream(owner, input, output, () => {}, new AbortController().signal);
  return unzip(Buffer.concat(chunks));
}

test('ZIP contents round-trip, preserve duplicate files, and sanitize extraction paths', async () => {
  const { service, add } = fixture();
  add('a', 'Report.txt', 'first report');
  add('b', 'report.txt', 'second report');
  add('c', '../secret\n.txt', 'third report');
  const entries = await download(service, { fileIds: ['a', 'b', 'c'] });
  assert.equal(entries['Report.txt'], 'first report');
  assert.equal(entries['report (2).txt'], 'second report');
  assert.equal(Object.keys(entries).length, 3);
  for (const name of Object.keys(entries)) assert.ok(!name.includes('/') && !name.includes('\\') && !name.includes('\n'));
});

test('whole folders include every placed file beyond the visible page and support empty folders', async () => {
  const { f, service, add } = fixture();
  const placements: Record<string, string> = {};
  for (let i = 0; i < 105; i++) { add(`f${i}`, `${i}.txt`, `content ${i}`); placements[`f${i}`] = 'folder'; }
  f.records.set('cloudenceFolders/owner', { folders: [{ id: 'folder', name: 'Work', section: 'documents', createdAt: '' }], placements });
  const entries = await download(service, { folderId: 'folder' });
  assert.equal(Object.keys(entries).length, 105);
  assert.equal(entries['Work/104.txt'], 'content 104');
  f.records.get('cloudenceFolders/owner').placements = {};
  assert.deepEqual(await download(service, { folderId: 'folder' }), { 'Work/': '' });
});

test('preflight denies other accounts, expired shares, unsafe inputs and oversized archives before reading content', async () => {
  const { f, service, add } = fixture();
  add('a', 'a.txt', 'private');
  await assert.rejects(service.prepare(stranger, { fileIds: ['a'] }), /permission/);
  f.records.get(`${COLLECTION}/a`).shareExpiresAt = '2020-01-01T00:00:00Z';
  await assert.rejects(service.prepare({ ...stranger, email: 'friend@example.test' }, { fileIds: ['a'] }), /permission/);
  await assert.rejects(service.prepare(owner, { fileIds: ['../a'] }), /valid/);
  await assert.rejects(service.prepare(owner, { fileIds: ['a'], folderId: 'folder' }), /Choose/);
  f.records.get(`${COLLECTION}/a`).size = MAX_ARCHIVE_BYTES + 1;
  await assert.rejects(service.prepare(owner, { fileIds: ['a'] }), /10 GB/);
  await assert.rejects(service.prepare(stranger, { folderId: 'folder' }), /not found/);
});

test('cancellation releases the account slot and failed file reads abort instead of producing a successful partial ZIP', async () => {
  const { service, files, add } = fixture();
  add('a', 'a.txt', 'content');
  const controller = new AbortController();
  const output = new Writable({ write(_chunk, _encoding, done) { controller.abort(); done(); } });
  await assert.rejects(service.stream(owner, { fileIds: ['a'] }, output, () => {}, controller.signal));
  assert.equal((await download(service, { fileIds: ['a'] }))['a.txt'], 'content');
  files.openContent = async () => { throw new Error('Storage unavailable'); };
  await assert.rejects(download(service, { fileIds: ['a'] }), /Storage unavailable/);
});
