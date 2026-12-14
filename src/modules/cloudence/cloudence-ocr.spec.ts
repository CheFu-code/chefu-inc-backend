import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceOcrService } from './cloudence-ocr.service';
import { contentRevision, OCR_COLLECTION, OCR_LIMITS, validateContentPages } from './cloudence-ocr';
import { CloudenceRetentionService } from './cloudence-retention.service';
import { COLLECTION } from './cloudence.constants';
import { file, libraryFixture, owner, stranger } from './testing/library-fixture.testing';

const page = (text = 'Cloudence invoice reference Alpha 2026', source = 'ocr') => ({ page: 1, text, source, width: 400, height: 200, confidence: source === 'ocr' ? 87 : null,
  boxes: [{ text: 'Cloudence', confidence: 90, x0: 1, y0: 1, x1: 100, y1: 20 }] });
function fixture() {
  const f = libraryFixture();
  f.records.set(`${COLLECTION}/file`, { ...file(), extension: 'pdf', sha256: 'first' });
  const service = new CloudenceOcrService(f.firebase, f.billing);
  return { f, service };
}
async function index(service: CloudenceOcrService, text?: string) {
  const claim = await service.claim(owner, 'file');
  assert.equal(claim.state, 'claimed');
  await service.finish(owner, 'file', { lease: claim.lease, state: 'completed', pages: [page(text)] });
}
test('only paid users can claim, save, scan and search; cross-account and shared files stay private', async () => {
  const { f, service } = fixture();
  f.plan = 'free';
  await assert.rejects(service.claim(owner, 'file'), /Pro/);
  await assert.rejects(service.search(owner, 'invoice'), /Pro/);
  await assert.rejects(service.candidates(owner), /Pro/);
  await assert.rejects(service.finish(owner, 'file', { lease: 'a'.repeat(36), state: 'failed' }), /Pro/);
  for (const plan of ['50gb', '100gb'] as const) { f.plan = plan; assert.equal((await service.claim(owner, 'file')).state, plan === '50gb' ? 'claimed' : 'processing'); }
  await assert.rejects(service.claim(stranger, 'file'), /not found/);
  await assert.rejects(service.finish(stranger, 'file', { lease: 'a'.repeat(36), state: 'failed' }), /not found/);
  assert.equal((await service.search(stranger, 'invoice')).results.length, 0);
  assert.equal((await service.candidates(stranger)).files.length, 0);
});
test('leases prevent duplicate processing, allow cancellation/retry, reject old saves and stale versions', async () => {
  const { f, service } = fixture();
  const claims = await Promise.all([service.claim(owner, 'file'), service.claim(owner, 'file')]);
  assert.deepEqual(claims.map(value => value.state), ['claimed', 'processing']);
  const lease = claims[0].lease;
  await assert.rejects(service.finish(owner, 'file', { lease: 'x'.repeat(36), state: 'failed' }), /expired/);
  await service.finish(owner, 'file', { lease, state: 'pending' });
  const retry = await service.claim(owner, 'file'); assert.equal(retry.state, 'claimed');
  await assert.rejects(service.finish(owner, 'file', { lease, state: 'completed', pages: [page()] }), /expired/);
  f.records.get(`${COLLECTION}/file`).sha256 = 'changed';
  await assert.rejects(service.finish(owner, 'file', { lease: retry.lease, state: 'completed', pages: [page()] }), /expired/);
  const changed = await service.claim(owner, 'file');
  await service.finish(owner, 'file', { lease: changed.lease, state: 'failed' });
  const expired = await service.claim(owner, 'file');
  f.records.get(`${OCR_COLLECTION}/file`).leaseUntil = 0;
  await assert.rejects(service.finish(owner, 'file', { lease: expired.lease, state: 'completed', pages: [page()] }), /expired/);
  assert.equal((await service.claim(owner, 'file')).state, 'claimed');
});
test('completed indexes are reused across renames and moves, with no duplicate writes', async () => {
  const { f, service } = fixture(); await index(service);
  const writes = f.operations.writes;
  f.records.get(`${COLLECTION}/file`).name = 'renamed.pdf';
  f.records.get(`${COLLECTION}/file`).updatedAt = new Date().toISOString();
  assert.equal((await service.claim(owner, 'file')).state, 'completed');
  assert.equal(f.operations.writes, writes);
  assert.equal((await service.candidates(owner)).files.length, 0);
});
test('exact word/phrase search returns current filename, matching page and safe plain-text snippet', async () => {
  const { f, service } = fixture(); await index(service, 'An invoice for Alpha 2026. <script>alert(1)</script>');
  const result = await service.search(owner, 'alpha 2026');
  assert.equal(result.results.length, 1); assert.equal(result.results[0].page, 1);
  assert.match(result.results[0].snippet, /Alpha 2026/); assert.equal(result.results[0].confidence, 87);
  assert.equal((await service.search(owner, 'missing phrase')).results.length, 0);
  assert.equal((await service.search(owner, 'alph')).results.length, 0);
  await assert.rejects(service.search(owner, 'x'), /2–200/);
  f.records.get(`${COLLECTION}/file`).sha256 = 'other';
  assert.equal((await service.search(owner, 'invoice')).results.length, 0);
  f.records.get(`${COLLECTION}/file`).sha256 = 'first';
  f.records.get(`${COLLECTION}/file`).isDeleted = true;
  assert.equal((await service.search(owner, 'invoice')).results.length, 0);
  assert.ok(f.operations.queries.every(query => query.filters.some(([field, op, value]) => field === 'ownerId' && op === '==' && value === owner.uid)));
});
test('format, size, language, page, coordinate and text limits reject unsafe input', async () => {
  const { f, service } = fixture();
  f.records.get(`${COLLECTION}/file`).extension = 'svg'; await assert.rejects(service.claim(owner, 'file'), /support/);
  f.records.get(`${COLLECTION}/file`).extension = 'png'; f.records.get(`${COLLECTION}/file`).size = OCR_LIMITS.bytes + 1;
  await assert.rejects(service.claim(owner, 'file'), /20 MB/);
  f.records.get(`${COLLECTION}/file`).size = 10;
  await assert.rejects(service.claim(owner, 'file', 'osd'), /English/);
  assert.throws(() => validateContentPages(Array.from({ length: 31 }, (_, i) => ({ ...page(), page: i + 1 }))), /30/);
  assert.throws(() => validateContentPages([{ ...page(), text: 'x'.repeat(100001) }]), /limit/);
  assert.throws(() => validateContentPages([{ ...page(), confidence: NaN }]), /Invalid/);
  assert.throws(() => validateContentPages([{ ...page(), boxes: [{ text: 'x', confidence: 50, x0: 500, x1: 10, y0: 1, y1: 2 }] }]), /coordinates/);
  assert.throws(() => validateContentPages([{ ...page(), page: 2 }]), /Invalid/);
  const claim = await service.claim(owner, 'file');
  await assert.rejects(service.finish(owner, 'file', { lease: claim.lease, state: 'completed', pages: [page(Array.from({ length: 4097 }, (_, i) => `word${i}`).join(' '))] }), /unique/);
});
test('deleting a file erases its index in the same transaction', async () => {
  const { f, service } = fixture(); await index(service);
  const retention = new CloudenceRetentionService(f.firebase, f.billing, f.r2, f.cloudinary);
  await retention.trash(owner, 'file');
  assert.equal(f.records.has(`${OCR_COLLECTION}/file`), false);
  assert.notEqual(contentRevision({ ...file(), sha256: 'a' }), contentRevision({ ...file(), sha256: 'b' }));
});

