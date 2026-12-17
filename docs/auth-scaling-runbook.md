# Centralized authentication: throughput, cost and rollout

## December 2026 SSO hardening

This is a code and local regression review, not an external penetration test,
production load benchmark, OAuth certification or a guarantee against every attack.
Changes are local until the repositories and indexes are deployed.

### Security and browser behavior

- Refresh reuse now commits family revocations before returning an error. The
  former exception inside the Firestore transaction rolled those writes back.
  Only live refresh leaves are queried/updated. Explicit revocation processes
  at most 200 documents per transaction and leaves other users untouched.
- Logout, credential/role changes and app disconnection invalidate relevant
  OAuth refresh credentials. The existing subject lookup checks revocation
  against the original authentication time, including after rotation/delegation.
  The existing profile read at code exchange rejects suspended apps and codes
  from before revocation. Boundary writes are atomic; audit delivery cannot
  prevent the actual refresh invalidation from running.
- App disconnection also revokes Firebase sessions for that account. Firebase's
  browser cookie is shared across apps: browser users must sign in again even
  when their other apps remain enabled. Other apps' OAuth refresh grants are
  not revoked by an app-specific disconnection. This intentionally avoids
  adding an app-permission lookup to every signed-cookie request.
- Passwords retain their exact characters. Malformed credentials fail locally;
  invalid-password/user-not-found failures share one message. Existing upstream
  auth requests have a 12-second deadline and no automatic retry.
- Recovery codes require a signed, account-bound, five-minute primary MFA
  challenge, replacing a length-only check. No challenge record was added.
  Existing clients can treat `mfaPendingCredential` as opaque and return it to
  the backend. Raw legacy credentials still work for provider-verified TOTP;
  recovery with an old/raw challenge requires starting password sign-in again.
- Adding passkeys and regenerating recovery codes require authentication within
  five minutes, using already verified claims. Refresh never updates this time.
  Legacy OAuth grants without an original authentication time require a fresh
  sign-in for these sensitive changes. The Account UI offers a sign-in action.
- Saved-account cookies and trusted-browser cookies receive CSRF protection even
  without an active cookie. Origins must be canonical, allowlisted origins.
  Removing a saved account changes only this browser's cookies and works after
  active sign-out; it does not revoke the account or require an active session.
- Browser cookie mutations are ordered in the page and, with Web Locks, across
  same-origin tabs. Fetch deadlines release stalled mutations, invalidation
  fences stale reads, duplicate sign-in submissions are locked synchronously,
  and saved-account selection/removal checks the expected email against the
  verified slot before modifying cookies. Nested account pages discard stale
  identity data after another tab changes the account.
- Cloudence's direct upload and duplicate-check requests carry the displayed
  account UID. AuthGuard compares it to the verified identity before the action;
  this header is a consistency check, never an authentication credential.
- OAuth/JWT inputs, JWK sizes, algorithms and timestamps are bounded locally.
  Unsupported critical JWT extensions fail closed. RSA signing keys must be
  2048–8192 bits, key IDs are unique, private-key samples are never logged, and
  `prompt=login`, `select_account` and `none` no longer silently ignore intent.

### Cost and overload limits

| Path | Database change relative to the existing implementation |
| --- | --- |
| Ordinary sign-in, signup, session checks, browsing | No added application reads/writes; existing rate, profile, trust and activity operations remain |
| Successful refresh | Same preflight read + transaction token read, and same two rotation writes, excluding existing registry/rate operations |
| Malformed/oversized/locally throttled auth request | Rejected before parsers, registry queries and distributed counters where applicable |
| Public JWKS/discovery GET/HEAD | Existing public cache headers and local ingress guard; no distributed database rate-counter operation |
| Detected refresh replay | Existing family lookup now targets live leaves; intended revocation writes actually commit, as approved |
| Explicit global/access/role revocation | Approved exception: query reads to locate live grants and updates to invalidate them; global revocation adds a profile boundary write; app revocation adds a subject boundary write |

Empty Firestore queries and transaction retries can still be billable. Revocation
work scales with active grants, not historical rotated ancestors. No new paid
service, polling loop, scheduled worker, Firestore rate counter or settled
authorization cache was introduced.

The first auth middleware has a bounded 10,000-entry process-local LRU, a shared
300/minute IP budget and a 256 in-flight cap. It runs before body parsers and
registry/distributed work. Authentication JSON/forms are capped at 64 KiB;
compressed auth JSON/forms are rejected and multipart photo handling is retained.
Distributed private auth counters also share a route budget instead of creating a counter
for every attacker-supplied path. Existing distributed limits and replay controls
remain enabled; local guards are not a replacement for them.

These controls do **not** make distributed DDoS traffic free. IP rotation, network
saturation and shared carrier NATs require deployment-specific edge defenses,
monitoring and tuning. No real production limits, firewall or TLS settings were
changed or verified in this work. Existing Redis/Firestore counter costs remain.

