# Cloudence upload limits

Active Pro subscriptions have twice the existing per-file limits. The API uses the authenticated owner's verified billing entitlement; client-provided plan values cannot raise these limits.

| File type | Free | Pro |
| --- | --- | --- |
| SVG | 5 MB | 10 MB |
| Text and data | 10 MB | 20 MB |
| Images | 20 MB | 40 MB |
| PDF and Office | 25 MB | 50 MB |
| Media and other files | 50 MB | 100 MB |

Here MB means 1,048,576 bytes, matching the existing limits. File scanning, SVG sanitization, image pixel limits, metadata removal, ownership checks, storage quotas and upload rate/concurrency limits remain enforced. The stored quota is still 2 GB for Free and 50 GB for Pro.

The API checks limits before content processing and rechecks the subscription inside the upload commit transaction. If Pro expires or is revoked during an upload and the file exceeds Free limits, the commit fails and the staged storage asset is deleted.

The API's absolute file ceiling is 100 MB. Deploy any upstream proxy/ingress with a request-body limit above 100 MB to accommodate multipart fields and headers; API file limits remain authoritative. Deploy backend and mobile updates together. The mobile queue permits up to 100 MB for an active Pro entitlement and re-evaluates pending files after plan changes; the server applies the narrower per-type limits and returns the applicable limit on rejection.

Tests: backend `npm run test:upload-limits` and existing `npm run test:cloudence`; mobile `npm run test:upload-limits`, `npx tsc --noEmit`, `npm run lint`.
