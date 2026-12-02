# Cloudence Google Play subscriptions

Cloudence supports these Android monthly subscriptions (total storage, not additive):

| Plan | Product ID | Total storage | Target South African price |
| --- | --- | --- | --- |
| Pro | `cloudence_pro_monthly` | 50 GiB | R39.99/month |
| Pro Plus | `cloudence_pro_plus_monthly` | 100 GiB | R79.99/month |

Pro supports uploads up to 100 MiB and 7-day deleted file recovery. Pro Plus supports
uploads up to 250 MiB, 30-day recovery, the last five file versions, protected sharing
links, batch background removal and detailed storage insights. File-type limits apply.
See [feature behavior and rollout](cloudence-plan-features.md). The
backend remains authoritative: the app sends a purchase token, the backend
checks it with the Android Publisher API, and only then records the entitlement.
The highest active tier grants its quota without stacking. Purchase requests include a
one-way hash of the signed-in Cloudence
account, which the backend requires to match Google's verified purchase record.

## Google Play Console

Use these subscription products for package `za.co.chefu.cloudence`:

- `cloudence_pro_monthly`
- `cloudence_pro_plus_monthly`

Configure a monthly auto-renewing base plan for each, at ZAR 39.99 and ZAR 79.99 respectively.
The app displays the localized price returned by Google
Play; the Play Console price is authoritative.

The mobile screen shows Free, Pro, or Pro Plus as the current plan based on the
backend entitlement. A product absent from the Play catalog remains visible as
unavailable, without a purchase button or an invented price. Create and activate
Pro Plus in Play Console before testing its checkout.

Plan changes use the existing owned purchase token and product-level replacement
with time proration, so Google Play handles billing adjustments. The backend
verifies the linked purchase and retires the old entitlement/token; late
notifications and restoring replaced tokens cannot reactivate the previous tier.
Downgrading does not delete existing files. Uploads stop if usage exceeds the new
quota. Existing clients receive the original catalog from the status endpoint;
updated clients request `GET /cloudence/billing/google-play/status?catalog=2`.
Deploy the backend before shipping the updated mobile catalog.

Enable the Google Play Developer API. Grant the billing service account these
Play Console permissions: **View financial data, orders, and cancellation survey
responses** and **Manage orders and subscriptions**. Authenticate from Fly.io
with Workload Identity Federation; no downloaded private key is required.
Follow [the keyless setup and migration steps](cloudence-google-play-workload-identity.md).

## Backend configuration

Set these backend secrets after the products and API access are ready:

```text
GOOGLE_PLAY_BILLING_ENABLED=true
GOOGLE_PLAY_PACKAGE_NAME=za.co.chefu.cloudence
GOOGLE_PLAY_WIF_AUDIENCE=//iam.googleapis.com/projects/PROJECT_NUMBER/locations/global/workloadIdentityPools/POOL_ID/providers/PROVIDER_ID
GOOGLE_PLAY_SERVICE_ACCOUNT_EMAIL=<billing service account email>
GOOGLE_PLAY_RTDN_AUDIENCE=<exact Pub/Sub push audience>
GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL=<Pub/Sub OIDC service account email>
```

`GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` is no longer used. The WIF audience identifies
the Google provider and uses the **numeric project number**, not the project ID.
The billing account email and RTDN push account email have separate purposes;
they may refer to the same account if it has both sets of permissions.

Configure Google Play Real-time Developer Notifications (RTDN) to publish to a
Pub/Sub topic, then configure an authenticated push subscription to:

```text
https://api.chefu.co.za/cloudence/billing/google-play/notifications
```

Set the push OIDC token audience to the exact URL above and use the same service
account email as `GOOGLE_PLAY_RTDN_SERVICE_ACCOUNT_EMAIL`. The handler verifies
the OIDC signature, audience, and verified email before processing an event.
Test the Pub/Sub push delivery before enabling purchases.

Billing stays disabled until `GOOGLE_PLAY_BILLING_ENABLED=true`; when enabled,
startup validates all required settings. Until the Google Play products,
service account, and RTDN push are configured, the Android app intentionally
hides the purchase options.

## Verification and entitlement behavior

The authenticated routes are:

- `GET /cloudence/billing/google-play/status`
- `POST /cloudence/billing/google-play/verify` with `productId` and
  `purchaseToken`

The API retrieves subscription state and expiry from Google Play, checks the
purchase product, acknowledges unacknowledged purchases, and binds token hashes
to one Cloudence account. Raw purchase tokens are not stored. RTDN refreshes
renewal, cancellation, expiration, and revocation state. Uploads read the
subscription entitlement inside the same Firestore transaction as quota
enforcement, so a client cannot grant itself more storage. Expired or revoked
subscriptions return to the 2 GiB free allowance; existing files are retained,
but uploads are blocked until usage is back under the free limit.

The mobile app requires a new Android development/release build because
`expo-iap` is a native module. Test purchase, restore, renewal, cancellation,
and refund behavior using Play internal testing tracks and license testers
before production rollout.
