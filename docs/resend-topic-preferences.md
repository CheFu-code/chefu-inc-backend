# Resend Topic preferences

Account notification choices are saved in `users/{email}.emailPreferences`.
New registrations and newly created OAuth profiles persist defaults with Security
alerts and Product Updates on, and the other optional categories off. Registration
retries preserve saved choices. Ordinary sign-in does not backfill existing accounts.
Saving a Topic preference also queues a durable Firestore sync job in the same
transaction. The worker processes up to ten due contacts every minute, retries
failures, and uses a per-contact lease to coordinate API instances and webhooks.
The account UI reports that subscriptions will sync shortly; saving a preference
does not mean Resend has already applied it.

## Topic mapping

| Preference | Topic | ID |
| --- | --- | --- |
| `general` | Product Updates | `71d68d58-6707-4201-aee4-becd3a2fb3a0` |
| `promotions` | Promotions & Offers | `f55e745f-85ce-425e-98cd-a6230edb093c` |
| `companyNews` | Company News | `f5423ddc-73ad-4887-b57c-24f78da032da` |
| `newsletters` | Newsletters | `09ae7646-e144-444b-94af-0627f0d74799` |

`security` is always enabled and stays on the transactional email path.
`activity` has no Resend Topic and stays a backend preference. The old `marketing`
field is only a legacy default; it is not a master subscription switch.

## Broadcast sender addresses

Use these sender details for Broadcasts and automation emails with the matching Topic.

| Account preference | Sender email | Email name |
| --- | --- | --- |
| Product Updates | `updates@chefu.co.za` | Chefu Technologies |
| Promotions & Offers | `offers@chefu.co.za` | Chefu Technologies |
| Company News | `news@chefu.co.za` | Chefu Technologies |
| Newsletters | `newsletter@chefu.co.za` | Chefu Technologies |

For example, the Product Updates From field is
`Chefu Technologies <updates@chefu.co.za>`.

## Deployment setup

1. Configure `RESEND_API_KEY` on the backend with permissions to read and manage
   Contacts and Topic subscriptions. A sending-only key is insufficient.
2. In Resend, create a webhook for
   `https://<backend-host>/notifications/resend/webhook` subscribing to
   `contact.topics.updated` and `contact.updated`.
3. Save its signing secret as `RESEND_WEBHOOK_SECRET` on the backend. Do not put
   either secret in frontend environment variables. Deploy backend and frontend.
4. Assign the matching Topic to **every** optional Automation Send Email step and
   Broadcast, and include Resend's unsubscribe URL in optional email templates.
5. Change a preference on a test account, wait for the next worker run, and check
   the Contact's Topics. Unsubscribe through a test email, confirm a successful
   webhook delivery, then refresh the account UI to verify the change.

References: [Automation email steps](https://resend.com/docs/dashboard/automations/steps),
[Topic subscriptions API](https://resend.com/docs/api-reference/contacts/update-contact-topics),
[Webhook verification](https://resend.com/docs/webhooks/verify-webhooks-requests).

## Subscription behavior

New Contacts are created with all four saved choices explicitly specified, so
Resend Topic defaults do not silently subscribe them. Existing Contacts receive
only the choices explicitly changed in the app; unrelated subscriptions are left
alone. Multiple pending changes are combined and the latest choice wins.
An explicit switch on can lift a Contact's global unsubscribe, after its Topic
choices are applied. Switching off never lifts a global unsubscribe.

Webhooks verify the exact raw body and fetch current Contact and Topic state
from Resend rather than trusting potentially stale event snapshots. A global
unsubscribe sets all four optional preferences off. Webhook updates do not enqueue
outbound jobs, preventing feedback loops. Events for unknown/deleted users are
ignored. During a pending or active sync, the endpoint returns 503 so Resend can
retry after the newer app choices have been applied. Duplicate events produce no
additional preference write when values already match.

No existing Contacts are bulk imported or subscribed by this deployment. A user
enters the sync flow when saving any of the four Topic preferences, including an
unchanged value submitted via `PATCH /notifications/preferences`. Before importing
an existing audience, reconcile its current Resend unsubscribes with saved account
choices; do not overwrite existing unsubscribe choices with legacy defaults.

Monitor worker warnings and overdue `resend_topic_sync.nextDueAt` records. Resend
errors and rate limits leave jobs pending. No campaigns or automations are created
or sent by this integration. Optional sends remain governed by Resend's currently
applied subscriptions while a sync is pending.

## Validation

Run `node --import tsx --test src/modules/notifications/*.spec.ts
src/common/database-efficiency.spec.ts` from the backend directory (on one line).
