import test from 'node:test';
import assert from 'node:assert/strict';
import { runLoad } from './cloudence-load.mjs';
test('load runner caps concurrency, reports throttling, and keeps credentials out of its report', async () => {
  let active = 0, maximum = 0, calls = 0;
  const report = await runLoad({ baseUrl: 'https://staging.example.test', fixtures: [{ accessToken: 'secret', fileId: 'file' }], mode: 'delivery', requests: 8, concurrency: 2, rps: 10000 }, async (_url, options) => {
    assert.equal(options.method, 'HEAD'); assert.equal(options.headers.Authorization, 'Bearer secret');
    active++; maximum = Math.max(maximum, active); calls++;
    await new Promise(resolve => setImmediate(resolve)); active--;
    return new Response(null, { status: calls <= 2 ? 429 : 200 });
  });
  assert.ok(maximum <= 2); assert.equal(calls, 8); assert.ok(report.throttled > 0);
  assert.equal(JSON.stringify(report).includes('secret'), false);
});
test('load runner refuses the known production domains and unbounded settings before fetching', async () => {
  const fixtures = [{ accessToken: 'secret' }];
  const never = async () => { throw Error('Must not fetch'); };
  await assert.rejects(runLoad({ baseUrl: 'https://api.chefu.co.za', fixtures }, never), /staging/);
  await assert.rejects(runLoad({ baseUrl: 'https://staging.test', fixtures, concurrency: 201 }, never), /integer/);
});