test('Android ML Kit and web OCR results use one account-scoped index and accept unavailable confidence', async () => {
  const { f, service } = fixture();
  for (const id of ['android', 'web']) {
    f.records.set(`${COLLECTION}/${id}`, { ...file(id), extension: 'png', type: 'image', sha256: id });
    const claim = await service.claim(owner, id);
    const recognized = id === 'android' ? { ...page('Shared searchable invoice Alpha'), confidence: null,
      boxes: [{ text: 'Shared searchable invoice Alpha', confidence: null, level: 'block', x0: 0, y0: 0, x1: 100, y1: 40 },
        { text: 'Shared searchable', confidence: 92, level: 'line', x0: 0, y0: 0, x1: 100, y1: 20 },
        { text: 'Shared', confidence: 94, level: 'element', x0: 0, y0: 0, x1: 40, y1: 20 }] } : page('Shared searchable invoice Alpha');
    await service.finish(owner, id, { lease: claim.lease, state: 'completed', pages: [recognized] });
    assert.equal((await service.claim(owner, id)).state, 'completed');
  }
  const results = await service.search(owner, 'searchable invoice');
  assert.deepEqual(results.results.map(item => item.id).sort(), ['android', 'web']);
  assert.equal(results.results.find(item => item.id === 'android')?.confidence, null);
  assert.equal((await service.search(stranger, 'searchable invoice')).results.length, 0);
  assert.equal(f.records.get(`${OCR_COLLECTION}/android`).pages[0].boxes[0].level, 'block');
});
