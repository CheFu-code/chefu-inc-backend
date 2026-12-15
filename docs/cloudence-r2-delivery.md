# R2 primary storage and authenticated edge delivery

New Cloudence uploads default to R2. File validation, DLP checks, SVG sanitizing,
image metadata stripping, content hashes, quota transactions, and cleanup on
failed commits still run in the backend. R2 outages fail the upload; they do
not send files to Cloudinary. Existing Cloudinary files keep working through
the backend and are not automatically migrated. Profile pictures and other
products using Cloudinary are unchanged.

## Delivery flow

The mobile app obtains file URLs from the authenticated API. For R2 files,
`CLOUDENCE_R2_DELIVERY_URL` selects the Cloudflare Worker origin. Each GET or
HEAD calls the fixed backend `/cloudence/files/:id/delivery` endpoint with
the user's credentials and a separate Worker secret. The endpoint uses the
existing AuthGuard and fresh file access check: ownership, recipient membership,
per-recipient/global expiration, deletion, and protected-storage state.

Only after authorization does the Worker read the private R2 object and stream
its bytes to the client. It supports single byte ranges and HEAD, allowed-origin
CORS, safe content disposition, `nosniff`, and `private, no-store` responses.
Grants and content never use Cloudflare Cache API. Backend failures fail closed.
No signed download URLs or public bucket URLs are introduced. Revoked access
blocks the next request; an authorized stream already in progress or downloaded
copy cannot be recalled. Mobile's existing locally cached downloads still require
a fresh authenticated metadata check before reuse.

Inline audio/video responses retain their origin inside the CSP sandbox and allow
`media-src 'self'` so the browser's native player can load and seek through the
authenticated content URL. Scripts and other subresources remain blocked. Other
file types retain the fully restricted sandbox; active content still downloads as
an attachment. This policy is implemented in both the API fallback and the Worker,
so deploy both when changing media delivery. Browser playback still depends on
the uploaded file's codec being supported; this does not transcode uploads.

## Deploy

1. Keep public access disabled on the existing R2 bucket. Set backend secrets:
   `CLOUDFLARE_R2_ACCOUNT_ID`, `CLOUDFLARE_R2_BUCKET`,
   `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`.
   The API credentials must have object read/write/delete permissions on that
   bucket. Use `CLOUDENCE_UPLOAD_STORAGE=r2` (also the default).
2. `cloudflare/cloudence-files/wrangler.jsonc` binds `FILES` to the existing
   private `cloudence` bucket and configures `files.chefu.co.za` as the Worker's
   custom domain. Deployment requires access to the `chefu.co.za` Cloudflare zone.
   Worker preview URLs
   and workers.dev are disabled. Set `ALLOWED_ORIGINS` to the comma-separated
   exact browser origins that need access. Native requests without Origin also work.
3. Generate a random secret of at least 32 characters. Set it as backend
   `CLOUDENCE_DELIVERY_SECRET` and Worker `DELIVERY_SECRET`. Do not commit it.
   From the backend repository run:

   ```sh
   npx wrangler secret put DELIVERY_SECRET --config cloudflare/cloudence-files/wrangler.jsonc
   npx wrangler deploy --config cloudflare/cloudence-files/wrangler.jsonc
   ```

4. Deploy the backend initially without `CLOUDENCE_R2_DELIVERY_URL`. This enables
   primary R2 uploads while retaining working API streaming. Test the deployed
   Worker with an authenticated file request, a recipient, a stranger, and revoked
   access. Requests without credentials must fail before reading R2.
5. Set backend `CLOUDENCE_R2_DELIVERY_URL` to the HTTPS Worker origin, e.g.
   `https://files.chefu.co.za`, with no path/query. Deploy/restart the backend.
   Updated file metadata and download JSON responses now direct R2 traffic to it.
6. Ship the mobile thumbnail change so previews honor the API's delivery URL.
   Older cached file URLs and clients hardcoding the API content route keep
   working through Fly until their URLs refresh or their client is updated.

Browser cookie authentication needs a delivery domain where the session cookies
are sent. Bearer-authenticated mobile/web clients work with the configured origin.
Do not share a delivery hostname with unrelated applications. Backend URLs must
point directly to the API without redirects; the Worker never follows auth redirects.
The Worker accepts no client-supplied storage key or backend URL.

## Costs and rollback

R2 storage/operations and Workers requests/compute remain billable. File downloads
served by the Worker avoid carrying file bytes through Fly. Upload bytes still
pass through Fly for scanning and upload to R2, so this does not remove upload
bandwidth or backend compute costs. R2 previews currently read the original
sanitized image; thumbnail generation is a separate optimization.

Unset `CLOUDENCE_R2_DELIVERY_URL` to return metadata/downloads to the API proxy;
keep the Worker available for previously returned URLs. To roll back upload
selection explicitly set `CLOUDENCE_UPLOAD_STORAGE=cloudinary`. Neither operation
changes existing file ownership, sharing, quotas, or storage records.

Validation:

```sh
npm run build
npm run test:cloudence
node --test cloudflare/cloudence-files/worker.spec.mjs
```
