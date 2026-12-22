import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSecretHash, oauthCostFixture, type CostClient } from './oauth-cost.testing';

for (const [kind, reads] of [['built-in', 3], ['dynamic-public', 3], ['dynamic-confidential', 5]] as const) {
  for (const grant of ['code', 'refresh'] as const) {
    void test(`${kind} ${grant} grant counts registry reads and preserves the two required writes`, async () => {
      const fixture = oauthCostFixture(kind as CostClient);
      const body = grant === 'code' ? fixture.codeBody : fixture.refreshBody;
      await fixture.service.token(body, fixture.request());
      assert.deepEqual(fixture.stats, { reads, writes: 2 });
    });
  }
}

void test('a new HTTP request rechecks registry revocation and never accepts the previous request snapshot', async () => {
  const f = oauthCostFixture('dynamic-public');
  await f.service.token(f.codeBody, f.request());
  f.rows.set(f.appKey, { ...f.rows.get(f.appKey)!, status: 'revoked' });
  f.stats.reads = 0; f.stats.writes = 0;
  await assert.rejects(f.service.token(f.refreshBody, f.request()), /Unknown OAuth client/);
  assert.deepEqual(f.stats, { reads: 1, writes: 0 });
});

for (const grant of ['code', 'refresh'] as const) {
  void test(`${grant} grant rejects a secret rotated during this same request`, async () => {
    const f = oauthCostFixture('dynamic-confidential');
    const original = f.apps.getAppRecord.bind(f.apps);
    let calls = 0;
    f.apps.getAppRecord = async (id, request) => {
      const record = await original(id, request);
      if (++calls === 2) {
        f.rows.set(f.appKey, { ...f.rows.get(f.appKey)!, active_secret_version: 'v2' });
        f.rows.set(`oauth_app_secrets/${f.clientId}:v2`, { secret_hash: await fixtureSecretHash('new-secret') });
      }
      return record;
    };
    const body = grant === 'code' ? f.codeBody : f.refreshBody;
    await assert.rejects(f.service.token(body, f.request()), /[Ii]nvalid client secret|valid client secret/);
    assert.deepEqual(f.stats, { reads: 3, writes: 0 });
    await f.service.token({ ...body, client_secret: 'new-secret' }, f.request());
    assert.equal(f.stats.writes, 2);
  });
}

void test('registry failures are shared only within a request; identities and later requests remain independent', async () => {
  const f = oauthCostFixture('dynamic-public');
  const request = f.request();
  await Promise.all([f.apps.getAppRecord(f.clientId, request), f.apps.getAppRecord(f.clientId, request)]);
  assert.equal(f.stats.reads, 1);
  await f.apps.getAppRecord('other-client', request);
  assert.equal(f.stats.reads, 2);
  await f.apps.getAppRecord(f.clientId, f.request());
  assert.equal(f.stats.reads, 3);
  const db = f.firebase.db;
  let failures = 0;
  f.firebase.db = (() => { failures++; throw new Error('unavailable'); }) as typeof db;
  const failedRequest = f.request();
  await assert.rejects(f.apps.getAppRecord(f.clientId, failedRequest), /unavailable/);
  await assert.rejects(f.apps.getAppRecord(f.clientId, failedRequest), /unavailable/);
  assert.equal(failures, 1);
  f.firebase.db = db;
  assert.ok(await f.apps.getAppRecord(f.clientId, f.request()));
});
