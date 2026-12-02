import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

function integer(value, fallback, max) {
  const number = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) throw Error(`Expected an integer from 1 to ${max}.`);
  return number;
}
export async function runLoad({ baseUrl, fixtures, mode = 'trash', requests = 1000, concurrency = 20, rps = 20 }, fetchImpl = fetch) {
  const base = new URL(baseUrl);
  if (['api.chefu.co.za', 'files.chefu.co.za'].includes(base.hostname)) throw Error('Use an isolated staging environment for load tests.');
  if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.pathname !== '/' || base.search || base.hash) throw Error('Use a valid staging origin.');
  if (!['trash', 'insights', 'delivery'].includes(mode)) throw Error('Mode must be trash, insights, or delivery.');
  if (!Array.isArray(fixtures) || !fixtures.length || fixtures.some(item => typeof item.accessToken !== 'string' || !item.accessToken ||
    (mode === 'delivery' && (typeof item.fileId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(item.fileId))))) throw Error('Provide test-account fixtures with accessToken and, for delivery, fileId.');
  requests = integer(requests, 1000, 100000); concurrency = integer(concurrency, 20, 200); rps = integer(rps, 20, 10000);
  let next = 0, failures = 0, throttled = 0;
  const latencies = [], statuses = {}, started = performance.now();
  await Promise.all(Array.from({ length: Math.min(concurrency, requests) }, async () => {
    while (next < requests) {
      const index = next++, account = fixtures[index % fixtures.length];
      const wait = started + index * 1000 / rps - performance.now();
      if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
      const path = mode === 'delivery' ? `/cloudence/files/${account.fileId}/content`
        : mode === 'insights' ? '/cloudence/storage-insights' : '/cloudence/library/trash';
      const begin = performance.now();
      try {
        const response = await fetchImpl(new URL(path, base), { method: mode === 'delivery' ? 'HEAD' : 'GET',
          headers: { Authorization: `Bearer ${account.accessToken}`, 'X-Chefu-App': 'cloudence' },
          redirect: 'manual', signal: AbortSignal.timeout(10000) });
        statuses[response.status] = (statuses[response.status] || 0) + 1;
        if (response.status === 429) throttled++;
        if (!response.ok) failures++;
        // Include response transfer time; never print response content or tokens.
        await response.arrayBuffer();
      } catch { failures++; statuses.networkError = (statuses.networkError || 0) + 1; }
      latencies.push(performance.now() - begin);
    }
  }));
  latencies.sort((a, b) => a - b);
  const percentile = p => Math.round(latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)]);
  return { mode, requests, concurrency, configuredRps: rps, fixtureAccounts: fixtures.length,
    durationMs: Math.round(performance.now() - started), p50Ms: percentile(0.5), p95Ms: percentile(0.95), p99Ms: percentile(0.99), failures, throttled, statuses };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!process.env.CLOUDENCE_LOAD_FIXTURES || !process.env.CLOUDENCE_LOAD_ORIGIN) throw Error('Set CLOUDENCE_LOAD_ORIGIN and CLOUDENCE_LOAD_FIXTURES for staging.');
    const fixtures = JSON.parse(await readFile(process.env.CLOUDENCE_LOAD_FIXTURES, 'utf8'));
    const result = await runLoad({ baseUrl: process.env.CLOUDENCE_LOAD_ORIGIN, fixtures, mode: process.env.CLOUDENCE_LOAD_MODE,
      requests: process.env.CLOUDENCE_LOAD_REQUESTS, concurrency: process.env.CLOUDENCE_LOAD_CONCURRENCY, rps: process.env.CLOUDENCE_LOAD_RPS });
    console.log(JSON.stringify(result, null, 2));
    if (result.failures) process.exitCode = 1;
  } catch {
    console.error('Load test failed. Check staging origin, fixture file and numeric settings.'); process.exitCode = 1;
  }
}
