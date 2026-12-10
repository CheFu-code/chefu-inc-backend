# Cloudence plan features

| Feature | Free | Pro | Pro Plus |
| --- | --- | --- | --- |
| Total storage | 2 GB | 50 GB | 100 GB |
| Maximum upload (file-type limits apply) | 50 MB | 100 MB | 250 MB |
| Deleted file recovery | None | 7 days | 30 days |
| Previous file versions | — | — | Last 5 |
| Password-protected download links | — | — | Included |
| Background removal | Existing single-image tool | Single-image tool | Single-image and batch |
| Storage analysis | Existing Health Center | Existing Health Center | Health Center and detailed insights |

Storage and upload sizes use binary units, consistent with the existing app.
Feature access comes from the backend's verified Google Play entitlement. No new
subscription products are needed beyond `cloudence_pro_monthly` and
`cloudence_pro_plus_monthly`.

## Recovery and version accounting

Paid deletion immediately hides the file and removes sharing, including protected
links. The recovery deadline is fixed when the owner deletes the file. Restoring
does not restore collaborators or links. Free deletion immediately schedules physical
cleanup. Permanent deletion is available to the owner in Deleted files.
Restored files return to the root of their file section; deleted folder placements
are removed in the same transaction as deletion.

Retained files and previous versions continue to count toward quota. Replacing a
file keeps its ID, name, location and access list while moving its old contents to
history. Replacement requires the same file format. Restoring a version swaps the
current and historical contents, preserving the total stored bytes. Existing
collaborators and active links access the new current contents. History upload,
download and restore require Pro Plus; owners can delete retained versions after
a downgrade. Evicted versions are scheduled for cleanup.

Cleanup uses per-file purge leases. Each enabled instance queries up to 100 due
IDs across all shards every five minutes and processes four jobs concurrently.
Empty main polls write nothing. An hourly 50-row legacy pass handles records
without cleanupAfter, writing its checkpoint only when it changes.
A 20-second scheduling budget
stops starting new jobs; an in-flight provider request can finish after that budget.
Provider deletion has a 15-second timeout. Failures back off exponentially with
jitter, up to 24 hours. Recovery deadlines are separate from retry scheduling.
Expired records cannot be restored even if physical cleanup is delayed. Failed
storage deletion remains counted and is retried. A purge claim prevents concurrent
restore. Final quota updates happen transactionally and repeated purges cannot
decrement twice. Keep at least one enabled instance running for scheduled cleanup.
Set `CLOUDENCE_RETENTION_WORKER_ENABLED=false` on instances that should only serve
requests. Completed tombstones receive a 30-day metadata TTL only after bytes and
quota have been cleaned. Active and recoverable files receive no TTL deadline.
Deleted files uses owner-scoped, projected pages of 50 rows with a timestamp/ID
cursor. The app virtualizes rows and loads subsequent pages on demand.

## Protected links

Owners create and revoke links from the file action menu. A password of 8–128
characters is required. Expiry is 1–30 days and the limit is 1–10,000 download
sessions. Defaults are 7 days and 10 sessions. Each file supports 20 active links;
creation is serialized on the file record to preserve this cap under concurrent
requests, and is limited to 20 links per account per hour. The URL is shown only
upon creation. Passwords use salted scrypt; only hashed random link/session
tokens are stored. Share the password separately from the link.

The Worker serves `/s/:token` as a password form. A successful unlock atomically
consumes one session and sets a Secure, HttpOnly, SameSite=Strict cookie scoped to
that link. Sessions last at most 10 minutes. Range retries and HEAD requests reuse
the session. Every byte request rechecks session expiry, owner subscription,
file availability and link revocation. Previously downloaded bytes and already
authorized streams cannot be recalled.

Unlocks have shared limits of 10 attempts per client IP and 60 per link per minute.
Only the Worker can call anonymous unlock/grant routes, using the existing delivery
secret. The bucket remains private. R2 bytes stream from the Worker; authenticated
legacy Cloudinary files stream via an allowlisted Cloudinary origin at the Worker.
Storage URLs and object keys are never returned to the shared-link visitor.
Download grants use read-only transactions with parallel reads; they do not lock
the link's download counter. Password hashing admits at most two concurrent scrypt
operations per instance and rejects excess work instead of queueing indefinitely.
The Worker bounds metadata to 8 KiB and aborts access checks after 10 seconds or
when the client disconnects. Invalid ranges are rejected before backend access.

## Mobile tools

Deleted files and Storage insights are available beside the Health Center and
inside subscription details. Insights are owner-only, require Pro Plus, and include
file-type counts/bytes, retained storage, recent new-file bytes, largest files and
cleanup guidance. Scans project only report fields, cover at most 5,000 file records,
and disclose partial totals. Reports are shared across instances for five minutes,
with coalesced requests, distributed rebuild leases and at most two scans per
instance. A previous report can be returned with a stale label during a rebuild.
Entitlement is checked before every report request, including cache hits. Library
mutations invalidate metadata rows and listings while preserving downloaded media
and encryption keys. Changed file contents use checksum/version-based cache keys.

The background remover has Single image and Batch tabs. Batch verifies Pro Plus
with the API before selection, processing and saving. It processes at most 20
images sequentially, up to 20 MB per input for device memory limits. Per-image
errors can be retried; completed results are not processed twice. Stop finishes
the current image. Closing stops subsequent work and cleans generated cache files;
an in-flight save finishes before its source is removed. Saving uses the existing
authenticated upload path and its scanning/quota checks. Native processing still
requires a compatible installed background-removal module and supported device.

## Rollout

1. Deploy `firestore.indexes.json` and wait for the new indexes to finish building.
   Its TTL policies expire protected links, sessions, report caches and completed
   file tombstones. Only `metadataExpiresAt` is a file TTL field; never use the
   recovery or cleanup schedule as a TTL field.
2. Deploy the backend with its existing R2, billing, ClamAV and delivery-secret
   configuration. Verify ingress accepts 250 MB plus multipart overhead and that
   temporary disk space and memory are adequate.
3. From the backend repository, deploy the updated Worker:
   `npx wrangler deploy --config cloudflare/cloudence-files/wrangler.jsonc`.
   Keep the existing `DELIVERY_SECRET` equal to backend `CLOUDENCE_DELIVERY_SECRET`.
4. Ship the mobile update to a compatible runtime. No new native dependencies
   were introduced by these features. Verify a physical-device batch and real Play
   purchase on your release/test track before broad rollout.
5. Update Google Play subscription benefit descriptions to match this table.

Verification: `npm run test:cloudence`, `npm run build`, and
`node --test cloudflare/cloudence-files/*.spec.mjs` in the backend; `npx tsc --noEmit`,
`npm run lint`, and `node --test tests/batch-background-removal.test.cjs tests/upload-limits.test.cjs`
in mobile. No live deployment or store changes are performed by these checks.

See [scaling limits, measurements and staging validation](cloudence-scaling.md).
