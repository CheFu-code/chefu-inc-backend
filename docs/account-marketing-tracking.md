# Account acquisition and app milestones

## Acquisition source

The account frontend captures the first visit in the current browser tab session.
It remembers the attribution through navigation from login to registration, then
includes it in registration metadata. Successful registration clears the saved
attribution so another registration in the same tab can start fresh.

Supported query parameters are `utm_source`, `utm_medium`, `utm_campaign`,
`utm_term`, and `utm_content`. Only these values and the external referrer hostname
are collected; full landing URLs, referrer paths, query strings, and click IDs are
not saved. Campaign fields are limited to 100 characters. A visit without campaign
source uses `referral` when an external referrer is available, otherwise `direct`.
Blocked browser storage does not prevent registration.

Example campaign link:

`https://myaccount.chefu.co.za/register?utm_source=instagram&utm_medium=social&utm_campaign=app-discovery`

The backend validates attribution and stores it at `users/{email}.acquisition`:

```json
{
  "source": "instagram",
  "medium": "social",
  "campaign": "app-discovery",
  "referrerDomain": "instagram.com",
  "recordedAt": "server timestamp"
}
```

Referrer and campaign fields are optional. Registration metadata also contains
the submitted attribution. The top-level acquisition record is written once during
registration; retries and subsequent sign-ins do not replace it. Attribution is
informational, supplied by the browser, and must never grant permissions or rewards.
These frontend fields cover registration through the account web application;
other clients must send the same acquisition shape inside registration metadata
to participate. Existing accounts are not assigned invented historical sources.

## App milestones

Successful authenticated backend actions record the following first milestones:

| App | Action | Milestone |
| --- | --- | --- |
| Cloudence | Successful file upload | `firstFileUploaded` |
| LiftWise | Saved completed workout session | `firstWorkoutCompleted` |
| ShopYethu | Created a seller product, including a draft | `firstProductCreated` |
| ShopYethu | Placed an order; does not imply payment or delivery | `firstOrderPlaced` |

Records live at `users/{email}/appProfiles/{appId}`:

```json
{
  "appId": "cloudence",
  "activatedAt": "server timestamp",
  "activationMilestone": "firstFileUploaded",
  "milestones": {
    "firstFileUploaded": "server timestamp"
  }
}
```

The milestone and activation timestamps are first observed by this tracking code,
not backfilled historical dates. Repeated requests do not overwrite them. A later
milestone adds its own timestamp without changing the app's activation milestone.
The backend requires an existing account matching the authenticated UID and skips
deleted accounts. Milestone names and apps are defined in server code; there is no
public endpoint for clients to claim arbitrary milestones.

Tracking runs after the product operation succeeds. Failed product operations do
not record milestones. Tracking failures are logged without changing the response
of an already successful operation; a later qualifying action can retry recording.
No file contents, workout details, product contents, or order amounts are copied
into marketing tracking records. Offline-only app actions are not tracked here.

## Marketing use

Use acquisition fields to compare signup campaigns and milestone presence to
identify activated users or users needing guidance. These fields do not change
email permissions or automatically send emails. Resend campaigns must still use
the relevant subscription Topic. Syncing these fields into Resend Contact
properties or Segments is a separate integration.

## Validation

Backend: `node --import tsx --test src/modules/auth/registration-acquisition.spec.ts src/modules/tracking/app-milestones.spec.ts`

Frontend: `node --test tests/registration-acquisition.test.mjs tests/registration-metadata.test.mjs`
