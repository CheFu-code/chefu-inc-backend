# ZIP downloads

All plans can download selected files as one ZIP or download a personal folder as a ZIP from its folder menu. This downloads original bytes; it does not replace files or store another archive in the account.

- `POST /cloudence/archives/prepare` accepts either `{ fileIds: string[] }` (up to 50 unique files) or `{ folderId: string }`. Returns an authenticated relative download path, archive name, accessible file count and total source bytes. It does not issue bearer links, write jobs or read file contents.
- `GET /cloudence/archives/download?files=...` or `?folder=...` authenticates again, rebuilds and checks the manifest, then streams ZIP64 output. Folder exports use all personal placements, independently of listing pagination. Deleted/inaccessible stale folder placements are omitted. Explicit selections fail if any selected file is inaccessible.
- Limits: 1,000 files per whole-folder archive, 10 GiB of source bytes, one concurrent archive per account and four per server instance, 15-minute deadline. Over-limit exports fail before streaming and are never silently truncated. Actual streaming bytes are also bounded.

Each file is opened sequentially through `CloudenceService.openContent`, which rechecks ownership/sharing expiry and uses existing authenticated R2/Cloudinary storage. Low-level compression is used for compressible files; common compressed formats are stored without recompression. Backpressure bounds buffers. Response disconnection aborts upstream reads and releases the account slot. Errors after headers begin terminate the download rather than finalize a partial archive as successful.

Extraction entry names strip path separators, control characters and Windows-invalid names; duplicates receive numbered names. The browser uses its native download manager, avoiding in-memory Blob downloads. Toasts report preflight errors and that a download was requested; transfer completion/errors are shown by the native download manager.

Deploy backend and web together. No Firestore collections, rules, indexes, storage objects or billing changes are introduced by ZIP downloads. The backend requires the declared Archiver 8 dependency; `src/types/archiver.d.ts` describes the used ESM API surface. Review proxy/request timeouts for long transfers in the deployment environment.
