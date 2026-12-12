# CheFu User Management

The `UserManagement` Next.js app uses the existing CheFu Account sign-in and
shared `__session` cookie. It sends `x-chefu-app: admin` and credentialed requests.
No Firebase service credentials or tokens are exposed to the browser.

Deploy the backend module before deploying the console. All routes are under
`/admin/user-management` and require `AuthGuard` plus `UserManagementGuard`.
The latter rechecks central profile roles and Firebase disabled status on every
request, regardless of signed session metadata.

- `GET /session`: signed-in administrator identity.
- `GET /users?limit=25&cursor=<email>&search=<email-prefix>`: central profile
  pagination in email order, joined to Firebase Auth for verification/status.
  Maximum page size is 100; missing Firebase accounts show `Unavailable`.
  Each user includes an `apps` array derived from the existing central profile's
  `apps` map: app ID, registered display name, enabled status, and first/last activity
  dates. Revoked apps remain visible as sign-in history. No extra reads are needed.
  Gender uses the saved central profile value and the shared account normalizer;
  missing values are returned as `null` and never inferred.
  `country` contains the saved country name/code, or a detected-country fallback
  explicitly marked with `source: detected`. Missing country data returns null.
  The optional `view=directory` response omits gender, last login and nested app
  activity timestamps. The default response above remains backward compatible.
  Both views project only required profile fields and batch Auth lookups for the
  returned page. The extra lookahead document is never joined to Auth.
- `GET /summary?days=7|30|90`: Firestore aggregate counts and UTC registration
  intervals. Active means `lastLoginAt` within 30 days. New means `createdAt`
  within 30 days. Accounts with no historical timestamp are included in total,
  but cannot contribute to date-based statistics. Roles show canonical `admin`
  versus other accounts; profiles can hold other product roles.
- `PATCH /users/:uid`: `{ disabled?: boolean, role?: user|admin|moderator|support }`.
  Changes to your own account are prohibited. Unrelated product roles remain.
  Suspension and role edits revoke Firebase sessions and publish the existing
  subject-revocation event for OAuth access tokens. Enabling does not verify email.
- `GET /audit?cursor=<event-id>`: cursor-paged management audit history, newest first.
  Attempts are persisted before mutation and marked completed or failed afterward.
  A failed operation may have applied part of its change; refresh before retrying.

The console's status/role filters and name sort apply to the current page;
email-prefix search and pagination run on the server. CSV exports the visible
page, with quoting and spreadsheet formula protection. No full user collection
scan or settled permission cache is introduced.

Production account return URLs for `app=admin` allow `https://admin.chefu.co.za`
and the existing `https://internal.chefu.co.za`. Both origins are registered in
the backend CORS/CSRF allowlist. Deploy both the API and CheFu Account changes
to enable the admin host; changing only this console does not update either
service's production allowlist.

The current console uses the production API and Account URLs in `lib/admin-api.ts`.
Local browser performance tests intercept those requests with fixtures and do not
use production credentials. For an actual local API/Account stack, configure the
console URLs as well as backend `FRONTEND_ORIGINS` and local cookie settings;
production-domain cookies are not sent to localhost.

Validate with `npm run typecheck`, `npm run build`, and
`npm run test:user-management`.
Tests use isolated adapters and never connect to production Firebase.


## User account workspace

The console links each row to `/users/<encoded-email>`, including profiles with
missing authentication accounts. The detail page skips analytics queries and
loads history only when its tab is opened. Existing account-scoped caching is
used; there is no polling or full collection scan.

- `GET /users/detail?email=<exact-email>`: one central profile document plus an
  exact Firebase Auth email lookup. Returns allowlisted identity, timestamps,
  provider IDs, Firebase MFA enrollment, app connections and status. Missing Auth
  records remain inspectable; provider failures are surfaced rather than treated
  as missing users. Gender, credentials, tokens and raw claims are not returned.
- `GET /audit?target=<exact-email>&cursor=<event-id>`: the same audit pagination
  filtered by target, limited to 25 events (+1 lookahead). A cursor from another
  target is rejected. Deploy the `user_management_audit` composite index in
  `firestore.indexes.json` before using targeted history.
- `PATCH /users/:uid` also accepts `{ revokeSessions: true }` to revoke Firebase
  sessions and publish subject revocation without changing role or status. The
  attempt and outcome are audited, and own-account changes remain forbidden.

Deploy the API changes and Firestore index together with the console. Profile
refresh invalidates only that profile and its first history page. Mutations use
existing cache invalidation and reread the profile; analytics are not fetched.
No outbound emails are sent by the new controls.

## Bounded performance caches

The API coalesces totals and summaries in a 64-entry, per-process cache for
30 seconds, keyed by administrator identity and range. Fresh authorization guards
run before using it. Successful and partially failed user mutations clear this
instance's aggregate cache. Other instances and changes from other products can
remain stale until the TTL expires; there is no shared Redis or cache-maintenance
Firestore write. Profile/detail responses and permissions are not cached here.

`GET /session` reuses the allowlisted profile already freshly verified by its
guard in this request, provided the UID matches. No settled permission cache or
authorization bypass is introduced. Private HTTP responses remain `no-store`;
existing compression remains enabled.

The console uses timestamped, account-scoped memory/IndexedDB query snapshots.
Usable cached data stays visible during read-triggered background refresh, with
no polling. Mutations invalidate user lists, the affected detail, summaries and
global/target history while retaining unrelated app/detail entries. A mutation
keeps its initiating identity across account switching. Security controls show
immediate pending feedback and reconcile confirmed values from the server.

`Server-Timing` reports handler duration, excluding guards. Process-local
`managementDiagnostics()` exposes numeric stage/cache counters and reported
response sizes without identifiers; these are not Firebase billing measurements.
Run `node --import tsx scripts/user-management-benchmark.ts` for the bounded,
synthetic database adapter benchmark. See the console's
`docs/performance-report.md` for measured results, caveats and browser checks.
