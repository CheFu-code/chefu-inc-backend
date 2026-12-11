# Signup verification reminders

Reminders use the existing backend, Firestore and Resend. No Cloud Tasks, Cloud
Scheduler, public callback endpoint, additional signing secret or feature flag is
required. The worker is registered with the email module and runs automatically
once per hour, at minute 7 UTC, using the existing `node-cron` dependency.

The immediate email uses `email-verification-1`. Reminder targets are 1, 24 and
72 hours after the first successful signup verification email. Each reminder
contains a fresh code valid for 10 minutes. Successful verification deletes the
pending sequence and preserves the existing `welcome-email-1` behavior. Account
> Security verification links are unchanged. No Resend HTML changes are needed.

## Timing and bounded usage

- There is no startup scan or 15-second polling loop. The first sweep occurs at
  the next hourly schedule, rather than on application startup.
- Each replica runs one indexed `nextDueAt <= now` query, limited to 10 records.
  Empty results return immediately without any lease reads or writes. There is
  no pagination loop, full collection scan or snapshot listener.
- Only when reminders are due does a shared transaction elect one worker for the
  hour and reserve its daily budget, using a single write. The winning worker
  reuses the queried records; delivery transactions recheck live state before
  sending. An in-memory hour check prevents repeated same-hour database work.
  Failed sweeps wait for the next hour rather than retrying in a loop.
- A shared UTC daily budget caps processing at 20 records per day across all
  replicas. Cleanup and skipped records also consume this conservative budget;
  each selected record can produce at most one actual reminder email. This
  budget is reserved before any email is sent.
- Each email request permits one immediate retry with the identical code and
  idempotency key. No new Firestore work is needed for that retry. An uncertain
  delivery after a process crash is skipped on the next sweep once its code has
  expired, rather than risk sending a duplicate or retry forever.

With two backend replicas and no due reminders, idle overhead is **48 document
reads and zero writes per day**: one empty query per replica per hour. There are
no lock operations or contention retries on an empty sweep. More replicas add
24 empty-query reads per day each. If the existing Resend API key is missing,
the worker does no database work. After a replica observes an exhausted daily
budget, it skips further queries until the next UTC day.

Actual signup activity adds reads/writes. A normal reminder delivery reuses its
query result and uses three point reads and three writes, plus its query document
read. The shared lease/budget reservation adds one read and one write per winning
nonempty batch, with possible additional lock reads from other replicas and
transaction contention retries. Replicas can read the same due query results;
only the elected worker sends emails. Registering a sequence uses two point
reads and one write; manual resends do not rewrite or restart an existing valid
sequence. Verification cleanup is one deletion. Seven-day cleanup rechecks the
live record before deleting it, so an old query cannot remove a newer signup.
These estimates exclude existing authentication/rate-limit operations and
transaction retries.

The hourly cadence can delay a reminder by up to one hour. Batch caps, the daily
budget, provider failures or downtime may delay it further. If multiple stages
became overdue during downtime, only the latest due stage is sent; earlier
stages are skipped to avoid a burst of emails. The code's 10-minute lifetime
starts when the worker claims the delivery, not at the original scheduled hour.

The constants `REMINDER_BATCH_LIMIT` and `REMINDER_DAILY_BUDGET` are defined in
`src/modules/email/signup-reminder-policy.ts`. They deliberately prioritize a
small fixed workload over sending an unbounded backlog. The 20-record daily cap
limits this feature; signup, welcome and other emails still share the existing
Resend account quota. This is not a promise of unlimited free email or storage.

## Verification and cleanup

Every delivery checks current Firebase Authentication status. Verified or
disabled accounts are skipped even if a previous reminder cleanup failed.
The worker never overwrites an active account-creation claim or a manually
requested code that is still valid. Reminder state stores no plaintext passwords
or verification codes.

After the final stage, `nextDueAt` moves to seven days after the initial email.
The same bounded hourly worker then deletes the abandoned reminder record. No
billed Firestore TTL policy is used for this collection, and no separate cleanup
scanner runs. The daily budget can delay cleanup, so seven days is a target,
not a strict retention deadline. Verified sequences are deleted immediately.

## Deployment

Deploy the updated backend using its existing Firebase and Resend credentials.
The backend must remain running for its hourly schedule; the current Fly config
keeps machines running. No Google API enablement or billing-account change is
needed for this implementation. Existing reminder records from the earlier
queue implementation are upgraded when the user manually requests a new code;
there is deliberately no migration scan on startup.

The removed queue/callback environment variables are unused and can be removed
from deployment secrets. There is no feature flag. To stop reminders temporarily,
remove the worker provider from the email module and redeploy.

Sources: https://nodecron.com/api-reference.html and
https://firebase.google.com/docs/firestore/quotas (free quotas and billed TTL).
