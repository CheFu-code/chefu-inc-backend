# Cloudence upload limits

Active Pro subscriptions have twice the Free per-file limits; Pro Plus has five times the Free limits. The API uses the authenticated owner's verified billing entitlement; client-provided plan values cannot raise these limits.

| File type | Free | Pro | Pro Plus |
| --- | --- | --- | --- |
| SVG | 5 MB | 10 MB | 25 MB |
| Text and data | 10 MB | 20 MB | 50 MB |
| Images | 20 MB | 40 MB | 100 MB |
| PDF and Office | 25 MB | 50 MB | 125 MB |
| Media and other files | 50 MB | 100 MB | 250 MB |

Here MB means 1,048,576 bytes. Scanning, SVG sanitization, image pixel limits, metadata removal, ownership checks, storage quotas and upload rate/concurrency limits remain enforced. Storage quotas are 2 GB for Free, 50 GB for Pro and 100 GB for Pro Plus. Retained deleted files and versions count toward these quotas.

The API checks limits before content processing and rechecks the subscription inside the upload commit transaction. If Pro expires or is revoked during an upload and the file exceeds Free limits, the commit fails and the staged storage asset is deleted.

The API's absolute file ceiling is 250 MB. Configure upstream ingress to accept more than 250 MB including multipart overhead. Uploads spool to temporary disk before processing, with cleanup after success/failure. Admission reserves memory based on the declared request length (the full maximum for chunked requests), with a 512 MiB aggregate reservation budget, at most six uploads globally and three per account. Large uploads therefore have lower concurrency. Keep sufficient temporary disk space for upload and malware-scan copies. The ClamAV scanner must support the advertised maximum. The app queue allows 50/100/250 MB according to live plan status; the server applies narrower per-type limits and rechecks the entitlement at commit.

Tests: backend `npm run test:upload-limits` and existing `npm run test:cloudence`; mobile `npm run test:upload-limits`, `npx tsc --noEmit`, `npm run lint`.
