# Statistics Lover — Cloudflare Workers Google Drive playback proxy

This Worker is a protected streaming proxy for **lecture videos only**. Google Drive remains the source of truth and storage location. Cloudflare Workers relays the bytes to students; it does not copy videos into R2 or another storage service. Supabase remains the authorization authority. PDF/resource playback and the separate LiveKit classroom-recording/R2 workflow are unchanged.

## Architecture

1. The student's video element requests the existing same-origin Service Worker route with an opaque lecture UUID.
2. When `VITE_CLOUDFLARE_PLAYBACK_URL` is configured, the Service Worker forwards only the UUID, the student's normal Supabase access token, and any `Range` / `If-Range` headers to the Cloudflare Worker.
3. The Worker first checks a Cloudflare D1 table for a successful, short-lived playback grant. The lookup key is an HMAC of the exact bearer token and lecture UUID; D1 never stores the raw token. A grant expires after at most 30 seconds and never later than the JWT expiry.
4. On a D1 cache miss, the Worker calls the Supabase Edge Function `cloudflare-drive-authorize` over HTTPS, using the student token plus a separate 256-bit-or-stronger server-to-server secret. The Edge Function verifies the user with Supabase Auth and calls the existing server-only `get_authorized_drive_source` RPC. It returns only an opaque Drive file ID to the Worker, which stores that successful result in D1 for the short cache window.
5. The Worker fetches the manually entered Google Drive file through Google's public link-download endpoint and streams the response directly to the student. The Drive file must be shared as "Anyone with the link – Viewer"; Supabase still controls who can obtain the Worker playback route.
6. The Worker relays `200`, `206`, `416`, `Content-Range`, `Content-Length`, validators and byte-range behavior. It returns the upstream stream directly rather than buffering the video in Worker memory.

The browser never receives the Drive URL, Drive file ID, Google credential, Google OAuth token, or Cloudflare/Supabase server secret.

## What this changes — and what it does not

- **Google Drive stays the only storage for these lecture videos.** There is no R2 bucket, media migration, video copy, Oracle VM, or Oracle account in this design.
- Cloudflare Workers replaces the Oracle VM as the request/streaming proxy.
- Supabase remains the authority for identity and lecture permissions. D1 is only a 30-second maximum cache of previously successful playback grants; it is not a source of truth and does not contain student profile, enrolment, payment or course records.
- Existing PDF/resource playback remains on the existing Supabase route.
- LiveKit classroom recording storage/delivery using R2 is a separate feature and is not changed here.

## Cloudflare cost and limits

Workers egress is not billed per GB. This does **not** make the entire service unlimited: the Workers Free plan has request and CPU quotas, and Google Drive API quotas/rate limits still apply. The browser's video player may issue multiple requests because of seeking, retries and byte ranges; count requests, not just lectures or students.

Start on Workers Free and measure actual requests/day, CPU time, Google Drive API errors and playback concurrency in a Preview environment. Do not promise unlimited request volume. Upgrade only if measured usage requires it and the owner approves the recurring cost.

## D1 authorization cache

D1 reduces repeated Supabase Auth and authorization-RPC calls when the video player issues multiple HEAD/Range/seek requests. Only successful grants are cached. Denials and upstream authorization errors are never cached. The cache key is a keyed HMAC of the exact bearer token and lecture UUID, so neither the raw token nor a reusable token hash is stored. Each grant expires after 30 seconds at most and is capped by the JWT `exp` claim; Supabase still performs the full session and entitlement check on a cache miss.

If D1 is unavailable or a lookup/write fails, the Worker falls back to the live Supabase authorization check. If Supabase cannot authorize the request, playback fails closed. A cached grant can remain usable for up to 30 seconds after a permission/session revocation; this is the explicit bounded-staleness tradeoff. Do not increase this window without reviewing revocation requirements. D1 read replication is not enabled for the initial rollout because its replicas are asynchronous and may serve stale authorization rows. Reconsider replication only after consistency and load tests.

