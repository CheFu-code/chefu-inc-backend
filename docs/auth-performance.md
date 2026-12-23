# Shared sign-in and signup performance

These changes apply to the shared auth backend, including CheFu Account and SSO clients.

| Operation | Before | After |
| --- | --- | --- |
| Password browser session | Minted an unused custom token | Uses the verified ID token directly |
| Session profile lookups | Access check and final metadata | Retains both checks; the first enforces app suspension before writes |
| Profile persistence | Two sequential commits | One atomic batch containing the same two merge writes |
| Signup welcome email | Response waited for delivery request | Runs after successful response, with a 10-second timeout |

Legacy `/auth/login` still returns its custom token. Signup still needs its custom token to establish a verified session. Admin access still checks current roles before session creation. Final role/profile metadata is read fresh; no authorization cache was added.

Revocation checks, recent-sign-in enforcement, verified-email checks, MFA, trusted-device validation, rate limits, registration challenge claims and security activity remain on their existing awaited paths. Only the informational welcome email moved after the response. Verification emails and device-trust challenges remain awaited.

## Cost and delivery

The earlier one-profile-read optimization was superseded by app suspension enforcement. Session creation currently reads the profile for app access before persistence and again for fresh metadata after synchronization. Batching retains the same two billable profile writes; it reduces sequential network round trips, not write billing. The December 2026 hardening does not add normal sign-in/refresh database operations. Its approved revocation-event exceptions are documented in [the scaling runbook](auth-scaling-runbook.md#december-2026-sso-hardening).

Welcome requests use a hashed account UID as the Resend idempotency key. Resend deduplicates matching keys for 24 hours ([provider documentation](https://resend.com/docs/dashboard/emails/idempotency-keys)). Welcome delivery remains best effort: process shutdown after response can lose this informational email. Failures are logged and do not invalidate a completed signup. Guaranteed delivery would require a durable queue/outbox, deliberately omitted here to avoid extra infrastructure and writes.

## Existing SSO sessions

CheFu Account's login and registration pages check `/auth/session/status` before mounting their forms. A verified session continues to the already allowlisted destination, including an unchanged OAuth authorization URL (state, nonce, PKCE and callback remain intact). Explicit `prompt` requests and auth-page destinations do not auto-continue. A missing, expired, revoked or unverified session shows the normal form; network failures and the 3-second client timeout also fall back to the form.

The status endpoint verifies the HttpOnly session cookie with revocation checking and returns an authentication boolean and contact summary, with `private, no-store`. It performs no profile synchronization, session renewal, email sending or application database writes. Its existing profile read enforces app suspension; Admin also requires current roles. Existing API rate limits still apply, including their configured storage costs. Only concurrent browser checks are coalesced; decisions are never persisted or cached across navigation/logout. The check runs in the browser to support API-host-only cookies, not just cookies shared with the Account domain.

The existing `/oauth/authorize` endpoint still independently validates the session and registered client/redirect/PKCE before issuing a code. Target resources continue to enforce their own authorization. This is session reuse, not an extension of session expiry. Both the backend and Account app must be deployed. Browsers/private sessions without the existing cookie must sign in normally.

## Timing inspection

### Concurrent client reads

Account shares concurrent `/auth/me` and session-status requests per app, including React development remounts. Consumers share parsed data, not a consumed `Response` body. Results are discarded when requests settle; errors can be retried normally. Sign-in, MFA, registration verification, passkey completion, sign-out, profile/photo updates and account deletion invalidate pending reads before and after their mutation, preventing an older response from overwriting the new account state. Full-profile reads stay separate from the lightweight session-status probe.

LiftWise shares concurrent userinfo requests for the exact access token. Onboarding refresh sharing also requires the same token and preference revision, so a newly updated profile/token does not join an older request. After code exchange, independent userinfo and onboarding requests run together and both must complete before publishing the session. Existing refresh-token rotation sharing and server-side authorization/revocation checks remain unchanged. No additional requests, packages, database writes, or persistent authorization caches were added by these client changes.

### Timing headers

Inspect the auth request's `Server-Timing` response header in browser developer tools: `password`, `verify_token`, `session_cookie`, `profile_sync`, `trusted_device`, and `profile_read` report milliseconds. They contain no credentials or account identifiers and create no persistent logs/database operations. The stages do not cover all work, so also compare total request time. Admin prechecks and additional trust challenges are not separately timed.

Compare repeated warm requests separately from the first request after idle. Hosting cold starts, region distance, Firebase and email-provider latency still affect end-to-end speed. No production latency reduction is claimed until measured after deployment.

Current follow-up measurements and verification are recorded below.

## 2026-12-22 approved SSO follow-up

These changes are local until deployed. They add no service, dependency, polling,
scheduled work, database migration, index or paid telemetry signal.

- Sentry explicitly excludes HTTP bodies, cookies, headers, URL parameters,
  database values and local variables from collection. HTTP error/breadcrumb
  URLs also lose query strings, fragments and embedded credentials. Error and
  stack metadata, tags and non-HTTP security/audit breadcrumbs remain available.
  An in-memory SDK transport verifies that sanitized error delivery still works.
  See the [Sentry collection options](https://docs.sentry.io/platforms/javascript/guides/node/configuration/options/#dataCollection).
- Entry navigation was simplified further on 2026-12-23: Account no longer
  requires or generates the unused `flow_id`. Cloudence web/mobile entry URLs
  and backend-generated Account login redirects omit it, and Account's auth
  page links stop propagating it. Incoming legacy markers are ignored without
  another redirect. OAuth state, nonce, PKCE, prompts and return targets remain
  intact.
- Dynamic client resolution and classification share their registry read only
  within the same HTTP request and client ID. The next request reads fresh.
  Failed reads also fail closed for that request. Client-secret verification
  deliberately retains a fresh active-version read, including during rotation.
- Query authorization success/error callbacks include the issuer already
  advertised in discovery. JARM retains its signed issuer and response shape.
  Mobile checks a present issuer before exchanging a code, rejects duplicate
  issuers and accepts legacy issuer-less callbacks during rolling deployment.
  See [RFC 9207](https://www.rfc-editor.org/rfc/rfc9207.html).
- The former 1,946-line OAuth service is split into configuration, JWT, proof,
  grant and authorization layers plus the public service and shared types.
  Before behavior changes, all 64 method bodies were preserved. After changes,
  only code/refresh registry calls and authorization redirect builders differ.
  Every added or edited source file stays below 500 lines.

Token signatures, signing keys, session cookies/formats, expiry, revocation,
recent authentication, MFA, CSRF, rate limits, security activity and client
secrets retain their existing controls. Existing sessions need no renewal.

### Database operation measurements

The same real grant/AppsService methods were exercised before and after using
synthetic in-memory Firestore. Both grant types below issue a refresh token in
the fixture. Counts include client registration and active-secret lookups;
they exclude HTTP middleware, optional DPoP and transaction retries.

| Client, for either code exchange or refresh | Before reads/writes | After reads/writes |
| --- | --- | --- |
| Built-in public client, including Cloudence mobile | 3 / 2 | 3 / 2 |
| Dynamic public client | 4 / 2 | 3 / 2 |
| Dynamic confidential client | 6 / 2 | 5 / 2 |

Malformed inputs and revoked clients are still rejected before token writes.
Tests cover a client revoked between requests, separate identities, database
failures and a secret rotated during the same code/refresh request.

Existing application counts remain unchanged: ordinary existing-user browser
session creation without trust/saved cookies uses 6 reads/3 writes; signed-in
authorization uses 1/1; profile-scoped userinfo uses 2/0; cookie `/auth/me` uses
1/0. Those are application counts, not production billing measurements.

Existing rate limits remain additional work. In Firestore mode, a reservation
normally costs 1 read/1 write before retries. Password sign-in has four such
reservations: API, reCAPTCHA, email and IP. Redis mode retains Redis operations.
Firebase Auth RPCs are separate from application Firestore document reads.
The deployed limiter store and infrastructure bill have not been verified.

### Latency measurements and limits

Before implementation, public HTTP checks observed an Account entry without
`flow_id` returning 307 after 2,315 ms to headers, then its page after 2,050 ms.
A prefilled-ID entry reached the page directly in 894 ms. These were single,
ordered samples affected by connection warm-up and network variation; they do
not establish an end-to-end speedup. Following the 2026-12-23 removal, all entry
paths without the marker avoid that extra HTTP request, including old clients
and bookmarks. No production login/load test was run.

Local HTTP checks on 2026-12-23 confirmed the routing change against the running
Account development server, without submitting credentials:

| Entry path | Before, no marker | After, no marker | After, legacy marker |
| --- | --- | --- | --- |
| `/login` | 307, then page request | 200, no redirect | 200, no redirect |
| `/register` | 307, then page request | 200, no redirect | 200, no redirect |
| `/forgot-password` | 307, then page request | 200, no redirect | 200, no redirect |

CSP and request-ID headers remain present. An external unregistered return
target still returns 400 without redirecting. Tests also cover malformed and
duplicate legacy markers, fresh CSP nonces and preserved OAuth return targets.
Development compilation and concurrent checks make the individual timings
unsuitable for latency comparisons. This removes one request for marker-less
entries; existing marked entries already needed just one. Application database
reads/writes are unchanged, with no new dependency or infrastructure.

The removal regressions passed with 58 Account SSO tests, 64 backend hardening
tests (including operation counts), 10 Cloudence web tests and 9 mobile tests.
All four applications passed typechecking. These checks do not constitute a
production sign-in latency measurement.

Reproduce the controlled local comparison with:

```sh
node --import tsx scripts/auth-sso-benchmark.cjs 37498517e889ab3f24ef617e804b36a382795181
```

The baseline is loaded from that local Git commit. The fixture injects 10 ms
per registry read, uses actual secret comparison and samples each case 12 times
after a warm-up. Signing, HTTP middleware, Firebase RPCs and real contention
are excluded. Windows timer scheduling can exceed the injected delay.

| Client / grant | Before p50 / p95 ms | After p50 / p95 ms |
| --- | --- | --- |
| Built-in / code | 16.92 / 23.93 | 16.74 / 24.72 |
| Built-in / refresh | 16.83 / 25.32 | 16.57 / 17.96 |
| Dynamic public / code | 34.67 / 50.60 | 15.98 / 24.96 |
| Dynamic public / refresh | 33.65 / 43.17 | 16.67 / 25.44 |
| Dynamic confidential / code | 50.30 / 59.84 | 33.56 / 50.29 |
| Dynamic confidential / refresh | 50.73 / 75.63 | 33.56 / 42.13 |

These are synthetic dependency measurements, not production percentiles or an
SLA. The built-in p95 variation shows measurement noise. Authenticated browser
latency remains unmeasured: browser access was unavailable and the connected
backend Sentry project reported no trace spans. Paid tracing was not enabled.
Actual infrastructure/billing changes need deployment measurements; no extra
service or billable database operation was introduced by these changes.

### Verification and rollout

Backend commands: `npm run test:security`, `npm run test:sso-hardening`,
`npm run test:apps`, `npm run test:liftwise`, `npm run test:cloudence`,
`npm run typecheck` and `npm run build`. The new backend regressions are included
in the existing CI security/hardening commands. The compiled service was also
resolved through a real Nest application context with fake dependencies and
zero database calls, verifying inherited constructor metadata and methods.

Account: `npm run test:sso`, `npm run test:trusted-browser`, `npm run check`.
Cloudence web: typecheck, lint and
`node --test tests/account-entry.test.cjs tests/architecture.test.cjs`.
Cloudence mobile: typecheck, lint and
`node --test tests/authorization.test.cjs tests/session-sign-in.test.cjs tests/app-lock-context.test.cjs tests/app-lock-policy.test.cjs`.
Existing unrelated web/mobile lint warnings remain outside this change.

Verification outcome: backend security/hardening/application-registry suites
and the LiftWise suite passed, as did Account and the focused web/mobile suites,
all four typechecks, backend build, and lint on changed backend files. The full
Cloudence suite has **148 passing and 7 failing tests**. The same seven failures
were reproduced in an isolated checkout of the unchanged baseline commit:
missing delivery/folder and AppMilestones test dependencies, deletion/quota
transaction fixtures, and two expired-share error-message expectations. These
unrelated failures were not modified as part of SSO work.

Deploy the backend artifact, including the new OAuth modules, before the web
and mobile updates. Keep existing signing secrets/keys and cookie configuration.
No global sign-out, key rotation or data migration is needed. Older clients
continue to work, and mobile's legacy callback handling permits rolling back
backend instances without invalidating already stored tokens.

For the 2026-12-23 navigation cleanup, deploy Account's middleware change first,
then remove generation in the backend, web and mobile releases independently.
Account accepts both old marked links and new unmarked links. If clients deploy
first, the old Account middleware still works but adds its previous 307 until
Account is updated. Existing sessions, cookies and tokens need no migration.

After rollout, compare existing request timings, error/429 rates and database
usage under equivalent traffic, separating warm and cold requests. Keep the
existing rate/replay checks enabled; do not introduce a cache across requests.

### Rollback

Keep backend and client release artifacts independently versioned. Roll back
only the affected optimization; retain Sentry privacy and issuer validation.

1. Entry navigation: revert only the navigation cleanup in the affected artifact
   if necessary. Restoring old Account middleware reintroduces its 307 for
   unmarked links; authentication remains compatible. Restore client/backend
   marker generation first if that extra request must be avoided during rollback.
   Keeping Account's direct-entry middleware while rolling back a client is safe,
   because legacy markers are accepted and ignored.
2. Registry optimization: remove the optional `request` argument from the four
   AppsService calls in `OAuthGrantsBase.exchangeCode` and
   `OAuthGrantsBase.exchangeRefreshToken`. Calls then read fresh as before,
   restoring baseline I/O while retaining revocation and secret verification.
   The internal class split and issuer/privacy fixes can remain in place.
3. Rebuild and redeploy the affected artifact, rerun the auth suites with the
   corresponding baseline operation expectations, and check error/429 rates.
   No database restoration, cookie deletion or user sign-out is necessary.

The user's pre-existing staged mobile changes were not modified. Avoid broad
working-tree resets or cleaning untracked files when reversing this work.
