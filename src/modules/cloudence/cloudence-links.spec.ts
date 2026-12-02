import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CloudenceLinksService, linkOptions, tokenHash } from './cloudence-links.service';
import { COLLECTION, LINK_COLLECTION } from './cloudence.constants';
import { libraryFixture, file, owner, stranger } from './testing/library-fixture.testing';
import { CloudencePublicLinksController } from './cloudence-links.controller';

function setup() {
  const f = libraryFixture(); f.records.set(`${COLLECTION}/file`, file());
  const service = new CloudenceLinksService(f.firebase, f.billing, f.limits);
  const create = async () => {
    const result = await service.create(owner, 'file', { password: 'correct password', days: 1, maxDownloads: 1 });
    const token = new URL(result.url).pathname.split('/').at(-1)!;
    return { token, id: tokenHash(token) };
  };
  return { f, service, create };
}
test('link settings validate passwords, expiry and download limits', () => {
  for (const body of [{ password: 'short' }, { password: 'x'.repeat(129) }, { password: 'valid-pass', days: 0 },
    { password: 'valid-pass', days: 31 }, { password: 'valid-pass', maxDownloads: 0 }, { password: 'valid-pass', maxDownloads: 1.5 }]) assert.throws(() => linkOptions(body));
  assert.deepEqual(linkOptions({ password: 'valid-pass' }), { password: 'valid-pass', days: 7, maxDownloads: 10 });
});
test('links require the owner and live Pro Plus; tokens and passwords are not stored in plaintext', async t => {
  const previous = process.env.CLOUDENCE_R2_DELIVERY_URL;
  process.env.CLOUDENCE_R2_DELIVERY_URL = 'https://files.example.test';
  t.after(() => { if (previous === undefined) delete process.env.CLOUDENCE_R2_DELIVERY_URL; else process.env.CLOUDENCE_R2_DELIVERY_URL = previous; });
  const { f, service, create } = setup();
  await assert.rejects(service.create(stranger, 'file', { password: 'valid-pass' }), /owner/);
  f.plan = '50gb'; await assert.rejects(create(), /Pro Plus/); f.plan = '100gb';
  const { id, token } = await create(), stored = f.records.get(`${LINK_COLLECTION}/${id}`);
  assert.equal(stored.passwordHash.includes('correct password'), false);
  assert.equal(JSON.stringify(stored).includes(token), false);
  assert.equal(stored.passwordHash.length, 64);
  const listed = (await service.list(owner, 'file')).links[0];
  assert.equal('passwordHash' in listed, false); assert.equal('salt' in listed, false);
  await assert.rejects(service.unlock(token, 'incorrect', 'ip'), /Password/);
  const results = await Promise.allSettled([service.unlock(token, 'correct password', 'ip'), service.unlock(token, 'correct password', 'ip')]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  const success = results.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<{ ticket: string }>;
  assert.equal((await service.grant(token, success.value.ticket)).key, 'cloudence/owner/file');
  // Resuming a session does not consume another download.
  await service.grant(token, success.value.ticket); assert.equal(stored.downloads, 0);
  assert.equal(f.operations.readOnlyTransactions, 2);
  assert.equal(f.records.get(`${LINK_COLLECTION}/${id}`).downloads, 1);
  await assert.rejects(service.revoke(stranger, 'file', id));
  await service.revoke(owner, 'file', id);
  await assert.rejects(service.grant(token, success.value.ticket), /revoked/);
});
test('concurrent creates preserve the per-file active-link limit', async t => {
  const previous = process.env.CLOUDENCE_R2_DELIVERY_URL;
  process.env.CLOUDENCE_R2_DELIVERY_URL = 'https://files.example.test';
  t.after(() => { if (previous === undefined) delete process.env.CLOUDENCE_R2_DELIVERY_URL; else process.env.CLOUDENCE_R2_DELIVERY_URL = previous; });
  const { f, create } = setup();

  for (let index = 0; index < 19; index++) await create();
  const concurrent = await Promise.allSettled([create(), create()]);
  assert.equal(concurrent.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(concurrent.filter(result => result.status === 'rejected').length, 1);
  assert.equal(f.records.get(`${COLLECTION}/file`).protectedLinkRevision, 20);
  assert.equal((await f.firebase.db().collection(LINK_COLLECTION).where('fileId', '==', 'file').get()).size, 20);
});
test('download grants fail after subscription loss, deletion, expiry and an invalid session', async t => {
  const previous = process.env.CLOUDENCE_R2_DELIVERY_URL; process.env.CLOUDENCE_R2_DELIVERY_URL = 'https://files.example.test';
  t.after(() => { if (previous === undefined) delete process.env.CLOUDENCE_R2_DELIVERY_URL; else process.env.CLOUDENCE_R2_DELIVERY_URL = previous; });
  const { f, service, create } = setup(), { token, id } = await create();
  const { ticket } = await service.unlock(token, 'correct password', 'ip');
  await assert.rejects(service.grant(token, 'a'.repeat(43)), /expired/);
  f.plan = 'free'; await assert.rejects(service.grant(token, ticket), /unavailable/); f.plan = '100gb';
  f.records.get(`${COLLECTION}/file`).isDeleted = true;
  await assert.rejects(service.grant(token, ticket), /unavailable/); f.records.get(`${COLLECTION}/file`).isDeleted = false;
  f.records.get(`${LINK_COLLECTION}/${id}`).expiresAt = { toMillis: () => Date.now() - 1 };
  await assert.rejects(service.grant(token, ticket), /expired/);
});
test('anonymous delivery endpoints reject callers without the Worker secret before invoking the service', async t => {
  const previous = process.env.CLOUDENCE_DELIVERY_SECRET; process.env.CLOUDENCE_DELIVERY_SECRET = 's'.repeat(32);
  t.after(() => { if (previous === undefined) delete process.env.CLOUDENCE_DELIVERY_SECRET; else process.env.CLOUDENCE_DELIVERY_SECRET = previous; });
  let calls = 0;
  const controller = new CloudencePublicLinksController({ unlock: () => { calls++; }, grant: () => { calls++; } } as any);
  const request = { get: () => '' } as any;
  assert.throws(() => controller.unlock(request, 'a'.repeat(43), { password: 'valid-pass' }), /authorization/);
  assert.throws(() => controller.grant(request, 'a'.repeat(43), { ticket: 'a'.repeat(43) }), /authorization/);
  assert.equal(calls, 0);
});
