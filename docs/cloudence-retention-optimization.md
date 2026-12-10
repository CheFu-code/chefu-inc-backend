# Cloudence retention: operation counts and rollout

Implemented locally on 10 December 2026. Nothing in this work deploys code or
indexes, enables billing, sends email, or reads/writes production data. The promo
email worker remains removed. Store and Quantum polling removals are preserved.

## Behavior

The main worker performs one projected query every five minutes:

```text
cloudenceFiles
  isDeleted == true
  cleanupAfter <= now
  orderBy cleanupAfter
  limit 100
  select cleanupAfter
```

The composite index is `(isDeleted ASC, cleanupAfter ASC)`. There is no explicit
document-ID ordering in this query, additional range field, shard filter,
scheduler claim, or maintenance write. An empty result returns immediately.
`cloudence-work.ts` retains shard assignment for compatibility and rollback but
no longer contains a scheduler lease helper.

Every automatic purge transaction rechecks deletion state, completion, recovery
deadline and retry due time. It claims the parent and up to five retained versions
before calling storage. Live per-file leases exclude other purges. Completion
checks the claim token before atomically updating files and quota. A restored
file cannot be purged from a stale discovery snapshot. Explicit owner-requested
permanent deletion can still happen before the recovery deadline, as before.

Free/no-recovery deletions still call purge immediately. Recovery deadlines never
move when a retry is scheduled. Expired files cannot be restored while waiting
for physical cleanup. Failures retain quota and back off from 60 seconds to a
maximum of 24 hours, plus up to 10 seconds of jitter. A crashed claim becomes
available after its two-minute lease. Storage deletes must remain idempotent:
after a crash a completed storage call may be repeated before accounting commits.
Six provider calls of at most 15 seconds fit within the two-minute claim lease.

## Legacy compatibility and cost

Each instance also runs one hourly legacy pass, separate from the main poll:

1. Read `cloudence_maintenance/retention-legacy` (one point read).
2. Query up to 50 expired `purgeAfter` records, ordered by date and document ID.
3. Persist the next cursor only if it changed, using a transactional cursor and
   generation comparison to prevent stale replicas overwriting progress.
4. Attempt only records without `cleanupAfter`, through the same per-file claim.

Modern retry records are paged past without modifying their schedule. The
per-file transaction checks eligibility again if a legacy snapshot has become
stale. The cursor wraps at the end and survives restarts; a crash after advancing
the cursor causes rediscovery on a later wraparound, not permanent loss. A short
page with an already empty cursor writes nothing. An empty page with a nonempty
cursor writes one reset, because that is a real progress change.

An empty legacy day adds **24 checkpoint reads + 24 empty-query minimum reads =
48 read units, zero writes per polling instance**. A nonempty pass reads each
returned document, plus the checkpoint; a changed cursor adds one transaction
read and one write. Actual purges add their normal file/version/quota operations.
All 50 discovered IDs are attempted, rather than advancing a checkpoint and then
abandoning the tail at the main poll's time budget.

The compatibility query has two range fields (`purgeAfter` and explicit
`__name__`) and can incur index-entry read charges. Our mock billing estimate
assumes one examined index entry per returned row and one charged read per
nonempty page of up to 50 rows. Production scanned entries must be verified with
Query Explain; the mock does not measure Firestore's physical index scans.

A tested backlog of 50 modern future retries followed by 51 legacy records takes
three legacy passes: **260 document read units + 3 estimated index read units,
156 writes**. This includes 153 reads and 153 writes for the 51 real purges and
quota updates; discovery/progress accounts for the other 107 reads and 3 writes.
No modern retry is attempted early. These are total costs for those three passes,
separate from the empty-day comparison below. This is a continuing compatibility
pass, not a production backfill; no one-time backfill was run.

Records with neither a cleanup date nor a recovery deadline are not assigned a
guessed deadline. Retained versions of active files intentionally have no due
date. Such records require classification before any migration or deletion.

## Reproducible comparison

Run from the backend:

```powershell
node --import tsx --test src/modules/cloudence/cloudence-retention-cost.spec.ts
node --import tsx --test src/modules/cloudence/cloudence-retention.spec.ts
npm run test:cloudence
npm run build
```

Local validation: all 127 Cloudence tests, the production build and ESLint on the
changed production/helpers/new test files passed. Full-project typecheck reports
the existing `app-registration.spec.ts:57` AssertPredicate error; that unrelated
test was left unchanged.

The cost test uses the actual old implementation frozen in
`testing/legacy-retention.testing.ts` and the new service against the same
instrumented, serialized mock Firestore, fake date and mocked storage. The old
class is never registered as a provider or started as a timer. Each scenario has
**one enabled instance, the same 24-hour window [0h, 24h), valid pre-existing
quota, and the same files/failures**. Seed writes are excluded on both sides.
Old ticks run at 30 seconds; new main ticks at five minutes and legacy checks at
one hour. Starting shard and retry jitter are deterministic.

- Idle: no due or legacy files.
- Normal: ten ten-byte expired files, one owner, no versions, all deletes succeed.
- Retry: one such file; first storage delete fails, next due attempt succeeds.

Document operations are counted by the mock, not production telemetry. The
document-read figures below include the billing minimum of one read per empty
query. Index read units are separate estimates as described above.

