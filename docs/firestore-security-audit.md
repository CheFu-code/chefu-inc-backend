# Firestore rules review — 14 December 2026

## Finding and complete replacement

The supplied Firebase Console screenshot shows a recursive `allow read, write: if true` rule. A read-only Firebase Rules management check confirmed that this is still the published Firestore ruleset for `cheforumreal` on 14 December 2026; its creation timestamp is 9 September 2024. Anonymous clients are allowed to read, create, replace and delete documents throughout it. This affects existing and future collections and subcollections, including sensitive account, entitlement and authorization records; it is not limited to Cloudence OCR. No exploit or live document-access test was performed.

The local backend configuration identifies project `cheforumreal`. Cloudence Web and Android use the authenticated Chefu API, whose `FirebaseAdminService` accesses Firestore using the Firebase Admin SDK. They do not require direct client Firestore access. The other reviewed Chefu frontends also use backend APIs for Firestore-owned records, subject to the Ludo exception below.

The complete replacement is the repository-root `firestore.rules`:

```text
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} {
      allow read, write: if false;
    }
  }
}
```

Replace the entire Console editor content. Do not retain the old public wildcard or append restrictive fragments beneath it: overlapping allows are additive. The earlier `cloudence-content-search.rules` and `trusted-browser.rules` snippets are unnecessary with this complete replacement. A short deny-all ruleset covers more than a hand-maintained list of private collections, including paths added in the future.

The Firebase Admin SDK bypasses client security rules and uses IAM permissions. Normal authenticated API traffic therefore continues through the backend's existing checks. A browser/mobile user claiming to be an administrator or having a paid subscription still receives no direct Firestore access. Do not add a database-wide `request.auth != null` exception: that would expose all documents to any Firebase-authenticated account and does not express Chefu's API authorization model.

## Scope reviewed

Source searches covered the local applications under `D:/MyEcosystem` for Firestore SDK imports, direct REST endpoints and native Firestore calls, plus backend collection references. Read-only management requests retrieved the published Firestore, default-bucket Storage and Realtime Database rules, and listed Firestore databases. Only `(default)` was returned. No live document or object content reads, data writes, rule publishing or IAM changes were performed. This is source/configuration review, not a forensic audit of the deployed database or a proof that no other deployed/legacy app uses it.

| Data group | Examples protected by the replacement |
| --- | --- |
| Cloudence files and permissions | `cloudenceFiles`, `cloudenceFolders`, audit logs, protected links, quotas and maintenance records |
| OCR/content search | `cloudence_content_indexes`, `cloudence_ocr_limits` |
| Subscriptions and purchase verification | `cloudence_subscriptions`, `cloudence_subscription_tokens` |
| Push, preferences and alerts | Cloudence device/preference records and storage email alerts |
| Accounts and authorization | `users` and nested `appProfiles`, sessions, trusted-device state, reauthentication, MFA, passkeys, verification and security events |
| OAuth and developer access | `oauth_apps`, `oauth_app_secrets`, authorization codes, refresh tokens, `api_keys` and registry audits |
| Other backend products | Store orders/payments/jobs, product/marketplace records, LiftWise workout/session data, Quantum conversations and agent records |
| Abuse prevention | Runtime rate limits, replay-cache records, verification send limits, download sessions and other internal counters |
| Unlisted/new paths | Every document/subcollection is denied by the recursive wildcard; the table is illustrative, not an allowlist |

Relevant source evidence: `src/modules/firebase-admin/firebase-admin.service.ts`, Cloudence's constants/billing/OCR services, authentication services, and the product services using that shared Admin SDK. Existing `scripts/liftwise-emulator.rules` already uses the same deny-all client architecture for backend integration testing.

## Compatibility exception requiring confirmation

`ludo-empire/src/utils/CloudSaveService.js` and `LeaderboardService.js` use the Firebase client SDK directly for `savedGames/{uid}` and `players/{uid}`. Its actual Firebase project ID is provided by `EXPO_PUBLIC_FIREBASE_PROJECT_ID`; only the example value `ludo-empire` is present locally. The deployed value cannot be confirmed from these files.

- If Ludo uses a different project, it is unaffected by this project's rules.
- If Ludo uses `cheforumreal`, these direct features will be denied. Move them to an authenticated server or a separate project, or design and test narrowly scoped client exceptions before including them. Do not reopen all collections to keep Ludo working. Leaderboard wins/stats are currently client-supplied; ownership rules alone cannot make those scores trustworthy.
- Confirm any deployed Chefu Academy/legacy client not represented in this workspace. The Firebase Console project display name does not identify all applications using its database.

## Other required checks

