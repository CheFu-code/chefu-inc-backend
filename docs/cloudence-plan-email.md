Cloudence paid-plan activation email
=================================

Import `email-templates/cloudence-plan-activated.html` into Resend and publish it.
Suggested subject: `Your Cloudence {{{PLAN_NAME}}} plan is active`.
Define these case-sensitive string variables: `CUSTOMER_NAME`, `PLAN_NAME`,
`STORAGE`, `ACCESS_UNTIL`, `YEAR`. The backend supplies all five.

The template ID `subscription-activation` is set directly in the email service.
The existing `RESEND_API_KEY` is reused. Optionally set `CLOUDENCE_PLAN_EMAIL_FROM`
to a verified sender; default: `Cloudence <notifications@chefu.co.za>`.

Only server-verified, committed, ACTIVE, unexpired Google Play subscriptions send.
Both Pro (50 GB) and Pro Plus (100 GB) are supported. Firebase Auth supplies the
recipient and display name; the client cannot choose an email recipient.
No mobile release is required. Deploy the backend after configuring the template.

Delivery is best effort and never removes a purchased entitlement on email failure.
A Firestore lease serializes sends. A sent marker persists on the purchase-token
document, preventing repeats on restores, renewals and duplicate notifications.
A new purchase token (including a plan change) can send a new confirmation.
Failed sends retry on a later verification or Google Play notification; no scheduled
email worker is installed. Stored request bodies keep provider retries identical.
Resend idempotency keys protect ambiguous sends for its 24-hour deduplication
window; a crash after sending but before recording success can duplicate an email
if the next attempt occurs after that window.

Provider references:
- https://resend.com/docs/dashboard/templates/introduction
- https://resend.com/docs/dashboard/emails/idempotency-keys