| 24-hour scenario | Operation | Old | New | Saved | Saved % |
| --- | --- | ---: | ---: | ---: | ---: |
| Idle, including legacy | Document read units | 30,240 | 336 | 29,904 | 98.89% |
| Idle, including legacy | Writes | 14,400 | 0 | 14,400 | 100% |
| Ten normal deletions | Document read units | 30,279 | 375 | 29,904 | 98.76% |
| Ten normal deletions | Writes | 14,430 | 30 | 14,400 | 99.79% |
| Failure then successful retry | Document read units | 30,245 | 341 | 29,904 | 98.87% |
| Failure then successful retry | Writes | 14,405 | 5 | 14,400 | 99.97% |

| Index-read billing estimate | Old | New | Saved |
| --- | ---: | ---: | ---: |
| Idle | 0 | 0 | 0 |
| Ten normal deletions | 0 | 0 | 0 |
| Failure then successful retry | 4 | 1 | 3 (75%) |

For retry, total read units including estimated index charges are **30,249 ->
342**, saving **29,907 (98.87%)**. The old legacy pass sees the failed modern file
four times before the shard revisit; the new legacy pass sees it once. It is
skipped by both compatibility passes in this particular fixture.

The new **main loop alone** meets **288 empty-query minimum reads and zero writes
per instance per idle day**, a reduction of 99.05% in reads versus the entire old
30,240-read worker baseline. The fair full-worker comparison is 336 reads because
the new hourly compatibility checks add 48 reads.

Detailed mock accounting (query minima are not actual returned documents):

| Scenario/version | Queries | Returned document reads | Point reads | Empty-query minima | Maintenance writes | File writes | Quota writes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Idle old | 12,960 | 0 | 17,280 | 12,960 | 14,400 | 0 | 0 |
| Idle new | 312 | 0 | 24 | 312 | 0 | 0 | 0 |
| Normal old | 12,960 | 10 | 17,310 | 12,959 | 14,400 | 20 | 10 |
| Normal new | 312 | 10 | 54 | 311 | 0 | 20 | 10 |
| Retry old | 12,960 | 6 | 17,285 | 12,954 | 14,400 | 4 | 1 |
| Retry new | 312 | 3 | 29 | 309 | 0 | 4 | 1 |

In normal cleanup, both implementations spend 20 file point reads and 10 quota
point reads; new point reads also include 24 legacy checkpoints. The retry spends
four file reads and one quota read. Each successful single-file purge writes its
claim, completion and quota; a failed attempt adds a claim and backoff write.
Missing quotas can trigger an owner-file scan; versions add their own claim and
completion reads/writes. Those workloads are not represented by the fixtures.
Transaction contention/retries, storage requests, TTL deletes, restarts and
network costs are not simulated. Replica overlap changes successful claims and
legacy cursor costs, so these one-instance totals are not a production forecast.
No portion of the project's previously reported 35K reads/19K writes is attributed
to this worker without production evidence.

Billing reference: [Firestore pricing](https://firebase.google.com/docs/firestore/pricing#reads_writes_and_deletes).
Main queries have one range field, so index-entry reads are exempt; the legacy
query's explicit document-ID ordering adds a second range field.

## Waiting time and backlog

A newly due, healthy file normally waits **up to five minutes** for discovery,
plus processing time. No-recovery files still bypass polling for immediate
deletion. A crash normally adds the remaining two-minute lease plus up to five
minutes until the next poll. Retries wait their backoff, then up to five minutes
plus processing/backlog. None of these delays extends recovery eligibility.

Each main tick fetches at most 100 roots across all shards and starts four jobs
at once, stopping new starts after 20 seconds. In-flight work can finish later.
With fast storage and a stable backlog of N roots, a conservative polling bound
is `ceil(N / B) * 5 minutes + processing`, where B is the number actually started
per tick (at most 100). The test drains 101 fast roots over two polls. Multiple
instances can return the same page; do not assume throughput multiplies with the
replica count. Sustained arrivals, provider outages or retries remove any finite
guarantee. Monitor full pages, failed/skipped counts and oldest due-job lag.

The hourly compatibility pass advances at most 50 rows per instance per hour.
An old record behind K rows normally needs up to `floor(K / 50) + 1` hourly
passes, plus execution time, assuming stable data and successful processing. In
the tested 101-row backlog, the last legacy file is reached on the third pass.
A cursor reset/wrap, process crash or continuous new arrivals may add another
sweep. Once a legacy purge fails it receives cleanupAfter and joins the main
five-minute retry query. Keep legacy checks enabled until older data is reconciled.

## Rollout checklist (not executed)

1. Review the diff and local tests. Keep `CLOUDENCE_RETENTION_WORKER_ENABLED=false`
   on instances that should not poll. Retain at least one cleanup instance.
2. Deploy only the added Firestore composite index through the normal reviewed
   index process and wait for **READY** before releasing the new worker. Keep the
   existing shard and purgeAfter indexes for compatibility and rollback. Do not
   enable billing or run a data migration as part of this patch.
3. In staging, verify the main and legacy query plans with Query Explain, then
   check an expired file, a future retry and cross-instance claims with test storage.
4. Deploy the worker after index readiness. No background backfill or production
   data rewrite is needed. Monitor missing-index errors, full batches, oldest lag,
   failures and actual Firestore usage; absence of batch logs alone does not prove
   polling has stopped. All replicas must run compatible code before evaluating
   the new idle baseline.
5. Rollback: pause polling with the existing worker switch and restart affected
   instances, then restore the prior service **and cloudence-work.ts together**
   from the previous release artifact. Leave the new index in place; it is
   additive and does not change records. Existing cleanupAfter, cleanupShard,
   purgeAfter and cursor fields remain compatible with the old code. Re-enable
   a bounded cleanup pool only after verification; the old release brings back
   its higher idle cost. Never clear quotas, due dates, claims or storage objects
   to perform rollback.