### Rollout requirements and verification

1. Deploy the three `oauth_refresh_tokens` indexes in `firestore.indexes.json`
   **before** the backend and wait for them to become ready. Normal clients have
   no access to these collections; do not loosen Firestore client rules.
2. All backend instances must share the existing `AUTH_SESSION_SECRET` (or its
   supported `SESSION_COOKIE_SECRET` alias) with at
   least 32 unpredictable characters. This also signs the new MFA envelope.
   Do not rotate it accidentally during rollout; changing it invalidates signed
   metadata/trust/MFA challenges. Retain configured OAuth public keys for active
   token lifetimes during key rotation. Verify signing-key configuration locally.
3. Deploy backend protections before the Account and Cloudence clients. Deploy
   all instances; old instances cannot enforce the new revocation boundaries.
   No existing records need a bulk migration, new TTL worker or client rewrite.
4. Run `npm run test:security`, `npm run test:sso-hardening`, typecheck/build and
   Account `test:sso`. Regression fixtures cover transaction rollback, concurrent
   refresh, 405-device revocation, signed MFA recovery, cookie-only CSRF, old
   authentication, account races and unchanged normal refresh I/O counts.
   Mock transactions establish application behavior; staging must still verify
   real Firestore index availability/transaction contention and real device MFA.
5. Re-run production dependency audits for each release. Next 15.5.31 and a
   compatible patched PostCSS 8 override are pinned for the web apps; compatible
   backend HTTP/proxy/multipart updates are included. Remaining SDK/tooling
   advisories must be assessed separately; do not run `audit fix --force` or
   silently migrate Firebase/billing/storage dependencies across major versions.

### Post-quantum status

The system is **not post-quantum secure**. OAuth/Firebase RSA signatures and
P-256 DPoP/WebAuthn keys remain quantum-vulnerable; provider-managed signing and
browser/CDN/Fly/Google TLS negotiation are outside this code patch. HMAC-SHA256
secrets, random refresh tokens, PKCE and SHA-256 hashes are retained. Configured
key rotation and strict algorithm handling support controlled future migration,
but do not turn RSA/EC into post-quantum cryptography.