Authenticate Wrangler to the owner's Cloudflare account in a trusted terminal, then create the database with an APAC primary-location hint. Wrangler will write the actual database UUID into the configured D1 binding:

```sh
npx wrangler login
npx wrangler d1 create statistics-lover-playback --location apac --update-config --config cloudflare/drive-proxy/wrangler.toml
npx wrangler d1 migrations apply statistics-lover-playback --remote --config cloudflare/drive-proxy/wrangler.toml
```

The `apac` value is a primary-location hint, not a data-residency guarantee. Do not commit a placeholder or fabricated database UUID. Confirm that `wrangler.toml` now contains the real `database_id` returned by Cloudflare before deploying the Worker.

The migration is in `cloudflare/drive-proxy/migrations`. A daily Worker cron removes up to 10,000 expired entries; expired rows are never returned even before cleanup. Configure a separate HMAC secret (at least 32 random bytes) using `PLAYBACK_AUTH_CACHE_HMAC_SECRET`; do not reuse the Worker-to-Supabase shared secret.

## Google Drive manual-link workflow

1. Admins continue pasting the Google Drive video link in the existing Statistics Lover study-material / lecture workflow. No Google Cloud project, Drive API enablement, service account or private key is required for this approach.
2. The video file must be shared as **Anyone with the link – Viewer**, because the Worker fetches the file using Google's public download endpoint without a Google identity.
3. Supabase stores the source link privately and continues to authorize the student's session, enrollment, lecture release and access. The authorization Edge Function returns only the opaque Drive file ID to the Worker.
4. The Worker requests the file from Google's download endpoint and streams it to the student. The original Drive URL and file ID are not placed in the page/player URL or returned in the Worker response.
5. This is URL hiding and application-level access control, not private Drive storage or DRM. Anyone who independently obtains a public Drive link can access it, and an authorized viewer can still screen-record/capture delivered media. Do not describe public-link files as private.
6. Google Drive may return confirmation pages, throttling or non-range responses for some large files. The Worker fails closed rather than redirecting the student to Drive. Validate each representative file size/type and Range/seek behavior in Preview before relying on this path.

Do not assume a personal Drive folder shared with a service identity behaves identically to a Workspace Shared Drive. Test the exact Drive account, folder and file permissions first.

## Cloudflare Worker configuration

Use the Cloudflare dashboard or Wrangler CLI under the owner's Cloudflare account. No Cloudflare account, Worker, domain, secret or environment variable is created by this repository change.

1. Install Wrangler locally or use `npx wrangler`. Authenticate with the owner's Cloudflare account.
2. Edit `wrangler.toml` values:
   - `SUPABASE_URL`: the project's Supabase URL.
   - `SUPABASE_PUBLISHABLE_KEY`: the project's publishable key (or legacy anon key). This is not a service-role key.
   - `ALLOWED_ORIGINS`: exact HTTPS origin(s) of the Statistics Lover web app, comma-separated, with no paths.
3. Add Worker secrets through Wrangler or the Cloudflare dashboard:
   - `CLOUDFLARE_PROXY_SHARED_SECRET`: a locally generated random secret of at least 32 bytes.
   - `PLAYBACK_AUTH_CACHE_HMAC_SECRET`: a different locally generated random secret of at least 32 bytes for HMAC cache keys.
   - No Google service-account secrets are required for the manual public-link workflow.
4. Set the same `CLOUDFLARE_PROXY_SHARED_SECRET` in Supabase Edge Function secrets. Never place it in a `VITE_*` variable.
5. Deploy the Supabase function with normal JWT verification enabled:
   ```sh
   supabase functions deploy cloudflare-drive-authorize
   ```
   Do not use `--no-verify-jwt`.
6. Deploy the Worker:
   ```sh
   npx wrangler deploy --config cloudflare/drive-proxy/wrangler.toml
   ```
