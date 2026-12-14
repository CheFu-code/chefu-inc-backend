# Personal stars and folder pins

Available to every Cloudence plan through the existing authenticated API. These preferences never change a file's owner, sharing permissions or folder placements.

- `GET /cloudence/bookmarks` returns the requesting account's starred IDs, valid pinned IDs and pinned folder descriptors.
- `PUT /cloudence/bookmarks` accepts `{ kind: "starred" | "pinned", id: string, enabled: boolean }`. Updates are idempotent and transactional, with a maximum of 500 stars and 100 pins per account. Files must be currently readable and folders must belong to the account. Removing an unavailable file's star is allowed.
- `GET /cloudence/bookmarks/files?offset=0` returns up to 100 starred file DTOs and `nextOffset` (or null). Each page rechecks file access, share expiry, deletion and version status. Shared recipients do not receive other recipient addresses or owner email addresses.

Preferences reside in `cloudence_bookmarks/{authenticatedUser.uid}`; neither account IDs nor document metadata are accepted from the client. The existing complete backend-only `firestore.rules` denies direct client access to this collection. No new composite indexes or subscription changes are required.

The web workspace caches bookmark metadata per account using its existing session cache, revalidates on refresh and invalidates other tabs after updates. Star/pin changes use optimistic mutation layers with rollback and toast feedback. Folder rename/delete mutations also update pinned shortcuts. File-content endpoints continue to enforce access independently of cached metadata.

Deploy the backend containing `CloudenceBookmarksController` and `CloudenceBookmarksService` alongside the updated web app. Until those routes are deployed, the web displays an unavailable state with Retry instead of silently storing preferences only on the device. This feature does not deploy rules or change production data during development.
