Cloudence storage warning email
==============================

Paste `email-templates/cloudence-storage-warning.html` into a Resend template,
set the alias to `cloudence-storage-warning`, and publish it before deploying.
Subject: `Your Cloudence storage is almost full`.

Define these case-sensitive STRING variables:
CUSTOMER_NAME, USED_PERCENT, USED_STORAGE, TOTAL_STORAGE, YEAR.
Example values: Alex, 82, 1.64 GB, 2 GB, 2026.

The backend uses the existing RESEND_API_KEY and defaults to the sender
`Cloudence <notifications@chefu.co.za>`.
Optional CLOUDENCE_STORAGE_WARNING_TEMPLATE_ID overrides the template alias
with the ID from Resend. CLOUDENCE_STORAGE_EMAIL_FROM overrides the sender;
the sending domain must be verified in Resend.

Eligibility is checked after successful uploads and on storage usage/dashboard
requests. It uses committed/server-calculated quota, not client values.
Accounts already above 80%, including over-quota accounts, qualify on their next
usage request. There is no scheduled scan or immediate backfill of all accounts.
Storage warning emails send regardless of the quotaAlertsEnabled preference.
That preference continues to control storage push notifications.
Disabled accounts and accounts without an email are skipped.

Successful sends have a durable seven-day cooldown per account, including across
plan changes and server restarts. Further uploads cannot send repeated warnings
during that cooldown. Checks are throttled in memory for one minute per instance.
Firestore leases prevent concurrent sends across instances. Failed sends never
fail uploads or dashboard requests and retry on later eligible activity.
Each retry preserves its body and Resend idempotency key, unless the recipient's
saved account email changed. Resend deduplicates keys for 24 hours; an ambiguous
provider success followed by a failure to record it can still duplicate on retries
after that provider window. No live email is sent by the tests.

References:
https://resend.com/docs/dashboard/templates/introduction
https://resend.com/docs/dashboard/emails/idempotency-keys