7. Use the Worker HTTPS origin (either the approved `workers.dev` hostname or a configured custom domain) in Vercel Preview as `VITE_CLOUDFLARE_PLAYBACK_URL`. The value must be an origin only, without a path, query or trailing route.
8. Keep `VITE_CLOUDFLARE_SUPABASE_FALLBACK=true` only during Preview while the existing Drive-link fallback is intentionally still available. When the Drive video files are made private to the service identity, set it to `false`; otherwise a fallback request to the old Supabase proxy will fail against private files.
9. Do not set Production Vercel variables or change Production Drive sharing until Preview playback and the complete acceptance checklist pass and the owner approves the cutover.

Example Worker secret commands (run locally in a trusted terminal, not in chat):
```sh
openssl rand -hex 32
npx wrangler secret put CLOUDFLARE_PROXY_SHARED_SECRET --config cloudflare/drive-proxy/wrangler.toml
npx wrangler secret put PLAYBACK_AUTH_CACHE_HMAC_SECRET --config cloudflare/drive-proxy/wrangler.toml
```
Paste secret values only into the trusted terminal/dashboard prompt. The same generated shared secret must be configured in Supabase Function secrets. Do not commit secrets or screenshots containing them.

## Security behavior

- The Worker accepts only `GET`, `HEAD` and preflight `OPTIONS` for `/v1/lectures/{lecture-uuid}`; query strings and arbitrary upstream URLs are rejected.
- The browser must provide its own Supabase bearer token. The Worker does not trust a user ID from the request.
- Every D1 cache miss goes through Supabase Auth and the existing authorization RPC, which decide session validity, profile, enrollment, lecture publication/release and source access. D1 hits reuse only a grant Supabase already approved, for at most 30 seconds.
- The JWT expiry claim is parsed only to prevent a cache entry from outliving the token; it is not treated as proof of token authenticity.
- The Worker and Supabase authorizer authenticate each other with a separate high-entropy shared secret. The Supabase service-role key remains inside Supabase only.
- The original Drive URL and file ID remain server-side; no Google OAuth credentials are used in the manual public-link workflow.
- Exact allowed web origins are enforced. Responses use private/no-store headers and do not use shared CDN caching.
- Only one valid byte range is accepted. Range, If-Range, 206 and 416 semantics are preserved. A student seeking or cancelling a request aborts the upstream fetch when the runtime propagates the request abort signal.
- Operational errors do not log JWTs, Drive IDs/URLs, Google credentials or shared secrets.
- This protects the Drive origin and enforces application access; it is not DRM. A student who is permitted to view media can still screen-record or capture the bytes delivered to their device.

## Validation checklist before any production cutover

- Worker syntax and helper unit tests pass in CI; the Supabase authorization function passes Deno type-check.
- A representative manually shared Drive video is fetched successfully by the Worker without exposing its Drive URL/file ID to the browser.
- Missing/invalid Origin, missing user token, wrong shared secret, expired/revoked login, non-enrolled user, unreleased lecture and arbitrary query/upstream URL are denied. Verify a D1 cache hit, cache expiry, D1 read/write failure fallback, and the maximum 30-second revocation window.
- An enrolled student with a released lecture can play the video.
- Browser and Android playback work. Test initial load, HEAD, sequential download, Range/206, If-Range, invalid Range/416, seek forward/backward, pause/resume and cancelled requests.
- Browser Network panel and application logs do not reveal a Drive URL/file ID, Google OAuth token, private key or shared secret.
- Google Drive public-download throttling, confirmation-page behavior, byte-range support and concurrent playback are measured under a realistic Preview load.
- The old Supabase fallback is deliberately disabled before removing public-link access from video files. PDF/resource permissions are left unchanged.
- Production remains untouched until the owner explicitly approves the cutover.

## Local checks

```sh
npm test --prefix cloudflare/drive-proxy
deno check supabase/functions/cloudflare-drive-authorize/index.ts
```
