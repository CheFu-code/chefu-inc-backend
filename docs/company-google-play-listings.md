# Company website Google Play listings

`GET /company-products/google-play` is a public, rate-limited metadata endpoint for
the company website. It returns `{ listings: [...] }` containing only package name,
title, short description, language and refresh timestamp. Its fixed allowlist is
Infinity, LiftWise, Muzalo and Sudoku, matching the website's existing Play URLs.
Visitors cannot choose a package, change a listing or access credentials.

## Authentication

Listing retrieval is always enabled and prefers en-ZA. The existing Google auth
library and Fly Workload Identity Federation factory are reused. Billing does not
need to be enabled. Configure authentication on the backend only:

```text
GOOGLE_PLAY_WIF_AUDIENCE=<existing provider audience>
GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL=<existing service account>
# Recommended when another identity is used for publishing:
GOOGLE_PLAY_LISTINGS_SERVICE_ACCOUNT_EMAIL=<dedicated listing service account>
```

The optional listing account overrides the shared account for this integration
only. Give it the appropriate Google Play Console access for all four packages
and the permissions required for edits and store listings. A billing-only grant
may not cover listing access. Enable the Google Play Developer API and configure
WIF impersonation for the selected account. Reuse the keyless setup described in
[the existing WIF guide](cloudence-google-play-workload-identity.md). Do not add
private keys or public website environment variables.

Use a dedicated service account if the existing one also publishes releases:
Google permits a single open edit per user/app; creating a new edit invalidates
an existing edit for that identity. The reader creates an isolated snapshot of
current deployed data, reads its listings, then deletes that snapshot in a
`finally` block. It never updates or commits an edit. Snapshots are sequential
within one process. With multiple backend instances, competing snapshots can
invalidate one another; failed refreshes use cached/local data and retry later.
If someone updates Play Console during a read, that snapshot can also become
invalid and the same fallback applies. Failed cleanup leaves an uncommitted edit
that expires. Do not use the listing identity for publishing.

References: [Google API setup](https://developers.google.com/android-publisher/getting_started),
[edit snapshots and concurrency](https://developers.google.com/android-publisher/edits),
[listing fields](https://developers.google.com/android-publisher/api-ref/rest/v3/edits.listings).

## Caching and failures

Successful metadata is stored in the server-only Firestore collection
`companyPlayListings`, keyed by package name, and cached in memory. A fresh record
is reused for 24 hours across restarts. Refreshes are demand-driven on the first
request after expiry, with in-process deduplication. Failures retain the previous
successful listing and retry after five minutes; without a previous listing that
app is omitted. No Google error response or credential is logged or returned.
The collection contains only public metadata; no browser write access is needed.

English South African listings are preferred, then British/US/other English.
Unsupported/malformed listings are omitted rather than invented. With missing or invalid WIF settings, the endpoint returns an empty list and
logs a sanitized configuration warning.

The website reads this endpoint server-side using its existing API base URL,
revalidates every 15 minutes, and retains local copy on errors, timeouts or missing
entries. Store-title changes do not change links, React keys or fallback lookup.
Web products remain curated. Deploy this backend before the website update;
an older backend returning 404 safely leaves the website unchanged.

## Checks

Run `npm run test:play-listings`, `npm run lint` and `npm run build`.
Tests mock Google and Firestore; they never contact a real Play account or commit
store changes. Live authentication/permissions must be verified in the configured
Fly environment after deployment; a local Windows process has no Fly OIDC socket.