Maintain a crypto inventory, verify hybrid post-quantum TLS on every actual hop,
and follow interoperable browser/Firebase/OAuth/WebAuthn provider support before
changing signature algorithms. Do not substitute custom cryptography or claim
Google-scale attack resistance without independent testing and operational proof.
See [OAuth Security BCP](https://www.rfc-editor.org/rfc/rfc9700.html) and
[NIST migration guidance](https://pages.nist.gov/nccoe-migration-post-quantum-cryptography/).

## What changed
- `/auth/me` fetches the account profile and Firebase user concurrently, and
  stops updating the detected-country field for every page view. It updates
  only on country change or after 24 hours, using the existing profile read.
  Missing phone data is still persisted before returning it.
- After required token verification and profile synchronization, session
  creation overlaps the independent trusted-device validation and fresh
  profile read. It never sets cookies until all required checks complete.
- Trusted-device checks always revalidate credential changes, revocation and
  expiry. The informational last-seen timestamp is refreshed at most every
  15 minutes rather than every sign-in.
- `RUNTIME_LIMIT_STORE=redis` enables atomic distributed Redis fixed-window
  rate limits and replay protection (using the existing `ioredis` dependency).
  `RUNTIME_LIMIT_STORE=firestore` remains supported; `memory` is appropriate
  only for single-instance development/testing. Production startup requires a
  distributed store; when the store is unset, an existing
  `RUNTIME_LIMIT_REDIS_URL`, `REDIS_URL`, or `REDIS_HOST` selects Redis.
  Configured distributed stores fail closed by default if unavailable.
- The main CI workflow includes security, LiftWise and Cloudence regression
  suites. No authentication APIs, MFA requirements, OAuth redirects, cookie
  format or response contracts were intentionally changed.

## Production deployment checklist (required before load scaling)
1. **Confirm the runtime store in the real deployed environment.** Set
   `RUNTIME_LIMIT_STORE=redis` with `RUNTIME_LIMIT_REDIS_URL=rediss://...`,
   or `RUNTIME_LIMIT_STORE=firestore` if Redis is not provisioned. Do not assume
   the example environment file configures the deployment.
2. Redis should be private-network-only, authenticated, TLS protected and
   configured with adequate memory and a **noeviction** policy. If replay
   entries are evicted early, DPoP replay protection can weaken. Do not
   share this Redis database with untrusted workloads. Use a managed HA
   deployment, monitor latency, failures, memory and availability. Do not
   put Redis credentials into the repo or logs.
3. Distribute clients across instances and regions appropriately, but keep
   compute close to Firestore/Firebase resources. Review Firestore index
   exemptions, read/write quotas, Firebase Auth quotas, instance limits,
   CPU, memory and connection settings. Scale gradually.
4. Existing login per-IP limits are intentionally strict. Large carrier NAT
   networks and load generators sharing one IP can hit `20 / 15 minutes`
   even for different users. Validate real-world 429 rates before tuning
   thresholds or deploying bot defenses at the edge.
5. Alert on 401/403/429/503 rates, p50/p95/p99 latency, Firebase errors,
   Redis failures, Firestore transaction retries/contention, session
   revocation failures, and costs. Use the request ID to correlate logs
   without logging credentials or raw tokens.
6. Do not cache revocation-checked session decisions, sensitive roles,
   OAuth grant validation or replay results across requests. Security
   correctness remains more important than a faster but stale cache.
7. Review the actual dependency vulnerability report; do not apply breaking
   `npm audit fix --force` updates blindly. Keep dependency alerts enabled.

## How to validate in a safe staging environment
- Run `npm ci && npm run typecheck && npm run build && npm run test:security`.
- Also run `npm run test:liftwise` and `npm run test:cloudence`.
- Test password sign-in, passkeys, registration, MFA, trusted-device challenge,
  revoked sessions, password resets, logout, Admin permissions,
  and cross-app OAuth authorization-code callbacks.
- Check `Server-Timing` on the login and `/auth/me` responses. Compare
  p50/p95/p99 at equal traffic and with warm/cold instances separately.
  Never describe latency improvements as measured until staging and
  production metrics confirm them.
- For **read-only session-status** load: install k6 and run
  `AUTH_LOAD_BASE_URL=https://staging.example.test AUTH_LOAD_MODE=session AUTH_LOAD_VUS=10 k6 run scripts/auth-load-test.js`.
- For **login bursts**, create isolated, unique test accounts and an
  untracked JSON file of objects `[{ "email": "...", "password": "..." }]`.
  Run `AUTH_LOAD_BASE_URL=https://staging.example.test AUTH_LOAD_MODE=login AUTH_LOAD_USERS_FILE=/secure/staging-users.json AUTH_LOAD_VUS=10 k6 run scripts/auth-load-test.js`.
  Login burst mode performs exactly one login per virtual user, never
  repeatedly guesses credentials. Production API/account hosts are blocked.
  Ramp slowly, distribute load-generator IPs, and coordinate quota changes
  with Google before tests above default limits. Do not test against
  personal accounts. A clean test should include genuine session creation
  and MFA/trusted-device edge cases, not only `/auth/session/status`.

## Unit costs and realistic savings (not production measurements)
- Country update: up to **one Firestore document write avoided per
  unchanged-country `/auth/me` request** that previously produced a write.
  This is zero when no country header was provided; country changes and
  daily refreshes continue to write. The profile read itself is retained.
- Trusted-device activity: up to **one write avoided per repeat login**
  within a 15-minute window. Validity checking reads and credential-change
  invalidation remain in place.
- `RUNTIME_LIMIT_STORE=redis`: when replacing the previous **Firestore
  runtime-limit mode**, eliminates corresponding Firestore rate-limit
  transactions. A typical password login has 1 API limiter reservation
  plus 2 email/IP reservations, so in that configuration it could avoid
  roughly **3 document reads and 3 document writes per attempt**, before
  accounting for other checks. Replay keys also move to Redis.
  If the old store was memory, there were no such Firestore charges, and
  Redis adds an infrastructure bill.
- At **one million qualifying operations**, one avoided Standard-edition
  Firestore write is about **USD $0.90** and one avoided read about
  **USD $0.30** at illustrative us-central1 rates, beyond free quota.
  Three of each: about **USD $3.60** per million login attempts.
  Actual costs depend on region, edition, free quota, retries, Redis
  hosting, outbound bandwidth and compute. Redis is chosen primarily
  for distributed correctness and lower hotspot risk, not guaranteed
  overall cost reduction.
- Overlapping independent reads reduces critical-path waiting
  approximately from `A+B` to `max(A,B)` for the overlapped portion,
  not for the entire sign-in. The real latency delta is unknown until
  measured. User-visible payload schemas have not changed, so no
  specific browser bandwidth saving is claimed.

## Are 1,000 simultaneous sign-ins safe?
**Not proven.** An inbound 1,000-client burst can exhaust application
concurrency, Firebase Authentication quota, Firestore write throughput
or shared rate-limit capacity, depending on deployment settings and
source IP distribution. The per-IP login limit may intentionally return
429 for large numbers sharing one IP. Review load-test outcomes and
quotas before promising SLAs. For example, Firebase Authentication
publishes an Identity Toolkit project quota of 180,000 requests/min,
but particular operations have lower individual limits. One thousand
simultaneous requests can also exceed instant autoscaling capacity even
when a per-minute quota appears sufficient.

Primary references:
- https://firebase.google.com/docs/auth/limits
- https://firebase.google.com/docs/firestore/best-practices
- https://firebase.google.com/docs/firestore/quotas
- https://cloud.google.com/firestore/pricing
- https://firebase.google.com/docs/auth/admin/manage-cookies
