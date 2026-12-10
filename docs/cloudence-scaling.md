# Cloudence scaling and performance

The feature paths are bounded per request and can run on multiple backend instances.
One million registered accounts is not one million simultaneous requests. No
million-user production load test has been run, and this implementation does not
establish a traffic capacity or latency guarantee for the deployed infrastructure.

## Work budgets

| Operation | Work bound |
| --- | --- |
| Deleted files | 50 returned rows, 51 projected document reads; cursor pagination, no offsets |
| Version history | One batch read of at most 5 versions, plus parent and entitlement reads |
| Insights, cache hit | Fresh entitlement check; local 30-second report cache or one shared report-document read |
| Insights, rebuild | One projected scan of at most 5,001 records per account per 5 minutes; 2 concurrent scans and 64 pending account requests per instance |
| Shared file download | Four fresh authorization document reads in a read-only transaction, with parallel reads; bytes stream through Cloudflare |
| Password checks | Two simultaneous scrypt operations per instance; excess requests receive 429 |
| Cleanup | One indexed page of 100 due jobs across all shards every 5 minutes per instance; 4 purges at once; hourly 50-row legacy pass |
| Uploads | Existing 512 MiB reservation budget, at most 6 local uploads and 3 per account, plus shared rate limits |

These are operation budgets, not throughput measurements. Firestore still bills
individual reads in batch requests. Report caches contain statistics, never
authorization grants. A failed or revoked permission check cannot fall back to
cached access. The Worker has no cache of permission decisions or shared sessions.

## Replica coordination and failures

The main poll queries due cleanup dates across all shards without scheduler lease
writes. Empty queries write nothing. Per-file leases fence storage cleanup, including
parent/version overlaps. A crashed instance's lease expires after two minutes;
another instance can retry. Storage deletion is idempotent and final accounting is
transactional. Failed cleanup is rescheduled, with exponential backoff and jitter,
so one unavailable object does not block later jobs. Retry scheduling never extends
the file's recovery deadline.
The hourly legacy pass persists a timestamp/ID checkpoint only when it changes,
so modern retry records cannot permanently block older jobs without cleanupAfter.
It never advances a modern retry. See the [retention cost report and rollout](cloudence-retention-optimization.md).

Keep cleanup enabled on a bounded pool of continuously running instances. Set
`CLOUDENCE_RETENTION_WORKER_ENABLED=false` elsewhere when scaling the API pool.
Leave it enabled on at least one instance. This flag does not create or deploy
a separate worker process. The default remains enabled for existing installations.

Completed file tombstones expire after 30 days. TTL is assigned only after the
physical delete and quota update commit. Report documents expire after seven days.
Firestore-backed API, upload and protected-link rate counters also have TTL policies
so expired counters do not accumulate across accounts and source addresses.
Single-field indexing is disabled for report payloads and cleanup/recovery dates;
the required owner, due-date and compatibility shard composite indexes remain enabled.

The log event `cloudence_retention_batch` includes processed/failed/skipped jobs,
full pages, oldest due-job lag and batch duration. Monitor sustained full pages,
increasing lag and failed jobs when sizing the cleanup pool. File and version
deletes use 15-second provider deadlines. Client disconnects keep upload reservations
until the processing interceptor finishes, preventing abandoned scans from opening
new upload slots while the old buffers are still in use.

## Validation performed locally

`src/modules/cloudence/cloudence-scale.spec.ts` checks a burst of 1,000 report
requests producing one build, shared-cache reuse across service instances,
distributed rebuild leases, bounded overload, tied cursor dates, deletion of a
page boundary, purge exclusion across instances, retry backoff, legacy quota
accounting and tombstone TTL. These use an instrumented Firestore adapter; they
do not model network latency, real Firestore contention or infrastructure limits.
Other tests cover upload disconnect reservations, Worker request deadlines and
metadata limits, and preservation of downloaded files and native cache keys.

Run the real Firestore staging integration and traffic profile before a large
rollout. Production needs shared rate limits; use the existing Redis configuration
for request counters under sustained traffic rather than putting every rate-limit
increment through Firestore. Preserve all security limits when testing production.

## Staging traffic runner

`scripts/cloudence-load.mjs` needs no added dependencies. It supports `trash`,
`insights` and `delivery` (HEAD only) workloads, bounded concurrency and request
pacing. It refuses the known production origins. It never logs credentials or
response bodies. Use isolated staging accounts with the appropriate real test
entitlements; do not add an entitlement bypass to production code.

Prepare a local JSON fixture outside the repository:

```json
[{ "accessToken": "STAGING_TOKEN", "fileId": "cloudence_STAGING_FILE_ID" }]
```

Example PowerShell invocation:

```powershell
$env:CLOUDENCE_LOAD_ORIGIN = 'https://your-staging-api.example'
$env:CLOUDENCE_LOAD_FIXTURES = 'C:\private\cloudence-staging-accounts.json'
$env:CLOUDENCE_LOAD_MODE = 'trash'
$env:CLOUDENCE_LOAD_REQUESTS = '1000'
$env:CLOUDENCE_LOAD_CONCURRENCY = '20'
$env:CLOUDENCE_LOAD_RPS = '4'
node scripts/cloudence-load.mjs
```

For `delivery`, use the staging Worker origin. The runner does not upload, delete
files, or modify subscriptions. HTTP errors, including 429, are counted as failures
and result in a nonzero exit code. A single source IP can hit the existing API
rate limit before the system's capacity is reached; exercise realistic distributed
clients in the staging environment for higher-rate tests. Use many separate test
accounts to measure account distribution, and a separate hot-account profile.

Measure warm and cold p50/p95/p99 separately, 429/5xx counts, achieved requests per
second, API RSS, event-loop delay, ClamAV memory, temporary disk, Firestore read/write
cost and cleanup lag. Large uploads still pass through the API for scanning; they
need memory and scanner capacity per instance. The next infrastructure step for
very high upload concurrency is an asynchronous quarantine/scan workflow, with
authenticated publication only after scanning succeeds. That architecture is not
introduced by this feature optimization.

Deploy the updated Firestore indexes and TTL policies, then the backend, Worker
and mobile update. Cache statistics can be up to five minutes old; billing and
permission checks remain authoritative on every request.

References: [Firestore cursors](https://firebase.google.com/docs/firestore/query-data/query-cursors),
[Firestore best practices](https://firebase.google.com/docs/firestore/best-practices),
[Cloudflare request cancellation](https://developers.cloudflare.com/workers/runtime-apis/request/).