1. **Publish to the correct database.** The new `firebase.json` references `(default)`, `firestore.rules`, and the existing indexes file. It does not configure Realtime Database, Storage or Hosting. Confirm the Console project is `cheforumreal` and the database is `(default)`; repeat the access review separately for any named database.
2. **Keep the source and deployed rules consistent.** Publish the complete file from the Console, or use `npx firebase-tools deploy --only firestore:rules --project cheforumreal` from the backend directory. Publishing is a production change and has not been performed by this review. Do not deploy all Firebase products or indexes as an accidental side effect of a rules-only change.
3. **Verify API operation and client denial after publishing.** Check sign-in/profile, own files, shared access, uploads/downloads, folder actions, paid billing/entitlements and content search through the normal apps/API. Direct Firestore get/list/create/update/delete must fail for unauthenticated users and Firebase-authenticated users, including self-claimed admin roles. A legitimate backend Admin SDK read/write should still succeed. This verifies the live project mapping and deployed identity as well as the rule text.
4. **Deploy OCR's existing index/TTL configuration separately if not already deployed.** `firestore.indexes.json` is not an authorization policy; indexes do not fix public access. Use an explicit indexes-only deployment after reviewing the entire existing manifest. Paid-plan, ownership, lease and content-version checks stay in the backend.
5. **Review IAM and credentials.** Check the actual production service account and its Firestore permissions in Google Cloud IAM. Client rules do not restrict Admin SDK/IAM-authorized access. Remove unintended project/database access; keep service-account credentials on trusted servers. This review did not enumerate live IAM members or rotate keys.
6. **Review potential past exposure and data integrity.** With the confirmed public rules, treat all stored documents as potentially readable and writable. Review available audit/usage logs, unexpected changes, user roles/app profiles, subscription/purchase bindings, file ownership/sharing/protected-link records, OAuth registrations and security state against trusted sources. Backend ownership/entitlement checks depend on those records being trustworthy; public database writes can tamper with the data the checks rely on. The membership application service also stores applicant details and signed CV download URLs in Firestore, so include those in the exposure review. Logs may not establish a complete history. Determine which stored credentials/URLs are reusable and revoke/rotate affected credentials or links where warranted; hashing some stored secrets does not protect records from tampering. The configuration does not prove that an intrusion occurred, and tightening rules does not undo previous reads or modifications.
7. **Address the separate Storage finding below.** Firestore rules do not restrict Firebase Storage, Realtime Database, R2, Cloudinary, IAM grants or previously issued signed/download URLs. Cloudence's R2/Cloudinary content permissions and old public URLs remain covered by `docs/cloudence-private-storage.md`.

## Additional live finding: Firebase Storage

The published Storage rules for `cheforumreal.appspot.com` were retrieved read-only. They currently:

- Expose `/avatars/{fileName}` and `/videos/{videoId}/{fileName}` to public reads. This is acceptable only for intentionally public media; private files require a different read policy.
- Allow an authenticated Firebase user to create video/image objects under **any** `videoId` (up to 500 MB each), without checking ownership or an app-specific claim.
- Allow **any** authenticated Firebase user to delete **any** object under `/videos/{videoId}/{fileName}`. This includes Firebase custom tokens issued for other apps in this project; the video rule does not require a video/Academy entitlement or role.
- Restrict avatar writes to `<uid>.jpg`, image MIME types and a 4 MB limit. The rule references `request.resource` for `write`, so client-side avatar deletion does not have a dedicated working authorization condition. There is no need to grant deletion if the backend owns that workflow.

`docs/storage-backend-writes.rules` is a complete candidate replacement for the Storage editor. It preserves the currently public avatar/video read paths and denies all client writes. The reviewed local clients contain no direct Firebase Storage SDK upload/delete calls. The backend uses Admin SDK Storage for career CV uploads and signed URLs; these operations are governed by IAM and remain separate from client rules. Private `membershipApplications/` objects remain denied to clients in the candidate.

Confirm that any deployed/legacy avatar/video uploader also uses the backend before publishing the Storage candidate. If a direct uploader is deliberately retained, implement validated ownership and create/update/delete-specific rules for its actual data model rather than granting all signed-in accounts access. `videoId` alone is not an ownership proof, and MIME type is client-supplied metadata. Do not assume changing rules revokes existing download tokens/signed URLs or bucket-level IAM public access; review those separately where privacy is required.

The Storage candidate is intentionally **not** added to `firebase.json`: a Firestore deployment should not silently change another product's policy. Publish the Storage candidate separately after its compatibility/privacy review.

## Realtime Database: reviewed separately

The live rules at `https://cheforumreal-default-rtdb.firebaseio.com` were reviewed separately. They contain app-specific presence/session and chat-event permissions rather than a public root allow. Removing application source does not revoke deployed permissions, custom tokens or stored data. Retired app registrations, token issuance and Realtime Database access require a separate deployment/decommissioning review. Do not paste Firestore rules into the Realtime Database editor.

## Verification limits

The published rule texts and default-only Firestore database listing were checked through read-only management APIs. Local source confirms Cloudence's API/Admin SDK architecture. Source-only compiler validation was attempted through Firebase Rules' `projects.test` API without a test suite or data operations; it returned HTTP 403 for the configured service account. No successful compiler/emulator or live permission-regression test is claimed. The locally installed Java is 17 while the cached current Firebase CLI requires Java 21; no runtime/toolchain was installed just for this review. The Firebase Console validates source when preparing publication; a local emulator remains the recommended environment for behavioral tests.

Other deployed clients, live IAM memberships, bucket public-access/download-token state, server token issuance and historical access were not audited. Reading the current policy proves its configuration, not whether anyone exploited it. All replacement files remain local until published.

References: [Firebase insecure rules](https://firebase.google.com/docs/firestore/security/insecure-rules), [overlapping matches and Admin SDK bypass](https://firebase.google.com/docs/firestore/security/rules-structure), [deployment scope](https://firebase.google.com/docs/rules/manage-deploy), [Realtime Database security](https://firebase.google.com/docs/database/security).
