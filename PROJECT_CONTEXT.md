## LATEST PROJECT UPDATE — Supabase egress and log-query optimization plan (2027-01-02)

### Why this investigation was opened
- Owner reviewed the Supabase usage meters and asked for the cause of elevated Functions egress and Log Query usage, followed by a phased optimization plan.
- Main Development Supabase project: `wjsudutyvsssfhrdqvbr` (Statistics Lover Dev, Seoul / `ap-northeast-2`, Free plan). Separate test project: `blzfvnhmcxknukonpzzk`.
- The owner intends to work through the proposed phases one by one. This entry is the plan and diagnostic handoff only; it does not mean any implementation has started.

### Usage evidence — keep the reporting windows distinct
- A Supabase usage screenshot showed approximately **6.013 GB total egress** against a 5 GB allowance and **94.777 GB Log Query** against 100 GB. The exact aggregation/billing window for those meter values was not established in the investigation; do not label them as a single-day total.
- A separate Jan 1 service breakdown screenshot showed approximately **5.435 GB Functions egress**, **55.046 MB PostgREST**, and **14.029 MB Auth** (about 5.504 GB across those displayed service totals). Functions are therefore the dominant egress source in that breakdown.
- Full-day Jan 1 UTC Edge Function log analysis identified the `lecture-recording-playback` function (ID `3a494dd4-d6f4-4e54-b989-fdbd417a1ec3`) as the major declared-response-size contributor:
  - 183 HTTP 206 `video/mp4` responses.
  - Summed response `Content-Length` headers: **5,976,430,118 bytes** (about 5.976 GB decimal / 5.566 GiB).
  - 119 responses were at least 48 MB; median declared length was about 48.82 MB; maximum about 49.24 MB.
  - These requests used the Google Drive lecture playback route identified by `driveLectureId=`. The observed logs contained one distinct query value, two authenticated users, six auth sessions, three client IPs, India country and DEL Cloudflare colo.
  - **Important measurement caveat:** this is the sum of response `Content-Length` headers, not a byte counter of successfully transferred network data. HTTP 206 and the declared response sizes make this a strong lead, but do not claim that all 5.976 GB was actually delivered or billed. The Supabase service chart separately showed about 5.435 GB Functions egress, and the figures must not be treated as identical.
- Other Jan 1 response categories in the same function-log analysis were much smaller: PDF responses about 5.45 MB (HTTP 200) plus 0.33 MB (HTTP 206), octet-stream about 4.77 MB, and small JSON/other responses.
- A separate short diagnostic window on Jan 2, 2027, 00:00–01:19 IST showed repeated classroom/content API activity: 8,909 API Gateway requests, 1,629 Auth events, 1,234 Edge Function requests and 542 Postgres events. Among the frequently called endpoints were `get_batch_delivery_actions`, `get_batch_live_classroom_access`, `live_classroom_recordings`, `lecture_delivery_sources`, `subjects` and `lectures`. These are request counts, not egress byte totals.
- In that short window, `livekit-token` had 985 successful calls, with about 129 KB of response-header bytes in the available function log summary. `lecture-recording-playback` also served five MP4 responses totalling about 148 MB by declared response length in that window. This indicates that repeated calls and large media responses are separate optimization opportunities.
- Log Query is a separate meter from Functions egress. The displayed 94.777 GB / 100 GB is log-query scan usage; it is not the same as log ingestion, application response traffic, or the 6.013 GB egress meter. Use narrow time windows and service/function filters in future diagnosis to avoid unnecessary log scans.

### Code-path findings recorded for the next implementation session
- `supabase/functions/lecture-recording-playback/index.ts` currently proxies Google Drive lecture video bytes through the Edge Function in `streamDrivePlayback(...)`. It forwards client Range/If-Range headers upstream, supports 200/206/416, and streams the upstream body back to the browser. This makes the Drive video proxy the first egress optimization target.
- The same function has separate private classroom-recording delivery paths. Temporary MP4 classroom recordings already use short-lived signed R2 URLs, while HLS manifests are rewritten with signed Supabase Storage segment URLs. Preserve this existing authorization and delivery behavior; do not confuse it with the Google Drive lecture proxy path.
- `src/features/courses/LecturePlayerPage.tsx` and `learningService.ts` load Drive lecture playback through the same-origin Service Worker route, which ultimately reaches `lecture-recording-playback?driveLectureId=...`.
- `src/features/courses/LearningPage.tsx` performs initial reads for delivery actions and live-classroom access and also polls both on a 15-second interval. This should be made conditional/adaptive rather than continuously polling every open Learning page.
- `src/features/courses/LiveClassroomPage.tsx` refreshes classroom state every 3 seconds while a room exists and every 15 seconds otherwise. `src/features/courses/liveClassroomService.ts` currently calls `supabase.auth.refreshSession()` before invoking `livekit-token`; review this to avoid unnecessary refresh calls without weakening token validation, session revocation or authorization.
- `supabase/functions/livekit-token/index.ts` performs multiple session, lecture, course and authorization reads even for status-oriented calls. Separate lightweight read-only classroom-state retrieval from token issuance, while preserving enrollment, staff role, assignment and session checks.
- `src/features/admin/DeliveryManagementPage.tsx` polls managed classroom recordings every 15 seconds for a selected live/hybrid lecture and refreshes R2 storage statistics every 60 seconds while the relevant admin view is active. Poll only while state is expected to change; pause hidden tabs and stop when terminal states are reached.
- Cumulative `pg_stat_statements` since its reset on Dec 16 showed frequent calls to `live_classroom_sessions`, `live_classroom_recordings`, `lecture_delivery_sources`, `get_batch_delivery_actions`, `get_batch_live_classroom_access` and `private.refresh_live_classroom_sessions()`. These are cumulative counters, not daily counts; do not infer current daily volume from them.

### Agreed phased optimization plan
Work through one phase at a time on a separate fix branch, with a baseline, focused implementation, regression tests and measured before/after comparison at each stage.

#### Phase 1 — Optimize Google Drive lecture-video delivery without moving storage
- **Storage decision from the owner (2027-01-02): Google Drive is the required and only storage provider for lecture videos.** Do not copy, migrate, upload or store lecture videos in R2, Cloudflare Stream, Supabase Storage or another paid video-storage service. R2/Stream storage and migration proposals are explicitly rejected for this scope.
- Keep Google Drive as the source of truth and retain the current server-side authorization lookup through `loadAuthorizedDriveSource`, including enrollment, content-release, batch-access and lecture checks. Do not make Drive files public or expose reusable credentials.
- Owner's intended workflow clarified (2027-01-02): Admin pastes a Google Drive recording link; Statistics Lover stores the source link privately in Supabase; the student watches the recording inside Statistics Lover; the original Drive URL must not be exposed in frontend code, page markup, browser-visible playback URLs or reusable client credentials. This is a core security requirement, not an optional preference.
- The current Supabase Edge Function proxy is therefore doing two jobs: enforcing server-side access and relaying the media bytes. It protects the source URL, but video bytes relayed through the function contribute to Supabase Functions egress. A direct browser redirect/embed to a private Drive playback URL is not an acceptable optimization if it exposes the source URL or bypasses the app's authorization controls.
- Preferred investigation: evaluate a Cloudflare Worker as a **streaming proxy only**, not as storage. Keep Google Drive as the video source of truth and Supabase as the private source-link store/authorization authority. The Worker would receive an authenticated playback request, obtain a narrowly scoped authorization decision/source from Supabase through a server-to-server path, fetch the Drive media and stream it to the student while keeping the original Drive URL and credentials server-side. No video object should be copied to R2, Cloudflare Stream or Supabase Storage.
- Before selecting this architecture, prove that the Worker can securely validate the student's current session/enrollment/released-content access, avoid exposing Drive URL or credentials, forward Range/If-Range and 206/416 responses correctly, support seek/pause/resume on browser and Android, handle cancellation and large streaming responses, and respect access revocation. Confirm Cloudflare plan limits, pricing and actual egress/transfer treatment; do not assume the Worker is free or that it eliminates all provider costs.
- If the Worker proxy is not secure, compatible or economically suitable, retain and optimize the existing protected Supabase proxy. Optimize Range forwarding, avoid duplicate/full-file requests and unnecessary preloads, and instrument actual streamed bytes/cancellations. Be explicit that relaying media through Supabase continues to count toward Functions egress.
- Preserve in-app playback, enrollment and release checks, seek, pause/resume, browser and Android compatibility, and access revocation. Keep the current Supabase proxy as the fallback until an alternative passes the complete acceptance suite.
- Leave PDFs and small learning resources on their existing protected Drive path; they are not the main egress target in the current evidence.
- The already-existing LiveKit temporary-recording/R2 workflow is a separate subsystem and is not changed by this Phase 1 decision. Do not expand R2 use; any proposal to change that existing workflow requires a separate explicit decision.
- Target for measurement: reduce Supabase Functions egress for the same Drive playback workload while keeping Drive as the only lecture-video storage. Do not promise a fixed percentage before a representative before/after test. No new paid storage provider or video-storage bill is acceptable for this phase.

#### Phase 2 — Reduce Learning page polling
- Avoid continuous polling when no upcoming/active classroom state can change.
- Use adaptive intervals by state (slow before class, faster only near/while active), pause while the page is hidden, refresh on visibility/focus/online return, deduplicate in-flight requests and use bounded backoff on errors.
- Evaluate combining delivery-actions and live-classroom-access reads into one authorized backend call only if it measurably reduces requests without making the response unnecessarily large.
- Consider Realtime only with proper filtering/authorization and a polling fallback; do not introduce a broad subscription that increases load.

#### Phase 3 — Separate LiveKit state checks from token issuance
- Add a minimal, securely authorized read-only classroom-state path; issue LiveKit tokens only on join/rejoin/reconnect when required.
- Review the forced `refreshSession()` call before every token invocation. Prefer the current valid session and refresh only when expiry requires it or after a controlled single 401 retry.
- Keep all existing user, enrollment, teacher/admin assignment, lecture and session authorization checks. Never bypass Supabase auth, shorten security checks merely to reduce requests, or allow a stale/revoked session to continue.

#### Phase 4 — Make Admin polling state-aware
- Poll recording rows only while recording is starting, active or processing; stop when ready/failed/deleted and refresh manually when appropriate.
- Make R2 inventory refresh initial/manual or much less frequent unless a specific active workflow requires it.
- Pause hidden views and deduplicate concurrent refreshes. Preserve Admin/Owner/content-manager permissions and teacher-mode restrictions.

#### Phase 5 — Review PostgREST, database and Auth request efficiency
- Treat PostgREST and Auth as lower priorities for egress because their displayed egress share was small compared with Functions.
- Reduce duplicate reads, select only required columns, use pagination and combine calls only where justified by call traces and payload size.
- Inspect query plans and add indexes only when query evidence demonstrates a need. Do not make speculative schema/index changes.
- Keep authorization and session semantics unchanged; validate changes against students, teachers, Admin and Owner roles.

#### Phase 6 — Logging, usage guardrails and verification
- Instrument media delivery with one bounded completion/cancellation record per request: route category, status, requested Range, response Content-Range, bytes observed by the server-side stream counter, duration and completion/cancellation state. Do not log tokens, signed URLs, Drive IDs, personal data or per-chunk events.
- Treat server-observed streamed bytes as a better measure than `Content-Length`, while noting that server-side bytes enqueued still cannot prove every byte reached the user's device.
- Keep Log Explorer investigations narrow (time range + function/service + status); avoid repeatedly scanning broad historical windows.
- Monitor Functions egress, PostgREST/Auth egress, log ingestion, Log Query, function request counts, video startup/seek reliability and errors in equivalent test windows. Internal alert bands such as 50/70/85/95% are proposed operational warnings, not Supabase billing thresholds.
- Compare equivalent workloads and time windows before/after each phase. Test browser and Android playback, seek/range requests, pause/resume, signed-link expiry, authorization denial, batch release/access, revoked sessions, class join/reconnect, recording lifecycle, admin workflows and multiple/hidden tabs. Run migration validation, TypeScript, unit tests, lint and production build for each code change.

### Branching, scope and current state
- Proposed implementation branch: `fix/supabase-egress-optimization`, created from the latest `develop` head at the time Phase 1 begins. **The branch has not been created yet.**
- No application code, database migration, Supabase Edge Function, storage object, R2 object, deployment or Production configuration was changed as part of this diagnostic/planning work.
- No phase is complete. Start with Phase 1 only, verify it, then proceed sequentially. Record each phase's implementation, tests, measurements, deployment status and remaining risks in this file before moving to the next phase.
- Production remains untouched; any Production release requires separate explicit owner approval.

---

## Viewer refinement handoff — January 1, 2027: continuous PDF scrolling, no watermark, 100% default zoom

- User tested Ad test 9 -> Paper in the Cloudflare Worker preview and provided a mobile screenshot. The in-app route/PDF canvas viewer was working, but the viewer had a diagonal watermark and only showed one page at a time with Previous/Next controls.
- Updated `src/features/courses/ResourceViewerPage.tsx`:
  - Removed the diagonal Statistics Lover watermark overlay entirely.
  - Kept initial scale at `1` (100%).
  - Replaced Previous/Next one-page navigation with a single continuous vertical document containing every page in order.
  - Added per-page canvas components, using `IntersectionObserver` with a 1000px root margin to render pages near the viewport as the student scrolls. Far-away canvases are cleared and re-rendered when they approach the viewport again to control memory use on longer PDFs.
  - Retained the existing zoom +/- controls, protected same-origin PDF.js request, server-side download permission check, and optional Download button only when instructor permission is true.
  - Removed the custom context-menu blocker; it did not prevent OS screenshots and could interfere with browser usage.
- Updated `src/styles/resources.css`:
  - Removed watermark styling.
  - Changed the document area to a vertical page stack with natural document/body scrolling (not an internal single-page viewport).
  - Added responsive page placeholders, page labels and error styling.
- Screenshot boundary: ordinary mobile/desktop websites cannot reliably prevent operating-system screenshots or screen recording. The user explicitly asked to remove the watermark, so it has been removed. Do not claim screenshot capture is prevented.
- GitHub Quality #1453 (run ID `53178080295`) PASSED: migration validation, TypeScript, 33 tests, ESLint and production build.
- Latest branch commit: `0feb90ad173af12853454049aea37260a4161c6e`.
- PR #99 remains OPEN / DRAFT / UNMERGED.
- No database or Edge Function change was required for this viewer-only refinement. Development backend stays at `lecture-recording-playback` v13 and `livekit-recording` v21.
- Frontend changes are committed on the feature branch. Cloudflare Worker deployment was not verified from this session; after the branch build updates, reload the Cloudflare preview and test Paper on mobile.

### Acceptance checks
1. Open Ad test 9 -> Paper: viewer remains inside Statistics Lover; no diagonal watermark.
2. Zoom label starts at 100%.
3. Scroll down past page 1 and verify pages 2-4 appear continuously without tapping Next.
4. Scroll back up and confirm earlier pages remain readable.
5. Zoom in/out and confirm every page rerenders at the chosen scale.
6. With Paper download permission false, no Download action is visible and server rejects download=1. If enabled by an instructor, the explicit Download button is available.
## Latest handoff update — January 1, 2027: protected in-app Drive resource viewer, opt-in downloads, and live R2 usage

### User request
- User showed the PDF preview opening in a separate browser tab with browser PDF toolbar controls. Requested study materials open only within the Statistics Lover site, without ordinary screenshot/download controls.
- Asked for an explicit checkbox in the resource editor to grant a student download permission.
- Also asked for current/live storage usage of the R2 bucket in the Temporary class recordings card.

### In-app protected resource viewer
- Updated src/features/courses/LearningPage.tsx: Google Drive resources now navigate to the internal /learn/:batchId/resource/:resourceId route instead of rendering a raw protected URL with target blank.
- Added src/features/courses/ResourceViewerPage.tsx using the existing installed pdfjs-dist package. PDFs are rendered into an in-app canvas with page/zoom controls. No native browser PDF viewer, iframe/embed, print control, or default download control is used.
- Canvas viewer includes a subtle Statistics Lover enrolled-learning watermark and disables the normal right-click context menu.
- The viewer reuses the resource record loaded by the Learning page when its action URL is the canonical same-origin /__sl-drive-playback/resource/<uuid> route. Direct deep links perform the normal released-resource/batch-access lookup.
- Route is protected by RequireAuth; browser history Back returns to the Learning page history entry and preserves the previously saved course scroll position.
- Important limitation: a normal website cannot reliably prevent OS-level screenshots or screen recording, nor stop a determined authorized user from extracting bytes through developer tools. The in-app viewer removes ordinary browser PDF toolbar/download/print options, provides a watermark, and the server now rejects an explicit download request unless permission is enabled. Do not claim screenshot capture is impossible.

### Download permission checkbox and backend enforcement
- Development migration: 20270101132000_learning_resource_download_permissions.sql applied successfully.
- Added public.learning_resource_sources.downloadable boolean NOT NULL DEFAULT false. Existing resources (including Ad test 9 -> Paper) and new resources default to false.
- Added public.get_batch_learning_resource_download_flags(uuid), which returns only resource IDs and download flags for currently published/released resources in a batch the signed-in user is authorized to access. Execute is granted to authenticated users, not anon. It returns no source URLs.
- src/features/admin/resourceAdminService.ts reads and saves the permission.
- src/features/admin/ResourceManagementPage.tsx adds Allow students to download this file checkbox for Google Drive resources only. It is unchecked for new resources; switching provider to External clears it.
- src/features/courses/learningService.ts loads the student permission flags in parallel with the released resource list.
- src/features/courses/ResourceViewerPage.tsx only renders the optional Download button when the server-loaded permission flag is true. It targets the same-origin service-worker route with ?download=1; ordinary preview has no download control.
- Updated public/sw.js (static cache v19) to add the viewer-only marker header for resource requests and forward download=1 to the Edge Function.
- Updated supabase/functions/lecture-recording-playback/index.ts:
  - Requires the resource viewer marker header for the protected resource stream route, preventing direct address-bar opening of the internal proxy URL.
  - Re-validates the resource via the existing get_authorized_drive_source path (enrollment, content release, batch access).
  - Looks up learning_resource_sources.downloadable on the server. download=1 returns 403 unless that flag is true.
  - When download is allowed, only the explicit download request gets Content-Disposition: attachment; ordinary in-app viewer requests remain inline.
  - Keeps original Google Drive URLs server-side and preserves no-store and Range support.
  - After the first authorized byte sniff, persists detected mime_type and upstream filename when absent, ensuring later PDF range requests are consistently served as application/pdf.
- Existing Ad test 9 resource record Paper was queried in Development: downloadable=false, mime_type=null, file_name=null. It remains view-only. First successful in-app PDF request should persist detected metadata.
- Development Edge Function lecture-recording-playback: v13 ACTIVE. Active source re-fetched and verified viewer marker, server-side download permission check, inline/attachment mode, and MIME metadata enrichment.

### Live R2 bucket usage
- Added storageStats action to supabase/functions/livekit-recording/index.ts.
- It checks user_roles and permits content_manager, admin, and owner only, then paginates ListObjectsV2Command over the configured R2 bucket and returns actual object count, total bytes and checked timestamp. It does not expose credentials or object names.
- Added getLiveClassroomR2StorageStats() to src/features/admin/liveClassroomRecordingAdminService.ts.
- The Temporary class recordings card in src/features/admin/DeliveryManagementPage.tsx displays live bucket usage, object count and last-updated time, with a manual refresh button and an automatic 60-second refresh while the admin section is active. This reports the entire configured bucket inventory, not only rows in the selected lecture.
- Development Edge Function livekit-recording: v21 ACTIVE. Active source re-fetched and verified paginated list command and admin/content-manager role gate. Actual bucket listing result awaits first use of the UI because the available tool cannot invoke an authenticated user action directly.

### Verification and rollout
- GitHub Quality #1449 (run ID 53176715705) PASSED: Supabase migration version validation, TypeScript, 33 unit tests, ESLint and production build.
- Latest feature branch commit before this context update: 0638e3bf20a93c32f34c66c72306fe4b7b9c1a6b.
- PR #99 remains OPEN / DRAFT / UNMERGED.
- Development database migration applied; lecture-recording-playback v13 ACTIVE; livekit-recording v21 ACTIVE.
- Production DB, Edge Functions and R2 objects were not changed or deleted.
- Frontend changes are on the feature branch and require the connected Cloudflare preview/build to pick up the new React app and Service Worker. This session did not verify a fresh Cloudflare deployment. The backend is already deployed to Development.

### Acceptance tests after Cloudflare branch rebuild
1. Open Ad test 9 -> Paper. It should remain within the Statistics Lover page, display the PDF canvas viewer with page/zoom controls, and show no browser PDF toolbar/ordinary download/print control.
2. Since Paper currently has downloadable=false, there must be no Download button. Try the protected ?download=1 path only in a controlled test; backend should reject it with 403.
3. In admin -> Study Material & Resources, edit Paper and tick Allow students to download this file; save. After the Learning page is refreshed, the in-app viewer should show Download. The download should work only because the saved flag is true.
4. Confirm the first PDF request persists detected MIME and filename. Subsequent PDF range requests should report application/pdf.
5. In admin -> Delivery -> select a live/hybrid lecture. Verify R2 bucket usage and object count display; click Refresh storage and check timestamp changes. If it fails, inspect the livekit-recording storageStats action logs for ListObjects permission.
6. Remember: browser OS screenshot capture cannot be reliably blocked. The watermark and removal of standard viewer controls are deterrents, not a guarantee against capture.
## Follow-up handoff — January 1, 2027: Drive resource MIME sanitizer lint correction and Development v12

- The first Quality attempt for the Ad test 9 Paper MIME-detection patch found one ESLint `no-control-regex` violation in the filename sanitizer. TypeScript and tests had passed; lint failed before build.
- Replaced the control-character regular expression with a character-code filter, preserving filename sanitization semantics.
- Corrected branch commit: `dbb55ba0580c6b1c8eccb7b2f17c95b0a7ae8c6c`.
- GitHub Quality #1425 (run ID `53172156248`) PASSED migration validation, TypeScript, 33 unit tests, ESLint and production build.
- Redeployed the exact corrected `supabase/functions/lecture-recording-playback/index.ts` to Development project `wjsudutyvsssfhrdqvbr`: **v12 ACTIVE**. Re-fetched active function source and verified MIME sniffing, 1 KiB stream peek, safe inline PDF handling, and corrected sanitizer are active.
- Production remains untouched. No frontend/Cloudflare deployment is needed. Final user acceptance is pending re-opening Ad test 9 → Paper; verify a PDF response logs as `application/pdf` instead of `application/octet-stream`.

## Latest handoff update — January 1, 2027: Ad test 9 “Paper” Google Drive study material opens as a download

### User report and evidence
- User attached a mobile screen recording showing the published lecture resource `Paper` under `Ad test 9`. Tapping `Open material` caused Android Chrome to show `Downloading file…`, briefly left a blank tab/page, then returned to the Learning page.
- Development DB query found the exact resource:
  - Lecture: `Ad test 9`
  - Resource title: `Paper`
  - Scope: `lecture`; kind: `study_material`; status: `published`
  - Provider: `google_drive`
  - A valid Drive file URL is stored in the protected source record.
  - `file_name` and `mime_type` are blank; size is not supplied.
- Supabase Development logs for this exact resource ID show repeated `GET 200` responses from `lecture-recording-playback?driveResourceId=…` on Android Chrome / desktop Chrome. Response `content-type` was `application/octet-stream`, not a viewable document MIME type. The protected route itself is reachable and returning bytes; generic binary content type caused Chrome to download instead of preview.

### Fix
- Updated `supabase/functions/lecture-recording-playback/index.ts`:
  - Added Drive response filename parsing for `Content-Disposition` (including UTF-8 filename form).
  - Added a bounded 1 KiB stream peek that preserves the original response stream and does not buffer the entire file.
  - Added signature detection for PDF, PNG, JPEG, GIF, WebP, MP4, MP3, OGG, FLAC and WAV.
  - When Drive returns `application/octet-stream`, the relay now assigns a detected safe MIME type and appropriate filename extension. A PDF is delivered as `application/pdf` with `Content-Disposition: inline`, allowing Android/desktop browser PDF preview instead of automatic download.
  - Keeps inline rendering limited to safe browser-preview types (PDF, text/plain, image, audio, video). Unknown binaries and active-content formats remain attachments; HTML is still rejected as a preview page, avoiding serving untrusted HTML from the app's origin.
  - Range handling, status codes, content length/range, no-store, authentication, and the `get_authorized_drive_source` resource permission check remain unchanged. The original Drive URL and file ID are still not exposed to the browser.
- No source record, Drive URL, or sharing permissions were changed.

### Development deployment and verification
- Supabase Development project: `wjsudutyvsssfhrdqvbr`.
- Deployed `lecture-recording-playback` from the feature branch as **v11 ACTIVE**. Re-fetched active function source and confirmed MIME sniffing, body peek, inline PDF handling and resource route implementation are present.
- Production Edge Function was not changed.
- No Cloudflare frontend deployment is required for this backend-only response header fix; existing protected Service Worker resource URL continues to work.
- Latest Edge Function source commit: `ce2c3b8a3da4805fe30b4eb38c2d49400b7209f6`.

### Acceptance test
1. Refresh the Learning page (to make sure the current app session is active).
2. Open Ad test 9 → Lecture resources → Paper → Open material.
3. The file should open in the browser's PDF/document viewer rather than show a download notification.
4. Check Supabase Development function logs for the exact `driveResourceId` route. A PDF should now report `content-type: application/pdf` and HTTP 200/206.
5. If the detected upstream file is not a PDF (e.g. a native Google Docs/Sheets/Slides object or unsupported archive), the browser may still download it. The relay deliberately avoids rendering active HTML or unsafe Office content inside the Statistics Lover origin; native Google Workspace preview/export would require the appropriate Drive API integration.
## Latest handoff update — January 1, 2027: temporary R2 delete / force delete and lecture editor defaults

### Temporary class recordings UI
- In `src/features/admin/DeliveryManagementPage.tsx`, the Temporary class recordings card now shows the existing `Download MP4` action plus one `Delete` action for each ready, non-deleted MP4.
- Removed the long LiveKit/R2/Drive explanatory paragraph from this card.
- If a valid saved Google Drive Watch link exists for the selected lecture, Delete directly invokes the normal guarded delete action. The backend independently verifies the saved provider and Drive file URL before deleting the R2 object.
- If no saved valid Google Drive link exists, Delete does not delete immediately. It shows an inline confirmation panel with two explicit choices:
  1. `Provide Drive link` scrolls/focuses the Watch recording source input so staff can paste and save the link.
  2. `Force delete` asks for a second destructive confirmation and invokes the separate `forceDeleteTemporary` backend action.
- Cancel closes the inline panel.
- Existing behavior is retained: saving a valid Google Drive Watch source automatically iterates through all ready temporary R2 copies for that lecture and deletes them. Any deletion failures remain visible in the success notice so staff can retry.
- The source input remains in its protected source editor; no Drive URLs are exposed to students by this change.

### Force-delete backend guard
- `supabase/functions/livekit-recording/index.ts` now accepts `forceDeleteTemporary` in addition to the existing `deleteTemporary`.
- Both operations pass the same authentication, lecture scope, `canManageLecture` assignment/admin authorization, ready-status, and file-path checks.
- Normal `deleteTemporary` still requires an existing saved `google_drive` Watch source with a `https://drive.google.com/file/d/` reference.
- `forceDeleteTemporary` bypasses only that Drive-link prerequisite; it does not bypass authentication, lecture assignment, or ready-recording checks.
- Both actions are idempotent for an already-deleted row. The R2 object is removed and `temporary_deleted_at` is set.
- Development Supabase project `wjsudutyvsssfhrdqvbr`: `livekit-recording` deployed as v20 ACTIVE. Re-fetched deployed source and verified force action listed, normal Drive prerequisite retained, lecture authorization retained, and ready-file gate retained.
- Production Edge Function was not changed.

### Delivery workspace cleanup
- Removed the selected-lecture note: “Links stay in the protected source table…”
- Removed the entire `Private video storage / Upload lecture video` card from `DeliveryManagementPage.tsx`.
- Also removed that page's upload/remove handlers, upload state, and unnecessary private-video-asset lookup when selecting a lecture. The shared byte-formatting helper remains imported for temporary R2 file size display.
- This is a UI/workspace removal only; existing private Storage objects and their database asset records were not deleted.

### New lecture defaults
- In `src/features/admin/ContentManagementPage.tsx`, the `newLecture()` form defaults are now:
  - Delivery mode: `hybrid`
  - Duration: `60` minutes
- Existing lectures and edit forms retain their saved values; only newly created lectures get the defaults.

### Verification and rollout
- GitHub Quality #1421 (run ID `53169243663`) PASSED:
  - Supabase migration-version validation
  - TypeScript
  - 33 unit tests
  - ESLint
  - Production build
- Application changes are on `feature/integrated-live-classroom-attendance`; PR #99 remains OPEN / DRAFT / UNMERGED.
- Latest app commit before this documentation update: `b5e0b3d772ff63b88972c79f711965ee9684170d`.
- Development Edge Function is v20 ACTIVE. No database schema migration was needed.
- No Production deployment, Production function change, or R2 asset deletion was performed as part of this implementation.
- A new Cloudflare frontend build is needed to verify the admin UI on the user's device. The Development Edge Function action is already deployed.

### Acceptance checks after Cloudflare rebuild
1. Select a Hybrid/Live lecture with a ready temporary MP4 and no saved Drive link. Tap Delete; confirm the inline prompt offers Provide Drive link and Force delete.
2. Choose Provide Drive link, paste the Google Drive file URL in Watch recording, save. Verify the existing automatic cleanup marks the temporary MP4 as deleted from R2 and the card displays the deleted state.
3. On another test recording without a Drive link, choose Force delete and confirm. Verify R2 object deletion and `temporary_deleted_at` update; confirm the action is rejected for a non-ready recording or unauthorized user.
4. Verify the long LiveKit explanation and Selected lecture security note are gone and the Private video storage card is absent.
5. Create a new lecture and verify Hybrid / 60 minutes are preselected. Open an existing lecture and verify its delivery mode/duration remain unchanged.
## Latest handoff update — January 1, 2027: Drive fullscreen exit before playback + keyboard parity

### User-reported problems and evidence
- User showed screenshots of the protected Drive lecture player in its loading state. When the student exited fullscreen before the first `playing` event, the app stayed on the inline Class recording / loading surface instead of returning to the Learning page. Once playback had started, exit correctly returned to the course.
- User also reported that keyboard shortcuts worked on the local/R2 saved recording player but did nothing on the Drive lecture player.

### Fix 1 — Return to course even before playback starts
- In `src/features/courses/LecturePlayerPage.tsx`, removed the `playbackStartedRef` condition from both standard Fullscreen API exit and WebKit `webkitendfullscreen` handlers.
- The exit rule is now: once the browser has confirmed native fullscreen entry (`nativeFullscreenEnteredRef` true), exiting that native fullscreen session navigates back to the prior Learning history entry exactly once, regardless of whether the media has started or is still buffering.
- Fullscreen entry is still distinguished from failure: a rejected request never sets the entered flag; the player simply releases its launch surface and remains usable inline. The duplicate-exit guard remains.
- Supports both document `fullscreenchange` and native iOS/WebKit `webkitbeginfullscreen` / `webkitendfullscreen` events. Initial active state is also synchronized after listeners attach.

### Fix 2 — Keyboard controls parity
- Added the local recording player's shortcuts to `LecturePlayerPage`:
  - Space / K: play or pause.
  - Left / Right: seek 5 seconds.
  - J / L: seek 10 seconds.
  - Up / Down: increase/decrease volume in 5% steps.
  - M: mute/unmute.
  - F: enter/exit native fullscreen; includes WebKit `webkitExitFullscreen()` support.
- The handler ignores editable controls, buttons, modifier-key combinations and contenteditable elements so normal form/button interactions aren't intercepted.

### Verification and rollout
- GitHub Quality #1399 (run ID `53153739134`) PASSED:
  - Supabase migration-version validation
  - TypeScript
  - 33 unit tests
  - ESLint
  - Production build
- Latest app commit: `19d6f2a257050e778b99310d175cd1180617a92c`.
- PR #99 remains OPEN / DRAFT / UNMERGED.
- No Supabase/Edge Function/R2/Production changes were made.
- A new Cloudflare frontend deployment is required for the user to verify both fixes on Android. This session did not deploy Cloudflare; do not claim the fixes are live yet.

### Acceptance after Cloudflare rebuild
1. Open a protected Google Drive lecture and tap Watch once.
2. While the video is still loading/buffering in native fullscreen, exit fullscreen. The app must return to the same Learning page entry and restore its prior scroll position.
3. Repeat after playback begins. Behavior should be identical.
4. On laptop Drive player, test Space/K, Left/Right, J/L, Up/Down, M and F (including F exit).
5. Test native fullscreen exit on Android WebKit/Chrome; no duplicate navigation should occur.
## Latest handoff update — January 1, 2027: restore Drive player parity with the working local/R2 fullscreen flow

### User report / root cause
- User confirmed the saved local/R2 recording player now behaves correctly, but Google Drive lecture recordings were behaving differently and asked for parity.
- Traced the regression to the provider-specific navigation refactor: `openLectureVideo` had accidentally stopped passing `enterNativeFullscreen: true` in its router state. The R2 `openClassRecording` path still passed the flag. As a result, `LecturePlayerPage` computed `shouldEnterFullscreen = false`, so it did not run the same one-tap native fullscreen launch as the R2 player.
- During that same refactor, the Drive URL setup was still sequential after the lecture context RPC, increasing the time the video sat without a source.

### Fixes
- Corrected `src/features/courses/LearningPage.tsx`:
  - R2 saved recording navigation continues to pass `enterNativeFullscreen: true`, with no Drive-only provider field.
  - Google Drive and private uploaded video navigation now pass `enterNativeFullscreen: true` plus `watchProvider` (`google_drive` or `supabase_storage`) to the lecture player.
- Updated `src/features/courses/LecturePlayerPage.tsx`:
  - Reads the provider-specific route intent so Drive/private video gets the exact same one-tap native fullscreen launch as R2.
  - Starts `loadStudentLecturePlayerContext` and the appropriate secure playback URL preparation concurrently (`Promise.all`) instead of waiting for the access-context RPC before initializing the protected Drive Service Worker route.
  - Source is attached only after the lecture access context validates the selected watch action. The source remains the same-origin `/__sl-drive-playback/lecture/<id>` relay; no Google Drive URL is exposed.
  - If the route is opened directly without Watch navigation state, the existing secure playback URL fallback is preserved.
  - When playback actually starts, the launch surface is released just as it is for the local recording player.
  - On lookup errors, the launch state is cleared so the error UI is not hidden.
- The fullscreen exit / browser fallback behavior and per-history-entry return position are preserved. No changes to local/R2 fullscreen logic or protected Drive backend/security checks.

### Verification and rollout
- GitHub Quality #1394 (run ID `53151293496`) PASSED: Supabase migration-version validation, TypeScript, 33 unit tests, ESLint, production build.
- Latest app commit: `f6c62cf3f777c631d3adcf767c6842f8cbf3afa5`.
- PR #99 remains OPEN / DRAFT / UNMERGED.
- No Supabase/Edge Function/R2/Production changes.
- Fresh Cloudflare frontend deployment is required to test the parity fix on Android; this session did not deploy the Cloudflare Worker.

### Acceptance
1. Tap a local/R2 Watch recording and confirm the already-working flow is unchanged.
2. Tap a Google Drive Watch recording once. It should now pass the fullscreen launch flag and request native fullscreen the same way as local/R2.
3. Confirm Drive media source initialization starts in parallel with the lecture-context check, then attaches only after server-side student access is confirmed.
4. Play for at least 30 seconds, exit native fullscreen, and confirm return to the same Learning page position.
5. Repeat for a private uploaded lecture. Production remains untouched.
## Latest handoff update — January 1, 2027: suppress old player layout flash during one-tap fullscreen handoff

### Evidence from user screen recording
- Reviewed uploaded `1000384527.mp4` (14.33 seconds, 1906x944). It showed the Learning page remaining visible during the first transition, a native fullscreen/loading attempt, a brief intermediate inline "Class recording" page with a black video/loading spinner, then a return to the Learning page. The visible issue is a flash of the normal inline player/page chrome while the browser is negotiating native fullscreen and the protected media source is still initializing.
- This is not a stale CSS stylesheet alone: both the saved R2 route and protected Drive/local lecture route mounted their normal page layout immediately, while their video element attempted native fullscreen from a new route and waited for an asynchronous protected media URL.

### Shared launch-state fix
- Removed obsolete `src/features/courses/playerFullscreen.ts` global pending-gesture singleton. The fullscreen intent is now carried explicitly in router navigation state, avoiding shared module state that could be consumed by the wrong route or stale after an interrupted navigation.
- `LearningPage.tsx` passes `enterNativeFullscreen: true` in route state for both:
  - saved R2 recording navigation to `/recording/:recordingId`;
  - Drive/private lecture video navigation to `/learn/:batchId/lecture/:lectureId`.
- Both destination components read the route intent synchronously on initial render and set an explicit `fullscreenLaunchPending` state.
- While native fullscreen is being requested, normal page chrome is hidden immediately:
  - `RecordingPlayerPage`: header, ambient background, status/footer and custom overlay are hidden; the video stage fills the screen over a black launch surface with a centered loading message.
  - `LecturePlayerPage`: toolbar, lecture heading and metadata are hidden; the protected video stage fills the viewport over a black launch surface.
- The launch surface is released only when native fullscreen is confirmed (standard Fullscreen API or WebKit begin-fullscreen event) or the browser rejects/does not support the request. If fullscreen is rejected, the responsive inline player remains usable. WebKit gets a bounded 2.2-second fallback to avoid leaving the page hidden if no fullscreen event arrives.
- This removes the flash of the old inline layout without using an arbitrary fixed-duration fade or exposing protected sources.

### Avoid false navigation on source initialization
- Added a playback-started guard to both players. If the browser exits fullscreen during initial source attachment before playback has begun, the app no longer mistakes this setup exit for the student pressing Back and immediately navigates to the course.
- After playback has actually started, an intentional native fullscreen exit still returns to the previous Learning history entry and restores its saved scroll position.
- Added an initial fullscreen-state synchronization after event listeners register for the R2 player, covering a WebKit begin-fullscreen event that may arrive before React's effect subscribes.

### Quality and rollout
- Latest application commit: `6cd3f2a72a310b71a6d80c8bfdf9151d2e64a8d2`.
- GitHub Quality #1386 (run ID `53149352080`) PASSED: Supabase migration-version validation, TypeScript, 33 unit tests, ESLint and production build.
- PR #99 remains OPEN / DRAFT / UNMERGED. No database, Edge Function, R2 or Production changes were made.
- A fresh Cloudflare frontend build is required to confirm the transition on the user's Android phone. This session did not deploy Cloudflare; do not claim that the fix is already live.

### Acceptance test after latest Cloudflare rebuild
1. On the Learning page, tap a saved R2 `Watch recording` button once. The intermediate page header/player layout should not flash; only the fullscreen video launch surface should be visible until native fullscreen takes over.
2. Repeat on a Google Drive watch link and a private uploaded lecture video. All use the same route-state transition.
3. Confirm successful playback, then exit native fullscreen after playback has started. It should return to the same Learning page and scroll position.
4. In a browser that denies programmatic fullscreen, the launch surface should give way to the redesigned inline player after the fullscreen request fails or the bounded WebKit fallback expires; playback must remain available.
## Latest handoff update — January 1, 2027: one-tap native fullscreen for protected Google Drive lecture videos

### Requested parity with saved R2 class recordings
- User asked to apply the exact one-tap fullscreen and return-to-same-course-position behavior to protected Google Drive videos, not only R2 class recordings.
- LearningPage now preloads both RecordingPlayerPage and LecturePlayerPage route modules before the student taps Watch.
- All student lecture-video navigation links that point to the dedicated lecture player now use openLectureVideo(event, lectureId): private uploaded video and Google Drive Watch links for both Hybrid and recorded lectures.
- openLectureVideo handles a normal primary click, arms the shared native-video fullscreen gesture, and synchronously navigates with flushSync to /learn/<batchId>/lecture/<lectureId>, storing the previous Learning pathname/search in route state.
- Shared gesture helper in src/features/courses/playerFullscreen.ts is now provider-neutral:
  - armNativeVideoFullscreenFromGesture()
  - consumeNativeVideoFullscreenGesture()
  Existing recording-page function names remain as aliases so R2 saved recordings keep the same behavior.

### Protected Drive player lifecycle
- LecturePlayerPage now renders and attaches its HTML5 video element immediately, while secure player context / service-worker stream initialization is still loading. This allows the real video element to receive the original Watch click's fullscreen request without waiting for the asynchronous student authorization and protected stream URL.
- The video src is still attached only after loadStudentLecturePlayerContext and loadStudentDriveRecordingPlayback complete. No Drive file ID/source URL is exposed, and the authenticated same-origin Service Worker / Edge Function path is unchanged.
- The video ref consumes the one-time gesture and invokes video.requestFullscreen() or WebKit webkitEnterFullscreen() directly. Native controls remain enabled; rejected fullscreen falls back to the protected inline player.
- Standard fullscreenchange plus WebKit begin/end video fullscreen events are observed. The initial fullscreen state is synchronized after listeners are attached to account for mobile WebKit event timing.
- On native video fullscreen exit, LecturePlayerPage navigates back through browser history to the previous Learning page entry. Its inline Back to course button uses the same history-aware handler. PageReturnRestoration continues to restore the exact history-entry scroll position once the asynchronously loaded Learning page reaches the saved document height.

### Verification / rollout
- GitHub Quality #1379 (run ID 53147037567) PASSED: Supabase migration version validation, TypeScript, 33 unit tests, ESLint and production build.
- Latest app feature branch commit: b9c638a0f01485e80fad6afcb59697522b3d51a3.
- PR #99 remains OPEN / DRAFT / UNMERGED. No Supabase migration, Edge Function, R2, or Production changes were made for this frontend-only parity fix.
- A fresh Cloudflare frontend build is required for Android/mobile browser acceptance. This session did not deploy the Cloudflare Worker; do not claim the change is live yet.

### Acceptance check after Cloudflare rebuild
1. From the Learning page, tap a Google Drive Watch recording button exactly once.
2. The route should mount the video synchronously and enter native video fullscreen directly (same behavior as saved R2 recording), without showing the intermediate inline player first.
3. Wait for the protected same-origin stream to load and autoplay. Confirm the browser-native timeline and controls work.
4. Exit native fullscreen using its Back/close control. The app should navigate back to the same Learning page history entry and restore the exact lecture list / Watch recording card position.
5. Repeat for a private uploaded lecture video. If a target mobile browser refuses requestFullscreen() on a video element with its source attached asynchronously, it should remain in the protected inline player; capture that browser/device behavior before deciding on any platform-specific fallback.

## Latest handoff update — January 1, 2027: enter native video fullscreen on Watch and return to the same Learning page position

### User's observed flow
- User shared four mobile screenshots. Existing Watch tap requested fullscreen on `document.documentElement`, which showed the entire recording route in portrait (screenshot 1). A second tap/double tap on the video entered the browser's native video fullscreen (screenshot 2), which is the desired initial screen.
- Exiting native fullscreen returned to the Learning page, but scroll/history restoration could land at a different lecture-list position (screenshot 3 rather than desired screenshot 4). The standalone RecordingPlayerPage also had a hard-coded Dashboard back link.

### Native fullscreen on the original Watch gesture
- Updated `src/features/courses/playerFullscreen.ts` with `armRecordingVideoFullscreenFromGesture()` / `consumeRecordingVideoFullscreenGesture()`. The R2 Watch click now arms a one-time native-video fullscreen request instead of requesting fullscreen on the document root.
- `src/features/courses/LearningPage.tsx` preloads `RecordingPlayerPage` when the Learning page module loads. On the R2 class recording Watch link, it handles a normal left click, calls the arm helper, and uses `flushSync(() => navigate('/recording/<id>', ...))` so the destination component and its real `<video>` element mount synchronously while the click's transient browser activation is still available.
- `RecordingPlayerPage.tsx` consumes the one-time request in the video ref callback, enables native video controls, and calls `video.requestFullscreen()` (or WebKit `webkitEnterFullscreen()`) directly on the video element. This targets the browser-native video fullscreen UI rather than the whole-page portrait fullscreen used before. If the browser rejects the request, native controls are switched off again and the redesigned inline player remains usable; no original Drive URL or auth/security path changes.
- Standard `fullscreenchange` and WebKit `webkitbeginfullscreen` / `webkitendfullscreen` events are tracked. Native fullscreen exit calls the back-navigation handler, which pops the recording route and returns to the prior Learning page history entry. The inline fallback's **Back to course** button uses the same history-aware navigation, with the saved return route as a fallback.
- Native controls are enabled in React state as well as on the DOM element, so a state update after fullscreen entry does not remove the browser controls.

### Correct course-list return position
- Added history-entry keyed scroll storage to `PageReturnRestoration` in `src/App.tsx`, using `location.key` rather than one global route scroll record. The old single global record was overwritten by the recording route and could lose the Learning page's scroll position.
- Browser `history.scrollRestoration` is set to manual for SPA navigation; each history entry's X/Y is saved in sessionStorage on scroll and pagehide, restored when returning to that exact entry.
- The restoration waits until the page's document height is sufficient for the saved Y position, using ResizeObserver and animation-frame checks, since LearningPage loads its lecture list asynchronously. A 10-second fallback restores to the maximum available position if the target remains unreachable.
- This is intended to put the student back at the same course/batch lecture cards (including the Watch recording buttons) after exiting fullscreen.

### Verification
- GitHub Quality #1372 (run ID `53144892112`) PASSED:
  - Supabase migration version validation
  - TypeScript
  - 33 unit tests
  - ESLint
  - Production build
- Latest app branch commit: `39a599383d9f97e66f153e7af0b818f588fb0693`.
- PR #99 remains OPEN / DRAFT / UNMERGED. No Supabase backend, R2, or Production changes were made in this UI/navigation task.
- A fresh Cloudflare frontend deployment is required to verify the native video fullscreen gesture and return-scroll behavior on the user's Android phone. No Cloudflare deploy was performed from this session.

### Acceptance test after Cloudflare rebuild
1. Open the same batch page and scroll to the lecture list showing Ad test 8/9 Watch recording.
2. Tap Watch recording once. It should open the browser's native video fullscreen directly without the intermediate portrait page/double tap.
3. Wait for the saved R2 MP4/HLS recording to load and start; verify native fullscreen controls work.
4. Press the native fullscreen Back/close control or Android Back once. It should exit playback and return to the same Learning page entry and saved lecture-list scroll position.
5. If the browser blocks fullscreen on a source-less video element during the click commit, it should gracefully show the responsive inline player rather than break playback/navigation. Record this browser-specific behavior before considering the flow universally supported.
## Latest handoff update — January 1, 2027: responsive saved-recording player redesign

### User request and screenshot findings
- Reviewed the user screenshot of the mobile Saved class / Class recording page. The old UI placed a large control card below the video; the Speed/Quality row exceeded the available mobile width and the controls stayed visible all the time.
- User requested a redesigned player for mobile/desktop, automatic fullscreen immediately when the student clicks Watch recording, controls that hide after 5 seconds like a normal video, and keyboard support.

### New Watch-click fullscreen behavior
- Added `src/features/courses/playerFullscreen.ts` exporting `requestPlaybackFullscreenFromGesture()`. It synchronously requests fullscreen on `document.documentElement` in the original Watch link click handler, before React Router navigation. This retains the browser's transient user activation; attempting fullscreen later after the player loads would usually fail because the gesture has expired.
- Wired it to all four student Watch navigation links in `src/features/courses/LearningPage.tsx`: R2 class recording, private uploaded video and Google Drive lecture recording links.
- If document-level fullscreen is unsupported or rejected (some iOS/browser custom-tab cases), the request failure is swallowed and route navigation continues into the same redesigned inline player. Do not promise automatic fullscreen on browsers that block document-level fullscreen; browser policy controls this.

### RecordingPlayerPage redesign
- Rebuilt `src/features/courses/RecordingPlayerPage.tsx` as a video-first player:
  - responsive player stage with compact translucent gradient control overlay at the bottom;
  - timeline, time labels, -10 / play-pause / +10, mute, Speed and Quality controls fit within the video frame rather than in a separate oversized panel;
  - mobile uses compact grid controls and safe-width selects; desktop keeps a horizontal transport/options bar;
  - fullscreen mode entered from the Watch click hides the page header and expands the recording to the full viewport;
  - no separate custom Full screen button remains on this page.
- Controls automatically fade out after 5 seconds while playing. Any pointer movement, touch, click or keyboard activity reveals them and restarts the timer. When paused, ended, loading or errored, controls stay visible.
- Preserved playback-resume storage, private MP4 / HLS loading, adaptive HLS quality options, original single-MP4 1080p label and signed playback security.
- Added native video fullscreen as the keyboard `F` action / double-click fallback; if the page entered document fullscreen from Watch, F exits it. No orientation lock is added.
- Keyboard shortcuts:
  - Space / K play-pause
  - Left / Right seek 5 sec
  - J / L seek 10 sec
  - Up / Down volume
  - M mute
  - F native fullscreen / exit
  - keyboard handling skips form controls/buttons so select and button keyboard operation remains intact.
- Added responsive desktop/mobile CSS and fullscreen root sizing in `src/styles/live-classroom.css`. The fullscreen state is detected via `document.fullscreenElement === document.documentElement`.

### Verification
- GitHub Quality #1349 (run ID `53142061555`) PASSED:
  - Supabase migration version validation
  - TypeScript
  - 33 unit tests
  - ESLint
  - Production build
- Current app branch: `feature/integrated-live-classroom-attendance`. PR #99 remains OPEN / DRAFT / UNMERGED.
- No backend, Supabase, R2 or Production changes were made in this player UI task.
- A fresh Cloudflare frontend build is still required for real-device acceptance. This session has no Cloudflare deployment connector, so do not say the new player is already live.

### Acceptance test after the latest Cloudflare rebuild
1. From a Learning page tap **Watch recording** on an internal R2 recording. Confirm it enters fullscreen immediately where the browser permits document-level fullscreen.
2. Confirm video loads and starts; if autoplay is blocked, one-tap play remains available.
3. Wait 5 seconds while playing: the control overlay must fade away. Move the mouse / tap the screen: controls return.
4. Pause: controls remain visible.
5. Test Space/K, Left/Right, J/L, Up/Down, M and F on laptop keyboard.
6. Test mobile portrait and landscape: timeline, transport, speed, quality and mute remain inside the viewport with no horizontal overflow.
7. Repeat Watch click for a Drive/private uploaded lecture. The gesture handler is wired to these route links too; document fullscreen may be denied by some mobile browser policies, in which case the player should stay inline and usable.
## Latest handoff update — January 1, 2027: native mobile video fullscreen; remove custom button and forced orientation

- User clarified that the custom fullscreen control was the problem: it rotates the phone briefly, then returns to portrait; entering fullscreen and using the phone's Auto-rotate setting produces the desired landscape behavior.
- Removed the Statistics Lover custom fullscreen button from `src/features/courses/LecturePlayerPage.tsx`, including its click handler, Android page-level fullscreen bridge, CSS fixed-viewport fallback, and custom fullscreen classes.
- Removed all page-level programmatic orientation locking/unlocking (`screen.orientation.lock('landscape')` and `unlock()`). The page no longer attempts to override device orientation.
- Fullscreen is now delegated to the native browser/player controls on the HTML5 `<video controls>` element. External iframe providers retain their own `allowFullScreen` controls. Mobile orientation is left to Android/iOS/browser and the device's Auto-rotate setting.
- Kept viewport/resize/orientation change observation only to refresh responsive player sizing; it does not change orientation.
- Removed custom fullscreen button CSS, stage fullscreen CSS and fixed viewport fallback styles from `src/styles/drive-player.css`. Video native controls and the video layout remain.
- Latest app commit: `6dba2d740fe43690a9f304bb9347bfdc08204557` plus CSS cleanup commit `856bf938d2bd48afce2a446085c98505b6169731`.
- GitHub Quality #1339 (run ID `53139687286`) PASSED: Supabase migration version validation, TypeScript, 33 tests, ESLint and production build.
- Current feature branch: `feature/integrated-live-classroom-attendance`; PR #99 remains draft/unmerged. No backend or Production changes.
- Latest Cloudflare frontend deployment has not been performed from this session; rebuild Cloudflare from the latest feature branch before checking the phone behavior. To test automatic rotation, use the native fullscreen icon in the video controls and leave the device's Auto-rotate setting enabled. With Auto-rotate disabled, native fullscreen may remain portrait by design.
## Latest handoff update — January 1, 2027: faster protected Drive playback and reliable mobile fullscreen

### User report and screen recording
- Reviewed uploaded `1000384478.mp4` (11.95-second mobile screen capture, Android browser/custom tab). The player page appeared quickly, but the video surface stayed on a blank/initial play state for several seconds before the file rendered/played. The custom Statistics Lover fullscreen button was not visible over protected Drive/private-video sources.
- Identified an existing conditional that rendered the player overlay (which contains the custom fullscreen button) only for non-Drive/non-Supabase providers. This hid the custom mobile fullscreen control for the protected HTML5 video player.

### Playback performance changes
- Applied Development migration `20270101115500_optimize_protected_drive_authorization`; matching source file `supabase/migrations/20270101115500_optimize_protected_drive_authorization.sql`.
- Added service-role-only SQL resolver `public.get_authorized_drive_source(target_user,target_lecture,target_resource)`. One SQL query now validates active profile, source provider, lecture/resource publication and release windows, module/subject publication, nonarchived batch, and active/completed enrollment with access start/end dates. It returns the original provider reference only to service_role. Verified execution permissions: authenticated=false, anon=false, service_role=true.
- Updated `supabase/functions/lecture-recording-playback/index.ts` to replace the former chain of sequential REST lookups with one `admin.rpc('get_authorized_drive_source', ...)` call for each lecture/resource media request. Authentication still uses the current Supabase user JWT; authorization still runs again on every initial and Range/seek request.
- Added race-based upstream source selection: `drive.usercontent.google.com` and `drive.google.com/uc` are tried concurrently; the first valid file-byte response wins and the slower request is aborted. The function continues forwarding Range/If-Range and 200/206/416 plus Content-Range/Accept-Ranges, with `private, no-store` response behavior. This reduces sequential fallback delay without weakening auth or caching safeguards.
- Development `lecture-recording-playback` deployed as v7 ACTIVE; deployed source re-fetched and verified to use both optimized lecture/resource RPC paths, parallel upstream selection, Range forwarding and manual JWT authentication. No bearer ticket or original Google URL is returned to the browser.

### Player-page startup optimization
- Applied Development migration `20270101120500_optimize_lecture_player_context`; matching source file `supabase/migrations/20270101120500_optimize_lecture_player_context.sql`.
- Added authenticated RPC `public.get_student_lecture_player_context(target_batch,target_lecture)`. It returns only the selected published/released lecture's title, duration, module/subject/batch/course titles and current watch action. It uses `private.is_active_user()` and `private.has_batch_access()`; Google Drive `action_url` remains blank. Verified authenticated can execute, anon cannot.
- `src/features/courses/LecturePlayerPage.tsx` no longer loads the student's full enrollment list plus every subject/module/lecture plus all batch delivery actions merely to open one recording. It uses the single focused player-context RPC and only requests the private Storage asset lookup when no configured Drive/external watch action exists.
- Drive video uses `preload="auto"` once the student has entered its dedicated player page; private-storage videos retain metadata preload. The source remains behind the same-origin Service Worker route and protected backend.

### Mobile fullscreen changes
- The Statistics Lover custom fullscreen overlay is now rendered for all media providers, including Google Drive relay and private R2/Storage HTML5 videos. The custom button is shown on touch devices independent of whether the browser reports Element Fullscreen API support.
- Added a mobile CSS fullscreen fallback: if `stage.requestFullscreen()` is unavailable or rejects, the video stage becomes a fixed, full visual-viewport layer with safe-area-aware controls, scroll lock, native video timeline, and Escape-to-exit behavior. When the browser supports fullscreen, the existing real fullscreen path remains preferred. The Android APK native fullscreen bridge is preserved.
- New class styles are in `src/styles/drive-player.css`: `.lecture-player-stage-video` and `.lecture-player-stage-mobile-fullscreen`. Custom fullscreen control is placed at the video top-right to avoid covering the native bottom controls.

### Verification and rollout
- Final GitHub Quality run #1331 (run ID `53137753416`) PASSED migration-version validation, TypeScript, 33 unit tests, ESLint and production build.
- Development database migrations applied: `20270101115500_optimize_protected_drive_authorization`, `20270101120500_optimize_lecture_player_context`.
- Development Edge Function: `lecture-recording-playback` v7 ACTIVE.
- Latest tested frontend app commit: `c24029df9e0b555bdc6364c8f044618947a73cad`; PR #99 remains OPEN / DRAFT / UNMERGED.
- The user’s test clip was from an existing Cloudflare build before these new frontend changes. A fresh Cloudflare Worker deployment from the latest feature branch is needed before mobile fullscreen and focused player-start improvements are visible. This session has no connected Cloudflare deployment action; do not claim Cloudflare frontend deployment or end-to-end mobile playback verification.
- Vercel Preview quota had previously blocked a fresh Preview; do not use an older Vercel URL to validate these changes. Production remains untouched.

### Acceptance checks after rebuilding Cloudflare frontend
1. Open the same Hybrid/Recorded lecture on Android and confirm the focused player page opens, video begins loading promptly, and the spinner/blank stage does not remain for several seconds.
2. Confirm playback and seek/Range work after startup; speed/native timeline unaffected.
3. Tap the Statistics Lover fullscreen button on mobile: the video stage should fill the available visual viewport, and controls remain usable. Exit using the button or Escape.
4. Repeat on a phone browser where Element Fullscreen API is available and one where it is unavailable/blocked; the native Android app bridge should still work.
5. Re-test a non-enrolled account and an expired enrollment; requests must still be denied, including Range requests.
## Deployment status refinement — January 1, 2027

- Vercel latest READY Preview checked during all-Drive-source work: `https://statistics-lover-i36kq7mj9-statistics-lover.vercel.app`, commit `a35acbde9e6a149eb2c95f6e99072b9e88e1c16c`. This is the early migration-only commit and does not include the student resource player, unified PWA route or global AuthProvider session lifecycle. Do not use it for acceptance testing.
- Fresh Preview deployment requested for latest branch/docs head `6d7835d8cecf16caf176db338300c18049c6e66a`, but Vercel returned HTTP 402 `api-deployments-free-per-day` (>100 deployments in 24 hours; retry after 86400 seconds). The API rejected the explicit `target=preview` parameter (Preview is the default when target is omitted); corrected request with target omitted reached the same 402 quota response. No repeated attempts after the quota error and no billing/team settings changed.
- Vercel CLI fallback unavailable because this runtime has no local repo checkout or authenticated CLI. No current Cloudflare build was created or verified.
- For browser acceptance, first deploy the current feature branch to a fresh Preview after the Vercel quota resets, or rebuild the connected Cloudflare Worker from the latest branch. Do not promote this branch to Production without separate approval.

## Final refinement — January 1, 2027: PWA rollout versioning and global auth lifecycle

- The unified Drive route is now versioned in `public/sw.js` as cache version `statistics-lover-static-v18`. Its protected playback worker handshake is version 2. An old worker that acknowledges version 1 is rejected; `loadStudentDrivePlaybackRoute` requests an update and waits for a new controller before handing the route to a student. This avoids stale installed PWA workers missing the new `/resource/<uuid>` route.
- Protected Drive session synchronization is now centralized in `src/features/auth/AuthProvider.tsx`, which updates the worker on Supabase token refresh and clears it on sign-out, regardless of which app page is currently mounted. Duplicate page-level auth listeners were removed from `LearningPage.tsx` and `LecturePlayerPage.tsx`.
- Latest app commit: `2c321f54dbd04269b3af9332edf767c62264307b`.
- Final Quality run #1312 (run ID `53135186519`) PASSED migration version check, TypeScript, 33 unit tests, ESLint and production build.
- Development database migration `20270101114842_mask_drive_learning_resource_urls` remains applied. Development Edge Function `lecture-recording-playback` v6 remains ACTIVE. No backend function code changed after v6 deployment.
- Latest frontend code is still on the feature branch / PR #99 (draft, unmerged). A fresh Preview/Cloudflare build is required for browser acceptance; Production remains untouched.

## Latest handoff update — January 1, 2027: apply protected Drive delivery to every structured student Drive source

### Coverage inventory
- Repository/database inventory found two structured Google Drive source types used by students:
  1. `lecture_delivery_sources` — Recorded/Hybrid lecture watch links.
  2. `learning_resource_sources` — batch/subject/module/lecture study material, notes, PYQ and reference files.
- Both now use the same authenticated Drive gateway. Staff management pages continue to read/write the original provider references under staff/assigned-teacher RLS.
- Schema search also found generic `in_app_notifications.action_url` and `announcements.body`. Development currently contains zero Drive URLs in either field. They are not structured Drive source records. Should a Drive URL be manually embedded in free-form announcement/notification text in future, that is a separate free-text handling requirement and must not be treated as protected by the source-table gateway.
- Development source counts at verification time: 1 Google Drive learning resource, 2 Google Drive lecture delivery sources. Counts are metadata only; no source URLs were returned during the check.

### Learning Resources changes
- Applied Development migration `20270101114842_mask_drive_learning_resource_urls`. Matching repository file: `supabase/migrations/20270101114842_mask_drive_learning_resource_urls.sql`.
- Replaced `private.get_batch_learning_resources(uuid)` and its public SECURITY INVOKER wrapper so `action_url` is an empty string for `google_drive` provider records. Non-Drive external resource URLs retain existing behavior.
- Verified the RPC function definition masks Drive URLs. Verified `learning_resource_sources` has RLS enabled with two SELECT policies limited to content_manager/admin/owner and assigned teachers; no student SELECT policy exists.
- `src/features/courses/learningService.ts` now resolves Google Drive resource rows into same-origin protected playback routes using the resource UUID, not the Drive URL/file ID. The route path is `/__sl-drive-playback/resource/<resource-uuid>`.
- `src/features/courses/LearningPage.tsx` syncs the Supabase student access token with the existing PWA worker on auth changes. Resource links still open in a new tab, but the page URL is now same-origin and has only the resource UUID.

### Unified service worker and backend
- Existing `public/sw.js` handles both:
  - `/__sl-drive-playback/lecture/<lecture-uuid>` → Edge Function query `driveLectureId`
  - `/__sl-drive-playback/resource/<resource-uuid>` → Edge Function query `driveResourceId`
- It attaches the current Supabase user JWT/publishable key, forwards Range/If-Range, uses no-store caching, and never sends a Drive URL/file ID to the browser. It continues to use the existing root PWA worker; no second worker is installed.
- Development `lecture-recording-playback` was deployed as v6 ACTIVE. The new `driveResourceId` route:
  - reads the resource/source row server-side;
  - requires a Google Drive provider source and parses the file ID only on the server;
  - checks resource status is published, release time has passed, batch is not archived, and the user has an active/completed enrollment with a currently valid access window;
  - forwards Range/If-Range and streams 200/206/416 responses to the client without buffering the entire file;
  - uses stored MIME type/file name where valid, falling back to upstream metadata;
  - does not return the Google URL, file ID or signed Drive URL.
- Existing lecture route remains active and continues to check lecture/module/subject/batch publication, release, student enrollment and access dates.

### Verification and rollout
- GitHub Quality run #1306 (run ID `53134607889`) PASSED migration validation, TypeScript, 33 unit tests, ESLint and production build.
- Development database verification:
  - `get_batch_delivery_actions` masks Drive URLs.
  - `get_batch_learning_resources` masks Drive URLs.
  - `lecture_delivery_sources` RLS enabled; SELECT staff/teacher policies only.
  - `learning_resource_sources` RLS enabled; SELECT staff/teacher policies only.
  - zero Drive URLs currently in `in_app_notifications.action_url` and `announcements.body`.
- Active Development Edge Function: `lecture-recording-playback` v6.
- Latest app branch commit before this context update: `0dbb78ca94f58aa21fa43742ed88f911d380f1de`; PR #99 remains OPEN / DRAFT / UNMERGED.
- Production remains untouched. A fresh frontend Preview/Cloudflare build is still required before end-to-end browser acceptance.

### Important remaining Google Drive limitations
- The gateway hides original Drive URLs from the Statistics Lover frontend, but Google Drive files remain directly accessible to anyone who already has the original link while Google sharing is set to “Anyone with the link”. Development has no Google Drive OAuth/service-account credential configured. True source-level privacy requires adding a server-side Google identity, granting it access and changing source file permissions to Restricted.
- Ordinary uploaded Drive files (PDF, image, MP4, etc.) are streamed through the gateway. Native Google Docs/Sheets/Slides or Drive downloads that return an HTML confirmation page need Google Drive API OAuth/export handling; no frontend fallback to the original Drive URL is allowed.
- Free-form URLs pasted into announcements or notifications are not structured resource sources. There are currently no Drive links in those fields; if these become a sharing method, they need their own server-resolved file registry and must not render raw Drive hyperlinks.

## Latest handoff update — January 1, 2027: hide Google Drive URLs from students and proxy protected playback

### Security issue and scope
- User noticed that the student's Google Drive recording URL was returned in the frontend and visible in browser developer tools. The old student RPC `get_batch_delivery_actions` returned `lecture_delivery_sources.provider_reference` as `action_url`; the student player embedded `drive.google.com/file/d/.../preview`.
- The intent of this fix is to keep the Drive URL and Google file ID server-side, and enforce Statistics Lover authentication/enrollment/release checks for every video request, including seek/Range requests.
- Important limit: Development currently has no Google Drive OAuth/service-account credentials configured (Vault lists only `livekit_recording_reconciler_token`). Existing Drive file shares appear to be link-accessible. The new proxy hides the original URL in the Statistics Lover frontend and gates Statistics Lover playback, but cannot make the Google Drive object itself private while it remains shared as “Anyone with the link”. Someone who already knows or independently obtains the old Google URL can still access it directly at Google. To achieve source-level privacy, configure Google Drive OAuth/service-account credentials server-side, grant that identity access to the file, and change the Drive file to Restricted. Do not claim that this Google-side restriction has been completed.

### Database protection — Development
- Applied Development migration version `20270101111646`, `mask_drive_links_from_student_delivery_rpc`, to project `wjsudutyvsssfhrdqvbr`. Matching committed migration: `supabase/migrations/20270101111646_mask_drive_links_from_student_delivery_rpc.sql`.
- Replaced `private.get_batch_delivery_actions` so Google Drive actions return an empty `action_url`; non-Drive providers keep their existing URL behavior. The source `provider_reference` stays server-side.
- Replaced public SECURITY INVOKER wrapper `public.get_batch_delivery_actions` to delegate to the private function.
- Verified database function definition masks Drive URLs.
- Verified `public.lecture_delivery_sources` has RLS enabled. SELECT policies are `lecture_delivery_sources_read_staff` (content_manager/admin/owner) and `lecture_delivery_sources_read_teacher` (assigned-teacher lecture access); no student SELECT policy exists. The Data API SELECT grant to authenticated remains constrained by those RLS policies.

### Same-origin student playback architecture
- Student-facing `LecturePlayerPage` no longer builds or embeds a Google Drive URL. It recognizes the masked Google Drive action from the delivery RPC, initializes the authenticated player route, and renders an HTML5 `<video>` element using a same-origin URL of the form `/__sl-drive-playback/<lecture-uuid>`. The URL contains only the lecture ID, not the Google Drive URL/file ID or a bearer playback ticket.
- Integrated the route into the existing app-wide PWA service worker `public/sw.js` (cache version now `statistics-lover-static-v17`). A redundant second `public/drive-stream-sw.js` worker was deleted to avoid conflicting root scopes.
- The existing PWA worker stores the signed-in session (access token, publishable key, Supabase URL, expiry) in same-origin IndexedDB. It intercepts only the exact same-origin protected playback path, attaches the current Supabase JWT and publishable key, forwards `Range` / `If-Range`, and fetches the Edge Function using `cache: no-store`. It does not expose any Google Drive URL or file ID to the browser. It supports `SET_DRIVE_SESSION`, `CLEAR_DRIVE_SESSION`, and a version handshake `PING_DRIVE_SESSION_WORKER`.
- `learningService.ts` registers/updates the existing `/sw.js`, verifies that the page is controlled by the current version, sets the session before video playback, and returns the same-origin lecture route. It waits for the controller-change event when the old PWA worker is still active.
- `LecturePlayerPage.tsx` synchronizes the worker session on Supabase Auth state changes and clears it on sign-out. Auth sync failures during worker upgrades are caught; the video initializer performs the strict version handshake and setup before returning a player URL.
- Existing Drive source continues to be configured by staff in `lecture_delivery_sources`; staff UI still has the link for editing. RLS prevents ordinary students from querying the underlying source table directly.

### Authenticated server-side proxy — Development
- Updated `supabase/functions/lecture-recording-playback/index.ts` and deployed Development function `lecture-recording-playback` v5 ACTIVE (`verify_jwt=false` because the handler manually validates a Supabase user JWT through `/auth/v1/user` for every GET/HEAD request).
- The Drive proxy route accepts only `driveLectureId` (lecture UUID) plus a valid signed-in Supabase JWT. It loads the current Google Drive source on the server, extracts the file ID server-side, and checks:
  - source is a saved Google Drive `watch` action and within its availability window;
  - lecture is published, Recorded/Hybrid, and past its release time;
  - module and subject are published; batch is not archived;
  - the authenticated user has an active/completed enrollment in the batch and their enrollment access window is currently valid.
- These checks run on every request, including every HTTP Range/seek request. The function forwards Range and If-Range headers to Google Drive and passes 200/206/416 plus Content-Length, Content-Range, ETag, Last-Modified and Accept-Ranges through to the HTML5 video player. Upstream response streaming is returned without downloading the entire MP4 into Edge memory. Response is `private, no-store`; the endpoint does not return a signed Google URL or a bearer ticket.
- Existing private R2 MP4 and HLS playlist playback behavior remains in the same function; Drive playback uses its separate `driveLectureId` route.
- Deployed code was fetched from the active function after rollout and verified: v5 ACTIVE; no `driveTicket` path; requires `authenticate(req,...)`; Drive route present; Range forwarding code present. A direct unauthenticated HTTP request could not be exercised with the available web/runtime tools, so do not claim a full negative HTTP test; code path and active deployed source were verified.

### Quality and branch
- GitHub Quality run #1294 (run ID `53132185963`) PASSED all steps: Supabase migration version validation, TypeScript, 33 unit tests, ESLint and production build.
- One intermediate Quality run #1293 flagged only `let registration` as prefer-const; corrected to `const`, then full Quality #1294 passed.
- Latest app branch commit: `96157e456ce6d45d29fccb6cbd0aa79058efea7b`. PR #99 remains OPEN / DRAFT / UNMERGED.
- No Production DB/function/config changes were made.
- The latest frontend changes still require a fresh current Preview/Cloudflare rebuild before end-to-end student playback testing. Vercel Preview has repeatedly been blocked by its daily deployment quota; do not share an older Preview as if it contains this code. Cloudflare frontend rebuild is not verified here.

### Acceptance test when the latest frontend is deployed
1. As a student, open a Recorded lecture with saved Drive link. Player should load through `/__sl-drive-playback/<lecture-id>`, with no Google domain or Drive file ID in the frontend request URL.
2. In DevTools Network, confirm only same-origin `/__sl-drive-playback/<lecture-id>` and Supabase `lecture-recording-playback?driveLectureId=<lecture-id>` are visible. Do not expect a Drive file ID or Google source URL.
3. Confirm initial playback, seek forward/backward (Range/206), speed and fullscreen.
4. Sign out or use a different non-enrolled account and retry the same player route; it must return unauthorized/forbidden and not stream video.
5. Revoke enrollment or expire access, then retry Range request; backend should deny it.
6. Confirm the Google Drive file is still link-accessible at Google until OAuth is configured and Drive sharing is changed to Restricted. The player proxy does not itself revoke the original public Drive URL.
7. Test a large Drive video that may trigger Google's confirmation/download page; if proxy returns “Google Drive returned a confirmation page,” add Drive OAuth/Google Drive API file download rather than exposing/falling back to the iframe.

## Latest handoff update — January 1, 2027: Recording player controls and Drive embed refinements

### User-reported issues and implemented fixes
- Reviewed the uploaded `1000384434.mp4` screen recording. It showed that the saved-recording page remained paused after opening, fullscreen was targeting only the video stage (leaving timeline and Speed/Quality controls outside it), and PiP was exposed.
- `src/features/courses/RecordingPlayerPage.tsx` now attempts audible autoplay as soon as media metadata is ready. It automatically resumes the last saved position on that device. When the browser blocks audible autoplay, a clear **Tap to start playback** overlay is shown rather than pretending playback started.
- Added keyboard shortcuts at the document level while avoiding form controls/editable elements:
  - Space / K: play or pause
  - Left / Right: seek 5 seconds
  - J / L: seek 10 seconds
  - Up / Down: volume
  - M: mute
  - F: fullscreen
- Removed the Picture-in-Picture control and its action.
- Fullscreen now targets the entire recording-player card, not just the video. The timeline, play/seek buttons, Speed and Quality controls remain visible in fullscreen on desktop and touch devices. The fullscreen layout respects mobile safe areas and remains scrollable if the control row is taller than the viewport.
- Speed selector retains 0.5×, 0.75×, 1×, 1.25×, 1.5×, 1.75× and 2× settings.
- Quality handling now clearly distinguishes the media type:
  - Adaptive HLS uses its actual levels and supports Auto / available resolutions.
  - Current LiveKit R2 recordings are one MP4 rendition produced with a 1920×1080 Egress canvas. The UI labels the available quality **Original · 1080p max** instead of showing an empty Auto-only menu. There are no lower-quality variants to switch to until a multi-rendition transcoding pipeline is introduced; do not claim quality switching for this single-MP4 source.
- `src/features/courses/LecturePlayerPage.tsx` no longer blocks mobile users with the **Desktop playback required** screen. Google Drive sources are embedded in the app preview player for mobile/desktop. Existing Drive links are normalized into a `/file/d/<id>/preview?autoplay=1` iframe URL when the link contains a recognized Drive file ID.
- Existing protected student enrollment/release checks and the earlier Drive-over-private-upload precedence are unchanged.

### Verification
- Latest application commit: `bbe5f8ba5bd45af63ace0f41100fb32df4ffbd71`.
- Vercel Preview deployment was attempted for the completed branch head `05d3ad81bea826eeca43005c341bd2b051a41120` (includes application commit `bbe5f8ba5bd45af63ace0f41100fb32df4ffbd71`) but returned HTTP 402 `api-deployments-free-per-day`: more than 100 deployments in 24 hours, retry after 24 hours. The latest pre-existing READY Preview is `https://statistics-lover-dmlnko7d6-statistics-lover.vercel.app` on earlier commit `ee62e7a7a834dff79868554b4dd211c119286b66`; it predates the final Drive embed/mobile gate removal and final fullscreen stylesheet, so do not use it for end-to-end acceptance. There is no local Vercel CLI or local repository checkout available for the CLI fallback. No billing/team settings were changed.
- GitHub Quality run #1263 (run ID `53129139876`) PASSED:
  - Supabase migration version check
  - TypeScript
  - 33 unit tests
  - ESLint
  - Production build
- This is still on `feature/integrated-live-classroom-attendance`. PR #99 remains OPEN / DRAFT / UNMERGED. No Production deployment or merge was performed.
- Vercel Preview status should be checked against the exact commit before sharing a test URL; an older Preview must not be represented as having these updates.
## Latest handoff update — January 1, 2027: Hybrid live-to-recording access and automatic R2 cleanup

### User requirements
- Remove the **Live adapter / Join live class** card from the staff **Live & Recorded Access** page. The built-in LiveKit classroom is used for internally scheduled Live/Hybrid lectures; keep only the **Watch recording** configuration card.
- For internal **Hybrid** lectures: students see **Join live classroom** until the meeting ends. After it ends, that action is replaced by:
  - **Recording is processing…** until LiveKit Egress has fully finalized and the MP4 is verified in private R2.
  - **Watch recording** to the existing private class-recording player while no valid Google Drive replacement is saved.
  - Once a valid Google Drive watch link is saved, students switch to the existing protected Drive player/link. The temporary R2 MP4 is automatically deleted.
- For internal **Live-only** lectures: students see **Join live classroom** while it is active/scheduled; after the meeting ends, show **Class ended** and never offer a recording player.
- For **Recorded** lectures: staff continue to paste/save the Google Drive watch link; the existing enrolled/release/availability rules for Drive access remain in place.
- No Production environment or Production data/config changes.

### Frontend changes on the feature branch
- Removed the entire **Live adapter / Join live class** source card from `src/features/admin/DeliveryManagementPage.tsx`, and removed its unused join form state/initialization. The existing Watch recording card remains for Recorded/Hybrid.
- Restricted `canWatch` on staff configuration to Recorded or Hybrid; Live-only cannot be configured with a Drive recording link through this page.
- When staff saves a Google Drive Watch recording source, the UI immediately enumerates every ready temporary R2 MP4 for that lecture and calls the existing protected `deleteTemporary` action for each one. It displays the count deleted and warns when any copy could not be deleted; saving the same link again retries failures.
- Removed the manual **Delete temporary copy** action from the staff recording list. The MP4 remains downloadable so staff can upload it to Google Drive first.
- Updated the R2 help text: students can watch the temporary R2 MP4 until the Drive link is saved; saving the link switches the student path and automatically deletes the completed R2 copies.
- `src/features/courses/learningService.ts` adds `loadBatchLiveClassroomAccess(batchId)` and `StudentLiveClassroomAccess`.
- `src/features/courses/LearningPage.tsx` now resolves controls by delivery mode and class state:
  - Live-only: Join while active; **Class ended** when ended, no watch action.
  - Hybrid: Join while active; after end, prefer saved Drive watch action, otherwise R2 recording ID, otherwise show processing or Class ended.
  - Recorded: existing private upload and saved Drive watch behavior remains.
  - Classroom status and delivery sources refresh every 15 seconds while the learning page is open.
- Added subtle styles for ended/processing labels in `src/styles/delivery.css`.
- `src/features/courses/RecordingPlayerPage.tsx` now accepts either the existing HLS playlist response or a JSON MP4 response. MP4 is played from an authenticated, short-lived signed R2 URL in the existing player.
- `src/features/courses/LearningPage.tsx` now suppresses the separate private-upload action when a saved Watch source exists. `src/features/courses/LecturePlayerPage.tsx` resolves saved Google Drive (or other configured Watch sources) before any internal uploaded-video asset, ensuring Drive wins for Recorded/Hybrid when configured.
- The signed MP4 URL is not exposed in the learning RPC; it is issued by the authenticated playback function only when the student opens the player.

### Database and private playback implementation
- Development Supabase project: `wjsudutyvsssfhrdqvbr`.
- Applied migration `20270101102139_hybrid_live_classroom_access` to Development and committed matching file `supabase/migrations/20270101102139_hybrid_live_classroom_access.sql`.
- New RPC `public.get_batch_live_classroom_access(target_batch)` (security-invoker wrapper over a restricted private security-definer function) returns class-ended state and an R2 recording ID only for eligible enrolled users, published subject/module, nonarchived batch, release window passed, ended Hybrid class, ready MP4, and no saved valid Google Drive watch link.
- Verified Development DB: RPC exists, private definition contains the `temporary_deleted_at` guard and Google Drive priority, and the `statistics-lover-livekit-recording-reconciler` pg_cron job is active.
- Updated Development Edge Function `lecture-recording-playback` to v3 ACTIVE:
  - For a ready R2 MP4, preserves authenticated user, enrollment, lecture release, subject/module/batch checks.
  - Student temporary MP4 playback is Hybrid-only, only after the class has ended, and is denied once a valid Google Drive source exists or the MP4 has been deleted.
  - Issues a signed inline R2 URL (7-hour expiry) and returns an MP4 response object; it does not make the R2 bucket public.
  - Existing HLS/Supabase Storage playback path remains unchanged.
- Updated Development Edge Function `livekit-recording-reconciler` to v5 ACTIVE:
  - Sweeps already-ready temporary MP4 objects independently of active sessions; if a valid Google Drive Watch source exists, deletes the R2 object and marks `temporary_deleted_at`.
  - Also performs the same cleanup immediately when a processing recording is finalized as ready.
  - This covers both cases: Drive link saved before Egress finishes, or Drive link saved after the MP4 is already ready / admin page has been closed.
  - This is idempotent: an already-marked temporary copy is skipped.
- Existing Development `livekit-recording` remains v16 ACTIVE; its protected `deleteTemporary` action still verifies the stored Drive URL before removing R2.
- No Production function deployments, schema changes, or data changes.

- Vercel status checked after the code changes: the latest READY Preview returned is `https://statistics-lover-ibsd31ody-statistics-lover.vercel.app`, deployment commit `174b0ce51d19fe144da054f4dcb82a01024ff79c`. This is an early intermediate commit and does **not** contain the completed LearningPage, staff-page, MP4 player, or reconciler changes; do not use it for acceptance testing. The current completed application code is `135fea06fb1861b385c51c0badf4bb2062877736` (plus the context-only docs commit). Vercel has not created a Preview for the completed app changes due the daily deployment limit; Cloudflare rebuild is not verified.
### Verification and rollout status
- GitHub Quality run #1257 (run ID `53126257633`) PASSED after the final Drive-source precedence adjustment. It covers migration validation, TypeScript, 33 unit tests, ESLint and production build. Quality #1252 also passed for the earlier Hybrid access implementation.
- GitHub Quality run #1252 (run ID `53125851106`) PASSED:
  - Supabase migration version check
  - TypeScript
  - 33 unit tests
  - ESLint
  - Production build
- The preceding Quality run #1250 caught two unused TypeScript declarations left after removing the Live Adapter card; those were removed and the subsequent full run passed.
- Latest application branch head: `135fea06fb1861b385c51c0badf4bb2062877736`. PR #99 is still OPEN / DRAFT / UNMERGED.
- Current Development function versions: `lecture-recording-playback` v3 ACTIVE, `livekit-recording-reconciler` v5 ACTIVE, `livekit-recording` v16 ACTIVE. Cron reconciler is active.
- Vercel daily deployment quota was previously exceeded (>100 deployments / 24h). No new Preview for this latest branch head was created in this task; the most recent previously READY Preview is older and must not be represented as containing these changes. Cloudflare frontend rebuild is also not available/verified in this session.
- Acceptance test after a current frontend Preview/Cloudflare build is available:
  1. Test Hybrid while live: only **Join live classroom** appears.
  2. End class: live button disappears; until Egress completes the UI shows processing.
  3. Once R2 MP4 is ready, student opens **Watch recording** and watches in the private recording player.
  4. Save a Google Drive link; student learning page refresh switches immediately to Drive, R2 copy is deleted, and a stale R2 playback request is rejected.
  5. Save Drive link before Egress finalizes; reconciler deletes the R2 object after the file becomes ready.
  6. Live-only after ending shows **Class ended** with no recording link.
  7. Recorded lecture continues to use the saved Drive link and existing release/enrollment checks.
- Keep PR #99 draft/unmerged and Production untouched unless the user explicitly approves a separate rollout.

## Latest handoff update — January 1, 2027: teacher permissions, mute-all, hand-raise notifications, playback CTA removal and logo

- User requested three teacher/student classroom UI improvements:
  1. Collapse Teacher **Student permissions** by default and place a **Student permissions** toggle in the top control row beside screen-view selection / **Show everyone**. Expand the full per-student camera/microphone permission list on click.
  2. Add **Mute everyone** beside **Allow mic for everyone**. Mute must stop active student microphone tracks and revoke microphone publish permission, while preserving each student's camera permission. Students can raise hand again to request microphone access.
  3. Remove the **Enable audio & video** button from both teacher and student views; keep normal automatic LiveKit track attachment/playback.
  4. Replace the classroom header's text-only SL badge with the user's supplied circular-gradient SL logo, small at top-right.
- Committed user's supplied logo as `public/brand/statistics-lover-live-logo.webp` (160x160 transparent WEBP, ~7.2KB). UI displays 64px desktop, 54px tablet, 46px mobile. Added via Git blob/tree commit `00b47459e5765314d1b51ce9ab1ebc2178fda420`.
- UI implementation on `src/features/courses/LiveClassroomPage.tsx`:
  - Student permissions section is collapsed by default and now appears only when teacher has connected students. Toggle is in the same view-selection row and shows a pending microphone request count. Expanded panel retains individual camera/microphone grants/revokes.
  - Teacher sees a toast notification when a student raises hand/request microphone, with student name, explicit request detail, dismiss button and 8-second auto-dismiss. Duplicate notifications for one pending request are suppressed; cancel/approval resets suppression.
  - Added **Mute everyone** action to teacher permissions. UI confirms before acting and reflects changed per-student permissions.
  - Removed **Enable audio & video** CTA and its explicit manual playback-unlock handler from both roles. Remote audio/video continues to attach/play automatically; playback blocks are no longer surfaced by that obsolete button.
  - Logo now appears at the header's top-right using the supplied image file.
- Added `muteLiveClassroomMicrophonesForAll` to `src/features/courses/liveClassroomRecordingService.ts`.
- Updated Development Edge Function `supabase/functions/livekit-recording/index.ts` (current ACTIVE v16 in Development project `wjsudutyvsssfhrdqvbr`):
  - Existing `setAllStudentMicrophones` action supports `enabled:true` (existing allow-all behavior) and `enabled:false` (new mute-all behavior).
  - Mute-all lists connected participants for this classroom, filters eligible enrolled students by the existing scheduled access window, retrieves each student's published tracks, mutes active MICROPHONE tracks with LiveKit `MutePublishedTrack`, sets `microphoneAllowed=false` and removes only microphone from allowed publish sources. If camera was allowed, camera publishing remains allowed.
  - Only the assigned teacher/admin can invoke the action; it is scoped to the requested lecture room and active session.
  - The frontend action updates local metadata-derived overrides and subscriptions immediately after a successful server response.
- GitHub Quality run #1232 (the first run for UI implementation) initially failed TypeScript due incorrectly escaped JSX template literals. Corrected in commit `8119f76f9e9299017cdc2ab3545ca0b44e844340`.
- Quality run #1231 on that correction passed migration validation, TypeScript, 33 SVG/unit tests but ESLint caught an impure `Date.now()` in the notification ID generator. Replaced with a component-local monotonically increasing ref sequence in commit `d4761ecdf3e47f2bc13539510b58d00165c28542`.
- GitHub Quality run #1232 final result: PASSED migration validation, TypeScript, 33 unit tests, ESLint and production build.
- Development backend deployment verified: `livekit-recording` v16 ACTIVE. Deployed source contains the mute-all action; source logic preserves camera permissions while disabling microphone. No production backend or database changes were made.
- Latest branch code commit: `d4761ecdf3e47f2bc13539510b58d00165c28542` (the next docs commit changes context only). PR #99 remains open, draft and unmerged.
- Vercel Preview build of commit `d4761ec...` was attempted and rejected HTTP 402 `api-deployments-free-per-day` (>100 deployments / 24h; retry after 24h). Last READY Preview is `https://statistics-lover-gdxwkdkrd-statistics-lover.vercel.app`, deployment commit `8119f76...`; it contains the UI changes but predates the one-line notification-ID ref-counter lint correction. Do not claim this Preview is built from the latest branch head. Cloudflare deployment is not connected/verified in this session.
- Remaining acceptance after deployment quota clears / Cloudflare rebuild: (1) verify Teacher permissions collapsed and opens on click; (2) allow mic for everyone; (3) use Mute everyone and verify student microphones are muted/locked while camera grants remain; (4) have a student raise hand and verify immediate teacher toast; (5) confirm neither role sees Enable audio & video; (6) confirm supplied logo is small and top-right. Verify with two devices for request/mute behavior.
- User has said all other classroom/recording functionality is working well and only wants UI improvements for the current phase. Keep recording lifecycle, attendance, media permission architecture and screen-share quality baseline unchanged unless explicitly asked.

# CURRENT PROJECT HANDOFF — January 1, 2027, 3:08 PM IST

## Current working mode and user intent

- User has confirmed that the Live Classroom experience and recording flow are working well. The next requested work should focus on **UI changes only**.
- Treat existing recording, attendance, LiveKit, permission, storage and session lifecycle behavior as accepted baseline. Do not refactor or alter these areas during UI-only requests unless the user explicitly asks or a UI change cannot be done safely without it.
- Make requested UI changes in small, scoped commits, run the full Quality workflow, and report exactly which environment has been updated.
- Do not ask the user to repeat requirements already captured in the recent project context or conversations.
- Do not deploy Production, merge PR #99, or change Production data/config without explicit user approval.

## Repository and branch

- Repository: `ashukla1707-beep/statistics-lover`
- Active feature branch: `feature/integrated-live-classroom-attendance`
- Pull request: [PR #99](https://github.com/ashukla1707-beep/statistics-lover/pull/99)
- PR state: OPEN, DRAFT, UNMERGED.
- Latest branch head: `70da06987fe148b1c9593a88b924e5051195e4e2`.
- Latest GitHub Quality workflow: #1219, run ID `53094310224`, PASSED. Migration version check, TypeScript, 33 unit tests, ESLint and production build all passed.
- Current Vercel Preview from this exact commit is READY:
  - URL: `https://statistics-lover-ccy38dope-statistics-lover.vercel.app`
  - Branch alias: `https://statistics-lover-git-feature-integrated-4c4e1c-statistics-lover.vercel.app`
  - Deployment ID: `dpl_HPFdvDmVZaV5ezokXPacDVWgzweD`
  - Commit: `70da06987fe148b1c9593a88b924e5051195e4e2`
- The current Vercel preview contains the latest branch code (including the screen-share clarity changes). A separate Cloudflare deployment action is not connected in this session; while the exact Cloudflare Workers preview hostname is allowed by the Development LiveKit origin check, do not claim Cloudflare has rebuilt from this branch unless verified.
- Do not confuse the currently READY Vercel Preview with Production.

## Live Classroom recording — accepted implementation

### Successful end-to-end test evidence

- **Ad test 3:** LiveKit `EGRESS_COMPLETE`; recording row `ready`; 447 seconds; 160,083,115 bytes; `egress_ended` webhook received. This test verified the Cloudflare preview origin and successful MP4 finalization.
- **Ad test 4:** LiveKit `EGRESS_COMPLETE`; recording row `ready`; 383 seconds; 115,216,265 bytes; `egress_ended` webhook received; no failure reason. User downloaded and reviewed this video and confirmed that overall recording looked good. User reported shared-screen content was blurred until around 3:15, then became clear; a follow-up screen-share quality improvement has since been implemented.
- Earlier Ad test / Ad test 2 (and older tests) ended `EGRESS_ABORTED` with `End reason: StopEgress API` and no recoverable MP4. These are historical failures and do not represent the current lifecycle implementation.

### Recording lifecycle and reliability

- Development Supabase project: `wjsudutyvsssfhrdqvbr`.
- Active Development functions:
  - `livekit-recording` v15
  - `livekit-webhook` v12
  - `livekit-recording-reconciler` v4
  - `livekit-token` v14
- Server-side reconciler is scheduled every minute using `pg_cron` + `pg_net`; job `statistics-lover-livekit-recording-reconciler` is active.
- Reconciler authenticates using a private random token in Supabase Vault with service-role-only hash validation. It only acts on ended/cancelled/expired sessions.
- Recording stop checks LiveKit `ListEgress`; sends `StopEgress` only for `EGRESS_ACTIVE`; waits during `EGRESS_STARTING` and `EGRESS_ENDING`; room deletion is deferred until the completion webhook / terminal finalization.
- Webhook stores LiveKit Egress status and diagnostics and verifies the completed MP4 in private Cloudflare R2 before status becomes `ready`.
- Recording template signals `START_RECORDING` only after its LiveKit connection is established and the render layout has committed; the old unconditional 8-second fallback was removed.
- Exact Cloudflare Workers origin allowed in Development: `feature-integrated-live-classroom-attendance-statistics-lover.hiddenlovewithstatistics.workers.dev`. Do not broaden to wildcard `workers.dev`. The production Vercel hostname and approved Vercel Preview hostname pattern remain allowed.
- Recording UI indicator polls server state every 3 seconds while a class is connected and displays `● Recording · private draft` after the backend confirms recording. Status moves to finalizing/ready after completion.

### Accepted recording composition

- Teacher screen-share is the full-frame background.
- When teacher camera is ON, the camera appears as a small 16:9 picture-in-picture overlay in the **bottom-right** corner, approximately 24% width with max width 420px.
- When teacher camera is OFF/muted/unpublished while screen sharing continues, remove the camera overlay and record the shared screen only.
- When screen-share is OFF and teacher camera is ON, teacher camera is full-frame.
- Preserve this behavior in future UI changes.

### Camera and screen-share quality settings

- Teacher camera capture requests 1920x1080 at 30 FPS; camera publishing target is up to 4 Mbps / 30 FPS.
- Student camera capture requests 1280x720 at 30 FPS.
- LiveKit adaptive stream, dynacast and simulcast remain enabled.
- Teacher screen-share capture requests 1920x1080 at 30 FPS with `contentHint: 'detail'`.
- Screen-share primary publishing preset: `ScreenSharePresets.h1080fps30` (1080p/30, preset encoding); explicit fallback simulcast layer: `ScreenSharePresets.h720fps15`; degradation preference favors maintaining resolution.
- Recording template explicitly requests `VideoQuality.HIGH` and 30 FPS for teacher screen-share publication before subscribing.
- Teacher browser logs `LIVE_CLASSROOM_VIDEO_QUALITY` (capture dimensions, FPS, outbound stats, packet loss, quality limitation and connection quality).
- Recording template logs `RECORDING_TEMPLATE_SCREEN_QUALITY` every 15 seconds and on subscription (receiver dimensions, FPS, decoded/dropped frames, packet loss, jitter, bytes received and current bitrate).
- These are requested/configured targets, not guaranteed results; actual video quality still depends on device capability, source/display capture, network bandwidth and LiveKit adaptation.
- User wants this quality baseline preserved while proceeding with UI-only improvements. Do not make unrequested bitrate changes.

## Multiple simultaneous classes

- Current implementation has one LiveKit room and a distinct recording row / unique MP4 object path per classroom session. Recording duplicate protection is scoped to a session rather than globally.
- Ending one class targets that session's Egress ID and room.
- Architectural support is in place for independent simultaneous classes, but a concurrent multi-class end-to-end load test has not yet been recorded. Do not state concurrency capacity as proven; LiveKit Egress account/processing limits still apply.

## Production and safety boundaries

- Production has not been changed for the recording improvements described above.
- PR #99 remains draft and unmerged.
- Keep all new changes on the feature branch unless the user explicitly requests otherwise.
- Before changing backend behavior, check whether the request can be satisfied with UI-only work.
- Preserve question bank independence and previously established batch/course lifecycle behavior; these are separate project requirements captured in the historical context below.

## Immediate next-step instruction

- The user now wants to make UI changes. Ask only for the first specific UI change or act directly on the screenshot/instructions they provide.
- Keep the accepted Live Classroom/recording functionality stable. For each UI change: inspect the exact component, make a narrow change, run Quality checks, update this context file, and do not deploy Production without approval.

---

## Latest handoff update — January 1, 2027: improve initial screen-share recording clarity

- User reported in Ad test 4 that the shared-screen portion was blurry through roughly 3:15 of the MP4, then became clear. This suggests the incoming/forwarded screen-share quality may have started on a lower layer or low effective resolution and later adapted upward. Existing Ad test 4 logs do not retain receiver-side frame dimensions at that timestamp, so the exact cause is not proven.
- Updated teacher publisher settings in `src/features/courses/LiveClassroomPage.tsx`:
  - Primary screen-share encoding now uses LiveKit `ScreenSharePresets.h1080fps30.encoding` (1080p/30 profile, 5 Mbps).
  - Adds one explicit 720p/15 fallback simulcast layer (`ScreenSharePresets.h720fps15`) rather than relying on unspecified default screen-share layers.
  - Sets `degradationPreference: 'maintain-resolution'` for screen-share publishing so text/detail resolution is favored over frame rate when bandwidth is constrained.
  - Keeps the 1920x1080 / 30 FPS capture request and `contentHint: 'detail'`. Existing local sender diagnostics continue to log outbound dimensions, FPS, bytes, packet loss and quality limitation reason.
- Updated `src/features/courses/RecordingTemplatePage.tsx`:
  - Recording room remains `adaptiveStream: false` (the recording compositor is full-frame, not a thumbnail).
  - Before subscribing to teacher screen-share publications, explicitly requests `VideoQuality.HIGH` and 30 FPS. Reasserts this on TrackSubscribed.
  - Added `RECORDING_TEMPLATE_SCREEN_QUALITY` receiver diagnostics every 15 seconds and on initial subscription, including received width/height, FPS, frames decoded/dropped, packet loss, jitter, bytes received and current bitrate. Intervals are cleared when screen-share track ends or recording template disconnects/unmounts.
- LiveKit docs: `RemoteTrackPublication.setVideoQuality(VideoQuality.HIGH)` requests the highest supported simulcast layer, while the server may still fall back under insufficient bandwidth; receiver stats are needed to see the actual received dimensions. Screen-share publish options support custom simulcast layers and degradation preference. See https://docs.livekit.io/reference/client-sdk-js/classes/RemoteTrackPublication.html, https://docs.livekit.io/reference/client-sdk-js/interfaces/TrackPublishOptions.html and https://docs.livekit.io/transport/media/advanced/.
- Commits: `cf87bd198f7d63a64c7e5956c0ec606f674f12e7` (recorder high quality subscription + receiver stats), `95f4438bcc5a6192c407d4bc43da2f3d9d4a44a5` (teacher screen-share encoding + fallback layer).
- GitHub Quality run #1218 PASSED migration validation, TypeScript, 33 unit tests, ESLint and production build.
- These app/template changes are committed on `feature/integrated-live-classroom-attendance` / PR #99. A Cloudflare deployment/rebuild has not been executed or verified from this session; don't claim the change is live until Cloudflare Preview serves this branch head.
- Next acceptance: create a new recording with a teacher sharing equation-heavy slides from the beginning. Inspect `LIVE_CLASSROOM_VIDEO_QUALITY` (teacher outbound) and `RECORDING_TEMPLATE_SCREEN_QUALITY` (recording receiver) from the start. Confirm received frame dimensions stay 1920x1080 where bandwidth permits, or at least 1280x720 fallback; compare first 3:15 and later MP4 sections. If the sender is already 1080p but receiver remains at 720p/low bitrate with packet loss/jitter, the remaining issue is network/LiveKit forwarding, not Egress MP4 encoding. If sender capture itself is low resolution, investigate display/capture source.

## Latest handoff update — January 1, 2027: teacher camera picture-in-picture bottom-right

- User shared a reference screenshot marking the bottom-right corner of the shared-screen recording as the target camera location.
- Updated `src/styles/recording-template.css`: teacher camera overlay now uses `right: 2.4%`, `bottom: 4%`, `width: min(24%, 420px)`, max-height 30%, 16:9, object-fit cover. Shared screen stays full-frame.
- Existing template behavior is unchanged: camera ON + shared screen => camera PiP at bottom-right; camera OFF/muted/unpublished + shared screen => screen-only; camera ON with no shared screen => camera full-frame.
- Commit: `32b1935801226a848de626a3abf02db2db7d5d95` on feature branch / PR #99. Quality workflow #1215 is running; don't describe it as passed until the result is confirmed.
- Cloudflare preview rebuild remains unverified. Production untouched.

## Latest handoff update — January 1, 2027: teacher camera quality and recording composition

- User requested improved video quality and a recording layout where the teacher's screen share is the full-frame background, with the teacher camera as a small top-left picture-in-picture only while the camera is on. When the teacher camera is off, record the shared screen by itself.
- Updated `src/features/courses/LiveClassroomPage.tsx`:
  - Teacher camera capture now requests 1920x1080 at 30 FPS; student camera capture requests 1280x720 at 30 FPS. These are requested capture settings, not guarantees: actual capability and network adaptation may result in lower negotiated resolution.
  - Room publish defaults now set camera encoding up to 4 Mbps / 30 FPS, while preserving LiveKit simulcast, adaptive stream, and dynacast. Screen-share encoding remains up to 8 Mbps / 30 FPS; capture is still 1920x1080 with `contentHint: 'detail'`.
  - Added `LIVE_CLASSROOM_VIDEO_QUALITY` diagnostics on camera/screen publication, network-quality changes, and every 15 seconds during teacher sessions. They log browser capture width/height/frame rate, outbound sender stats where available, and LiveKit connection quality. No tokens or personal data are logged.
  - Diagnostics interval is cleared on disconnect, leave, and unmount.
- Updated `src/features/courses/RecordingTemplatePage.tsx`: screen share remains full-frame. If teacher camera is present and unmuted, it is rendered as a picture-in-picture overlay; the overlay is removed on teacher camera mute/unpublish and restored on unmute. If camera is off while screen sharing continues, only the screen share remains. If there is no screen share but camera is on, camera continues full-frame.
- Updated `src/styles/recording-template.css`: camera overlay moved from bottom-right to top-left, width `min(22%, 400px)`, 16:9, above the shared-screen layer.
- Current branch commits for this work: `7c7b948be2606171b3ab7bb69d19fa84c5333784` (camera capture/diagnostics), `185fef1058c54f4f72f87045cb7477c6847593c9` (camera mute behavior), `26ff0e41fdb1e565692e283f8ab97e71ff527960` (overlay position), and `66e405a50750c30b51ff76db2b1a60bbfa701336` (TypeScript participant typing correction).
- GitHub Quality run #1213 passed migration validation, TypeScript, 33 unit tests, ESLint and production build. The first run #1212 caught a base-vs-remote participant type mismatch in mute handlers; this was corrected, and #1213 passed.
- These code changes are committed on `feature/integrated-live-classroom-attendance` / PR #99. Cloudflare preview deployment is not verified from this session; do not claim the updated UI/layout is live until the preview has rebuilt from the latest feature branch commit.
- No Supabase backend/Production changes were made for this iteration. Production remains untouched.
- Acceptance test after preview rebuild: (1) share screen with teacher camera on; verify top-left overlay appears and recording captures both; (2) turn teacher camera off while screen share continues; verify overlay disappears while full-screen share continues; (3) turn teacher camera back on; overlay returns; (4) stop sharing while camera remains on; camera becomes full-frame; (5) inspect console `LIVE_CLASSROOM_VIDEO_QUALITY` capture/sender stats and compare a downloaded MP4 for text sharpness and camera clarity. Network and device capability may still constrain the actual source below the requested 1080p; use diagnostics to identify this.

## Latest handoff update — January 1, 2027: reflect confirmed recording state in teacher UI

- During live Cloudflare preview test "Ad test 3", Development database showed recording row status `recording` and provider status `EGRESS_ACTIVE`; `egress_started` webhook was received HTTP 200. However, the screen continued displaying the StartEgress response message "LiveKit accepted the recording request..." because local `recordingStatus='starting'` took precedence over the database-backed `classState.recordingState`.
- Root cause: `LiveClassroomPage.tsx` refreshes classroom state periodically via `getLiveClassroomState`, and `livekit-token` returns active recording status from `live_classroom_recordings`, but the UI did not copy this server-confirmed state to the display state and its render logic preferred stale local state.
- Fixed `src/features/courses/LiveClassroomPage.tsx`: on state refresh, sync non-null server `recordingState` into local recording state and corresponding message; while room is connected, poll every 3 seconds rather than every 15 seconds, so "● Recording · private draft" appears shortly after Egress is confirmed active. Outside an active call, existing 15-second schedule polling remains.
- Code commit: `1f4a38502fad9fb4ac1a95ac7e06e534fe832c54`. GitHub Quality workflow #1208 has passed migration validation, TypeScript and 33 tests; ESLint/build are running/awaiting completion at handoff time.
- No backend changes were needed for this UI mismatch: the Development row already transitioned to `recording` with `EGRESS_ACTIVE`. "Ad test 3" remained active at the time checked; it had an `egress_started` event and no `egress_ended` yet. Do not stop the user's current class merely to test the indicator.
- There is no Cloudflare deployment tool connected in this session. The source change is on feature branch/PR #99; confirm whether the user's Cloudflare preview rebuilds automatically from that branch before claiming the UI fix is live. Vercel deployment quota previously blocked a fresh deployment. Production untouched.

## Latest handoff update — January 1, 2027: approve exact Cloudflare Workers preview origin

- User will test LiveKit recording from the Cloudflare Workers preview, not Vercel.
- Updated `supabase/functions/livekit-recording/index.ts` origin validation to allow the exact preview hostname `feature-integrated-live-classroom-attendance-statistics-lover.hiddenlovewithstatistics.workers.dev`, while retaining `statistics-lover.vercel.app` and the existing Statistics Lover Vercel Preview hostname pattern.
- Deliberately did not allow all `workers.dev` hosts. Template URL must still be HTTPS, use the exact same origin as the request, and have pathname `/recording-template` with no query or fragment.
- Deployed to Development Supabase project `wjsudutyvsssfhrdqvbr`: `livekit-recording` v15 ACTIVE. Fetched the deployed function after rollout and confirmed the exact Cloudflare hostname is present in the active code.
- Git commit: `654b2886ce6a07b37c24d6d44473893bc680bd01`. PR #99 remains open, draft and unmerged. Production unchanged.
- Next acceptance: open the stated Cloudflare Workers preview, run a fresh short class, verify the recording start request passes origin validation, template connects and emits `START_RECORDING`, Egress becomes `EGRESS_ACTIVE`, then use End class / scheduled disconnect and verify `EGRESS_COMPLETE`, non-zero MP4 in R2, recording status `ready`, and playable download. This host allowlist change is deployed; no new end-to-end MP4 acceptance has been completed yet.

## Latest handoff update — January 1, 2027: LiveKit Egress start/stop ordering and recording-template readiness

- Follow-up investigation of the new Vercel Preview "Ad test" confirmed the start endpoint returned HTTP 200 and LiveKit emitted `egress_started`, but the Egress then ended as `EGRESS_ABORTED` immediately after the teacher's End class action. The historical record's generic failure reason was `End reason: StopEgress API`; the previous webhook persisted `details` but omitted LiveKit's `error` and `error_code`, so it discarded the most useful abort diagnostics.
- Root cause class identified from LiveKit's Egress lifecycle contract: accepting `StartEgress` is not the same as `EGRESS_ACTIVE`. The earlier implementation treated an Egress ID as active immediately and could send `StopEgress` without checking provider state; End class also deleted the room in the same request, racing the template startup/finalization path. The recording template's 8-second fallback could emit `START_RECORDING` even when its LiveKit room connection had failed or was still disconnected.
- Updated `supabase/functions/livekit-recording/index.ts`: map LiveKit Egress states; `ListEgress` by room and ID before stop; stop only on `EGRESS_ACTIVE`; leave `EGRESS_STARTING` and `EGRESS_ENDING` to complete; do not delete a room while an active/processing recording exists; mark stop requests as `EGRESS_STOP_REQUESTED` to prevent repeat stop calls during the transition. Start response remains `starting` unless LiveKit confirms active.
- Updated `supabase/functions/livekit-recording-reconciler/index.ts`: the one-minute worker uses `ListEgress`, waits through `EGRESS_STARTING`, sends Stop only for `EGRESS_ACTIVE`, waits through `EGRESS_ENDING`, then checks R2 and closes the room only once the recording is terminal. It retains the existing Vault-held bearer token, session-ended scope restriction, retry behavior, file verification and explicit terminal failure handling.
- Updated `supabase/functions/livekit-webhook/index.ts`: preserve provider `error` and `error_code` (camelCase and snake_case) in the structured diagnostic log and recording failure reason; if provider reports EGRESS_COMPLETE but the MP4 is not yet visible, leave the row in `processing` for the reconciler's finalization grace period rather than failing prematurely; delete the room only after the `egress_ended` event.
- Updated `src/features/courses/RecordingTemplatePage.tsx`: removed the unconnected 8-second START fallback; after successful LiveKit connection, the template waits two animation frames so the waiting/presenter layout is committed before emitting `START_RECORDING`. Added safe readiness/connection diagnostics without logging recording tokens.
- Development rollout: Supabase project `wjsudutyvsssfhrdqvbr` has `livekit-recording` v14 ACTIVE, `livekit-webhook` v12 ACTIVE, `livekit-recording-reconciler` v4 ACTIVE, and unchanged `livekit-token` v14 ACTIVE. The one-minute `statistics-lover-livekit-recording-reconciler` cron job and Vault secret remain active. Manual reconciler call with the valid Vault token returned HTTP 200; invalid token was rejected HTTP 401. No new DB schema migration was needed for this iteration.
- GitHub Quality run #1204 on branch head `a377141080a39b91a6701188e78e14bde9d0d2b7` PASSED migration check, TypeScript, 33 unit tests, ESLint and production build. An earlier run #1203 failed only because an unused variable remained; it was removed and the final run passed.
- Vercel Preview deployment of the latest app/template commit was attempted, but Vercel rejected it with HTTP 402 `api-deployments-free-per-day` (>100 deployments per 24 hours; retry-after 24h). The last READY Preview `https://statistics-lover-ayq8pz4mw-statistics-lover.vercel.app` was built from older commit `1f2f1272fb72b4fece3dc5d16e16254bf5e75e50` and does not include the final template readiness change; do not use it for acceptance. Production remains untouched.
- Acceptance still pending: create a fresh Vercel Preview after the quota resets, run a new short recording, verify `START_RECORDING` is emitted only after template connection, end class, confirm LiveKit is queried and stop is sent only from `EGRESS_ACTIVE`, receive `egress_ended`, verify non-zero MP4 in R2, and play the downloaded file. Include a second test where the browser disconnects before scheduled end to verify the server-side reconciler. Prior "Ad test" rows ended as EGRESS_ABORTED with no MP4 and are not recoverable.
- PR #99 remains open, draft and unmerged. No Production code, deployments, data or credentials have been changed.

## Latest handoff update — January 1, 2027: server-side LiveKit recording finalization

- Root cause confirmed after the Vercel Preview test "ad test 2": the classroom session was finalized by the database lifecycle job, but that job did not stop LiveKit Egress. When the teacher/browser had already left, no browser-side stop request was sent, leaving the recording row in `recording` with an Egress ID indefinitely.
- Added `supabase/functions/livekit-recording-reconciler/index.ts`. It only processes classrooms whose session is ended/cancelled or whose scheduled end has passed. It stops lingering Egress jobs, retries transient/already-stopped cases safely, checks the expected MP4 object in R2, moves verified files to `ready`, and fails stale missing-file/ID cases with an explicit reason rather than leaving them stuck.
- Added migration `20261231202141_livekit_recording_reconciler.sql`: installs `pg_net`, adds a service-role-only token-hash validator, stores a generated 256-bit bearer token in Supabase Vault, and schedules `statistics-lover-livekit-recording-reconciler` every minute. The worker endpoint uses `verify_jwt=false` only because it performs its own Vault-backed bearer-token validation; the validator RPC is not executable by anon/authenticated.
- Development rollout: Supabase project `wjsudutyvsssfhrdqvbr`; Edge Function `livekit-recording-reconciler` v1 ACTIVE; one-minute cron job active; Vault secret name `livekit_recording_reconciler_token`. Existing `livekit-recording`, `livekit-token`, and `livekit-webhook` remain in Development. Production was not modified.
- Verification: manual invocation through `net.http_post` returned HTTP 200 with `checked: 1`, `stopRequested: 1`, `errors: []` for the old ended test. LiveKit then delivered `egress_ended`; webhook returned HTTP 200. That historical recording ended as `EGRESS_ABORTED` and no MP4 exists in R2, so it cannot be recovered. The reconciler correctly changed it from indefinitely stuck `recording` to terminal `failed` with the provider's failure reason. This proves stop delivery and webhook handling, not successful MP4 generation.
- Files added on `feature/integrated-live-classroom-attendance`: `supabase/functions/livekit-recording-reconciler/index.ts` and migration above. PR #99 remains open, draft and unmerged. No Production deployment, database change, or credential change has been made.
- Remaining acceptance: build a fresh Vercel Preview from the latest branch head, run a short new class, let the scheduled end occur while the browser can be closed, and verify that the cron stops Egress promptly, `egress_ended` is received, the recording becomes `ready`, the MP4 exists in R2 with non-zero size, and the downloaded MP4 plays. Do not treat the historical `ad test 2` as a successful recording test.

# Statistics Lover — Project Handoff Context

## Latest handoff update — January 1, 2027: teacher cannot hear approved student microphone

- Follow-up user test confirmed: fullscreen now preserves teacher audio/video/screen sharing when expanded; teacher media also remains healthy when granting student mic/camera. Remaining symptom: teacher sees the student's camera but cannot hear the student's microphone.
- Hardened the teacher-side approval check against event-order/stale-snapshot races. It now prioritizes the authenticated server action's immediate local permission result and the participant metadata updated by the server before consulting the remote LiveKit `ParticipantPermission` snapshot. Student join tokens keep `canUpdateOwnMetadata: false`, so students cannot self-approve by editing that metadata.
- Teacher audio sink elements are now mounted for every remote classroom student, not conditionally hidden by a potentially stale microphone permission snapshot. The teacher-side subscription reconciler still subscribes only to microphone publications whose server-managed permission is approved, and unsubscribes when that permission is revoked.
- Fix commit: `4cbf8a7cf205c7b9c16be5027cbb268c6d9671ef` (`Make approved student audio subscription resilient to permission event timing`). GitHub Quality run #1181 (run ID `53020986938`) PASSED migration validation, TypeScript, SVG unit tests, ESLint and production build.
- Matching Vercel Preview is READY: `https://statistics-lover-9kcbk550e-statistics-lover.vercel.app`, deployment `dpl_41R8xszHVxuTP4vpHm6JAQkhR8Xo`, built from the fix commit above. This frontend-only fix does not require a new Supabase deployment; Development remains `livekit-recording` v10, `livekit-token` v13, `livekit-webhook` v10 (all ACTIVE).
- Separate-device acceptance remains pending: teacher grants mic; student explicitly unmutes; teacher hears the student in both standard and fullscreen views; revoking mic stops that student's audio; teacher camera/mic/screen share remain unaffected. User must validate with a newly joined session against this exact Preview. Do not create a test class automatically.
- PR #99 remains open, draft and unmerged. Production remains unchanged.


## Latest handoff update — December 31, 2026: Live Classroom fullscreen audio and teacher media-permission reliability

- Confirmed fullscreen audio regression: the student immersive shared-screen branch previously replaced the normal classroom layout and unmounted every remote `ParticipantAudio` player. The remote audio sinks now live in a persistent, off-screen container outside the normal/immersive layout switch, so entering or exiting shared-screen fullscreen does not remove remote audio playback elements.
- Added role-aware room subscription reconciliation. Student clients continue to explicitly subscribe only to teacher camera/microphone/screen-share plus approved peer microphones; teacher clients now explicitly subscribe to a student's microphone once permission is granted and unsubscribe it when revoked. The `TrackPublished` handler also subscribes to an approved student microphone that is published after the permission change.
- Teacher permission actions now immediately run subscription reconciliation after the server response, including the bulk microphone-grant action. This avoids depending only on LiveKit's event timing or auto-subscribe behavior.
- Development `livekit-recording` permission updates now explicitly retain `can_subscribe: true` and `can_publish_data: true` while changing only student publishing sources; no student permission update is intended to modify the teacher participant.
- Fix commits on `feature/integrated-live-classroom-attendance`: `b68c144083297bbd50f2152fe6047aac9625d7aa` (frontend audio lifecycle and subscriptions), `f8123beabd2d0f32a9c561d1fb4b02810db40933` (persistent audio sink CSS), `2f0851e30e227ccb079a588d8b7253d5ca4cd416` (Development Edge Function permission preservation).
- GitHub Quality run #1176 (run ID `53015851433`) PASSED migration validation, TypeScript, SVG unit tests, ESLint and production build for the classroom fixes. Supabase Development `livekit-recording` v10 is now verified ACTIVE; `livekit-token` v13 and `livekit-webhook` v10 remain ACTIVE. A matching Vercel Preview is READY at `https://statistics-lover-agle2w5sl-statistics-lover.vercel.app` (deployment `dpl_BnM2aQxYZydgJmr9k1cg558z1G7T`, built from application commit `2f0851e30e227ccb079a588d8b7253d5ca4cd416`). The documentation-only commits after that app commit do not change the Preview's application code. A separate-device acceptance test is still required before declaring audio/video/screen-share end-to-end verified. Production remains unchanged.
- PR #99 remains open, draft and unmerged. Do not merge, mark ready, or deploy Production without explicit approval.


## Latest handoff update — December 31, 2026: Live Classroom live-permission and late-join reliability

- Root cause found in student media permissions: the Development `livekit-token` student claim used `canPublish: true` with `canPublishSources: []`. In LiveKit, an empty source list means all track sources are allowed; it does not mean none. The UI had been hiding the controls based on metadata, while the underlying token did not enforce the intended lock.
- Development `livekit-token` v13 is now ACTIVE. Teacher/admin joins retain publishing. Student joins now set `canPublish: false` while keeping `canPublishData: true` so students can still use raise-hand/media request data messages. Student track publishing is denied at the LiveKit layer until an explicit teacher grant.
- Development `livekit-recording` v9 is now ACTIVE. Both individual camera/microphone grants and **Allow mic for everyone** now send `can_publish: true` together with the exact `can_publish_sources` list. Revoking the final permitted source sends `can_publish: false`; revoking one source while another remains retains only the still-approved source.
- Student client permission state now reads LiveKit's authoritative `participant.permissions` first, rather than relying only on metadata timing. The LiveKit protocol source enum is mapped explicitly for camera and microphone when rendering allowed/locked state. `ParticipantPermissionsChanged` updates student controls and re-runs approved-microphone subscriptions without requiring a room rejoin.
- Student audio continues to use one dedicated remote audio element per speaker; the new permission state means approved student microphone publications can be subscribed and rendered immediately. Browser autoplay recovery remains through **Enable class sound** when LiveKit reports playback is blocked.
- For shared-screen delivery, student clients explicitly subscribe to teacher camera/microphone/screen-share tracks on join, reconnect and on a new teacher track publication. Screen-share UI now remains present while subscription warms up and retries one failed teacher screen-share subscription once. Permission updates preserve the active screen selection.
- GitHub Quality run #1169 passed migration check, TypeScript, all 33 unit tests, ESLint and production build for commit `3fdc90d4638ea8b671c40063103d9882bad0a752`.
- Supabase Development Edge Functions are verified ACTIVE: `livekit-recording` v9 and `livekit-token` v13; `livekit-webhook` remains v10. Production is unchanged.
- Vercel has no Preview deployment matching this branch head. The latest user test was launched from an older Preview, so it did not contain the client changes in commit `3fdc90d...`; do not use that old URL to accept the new audio/permission/screen fixes. Vercel's API reported the daily deployment limit and 24-hour retry window.
- PR #99 remains open, draft and unmerged. Do not merge, mark ready or change Production without explicit user approval. Next acceptance after a matching Preview exists: verify student joins with mic/camera locked; grant mic or camera while connected and confirm controls unlock without rejoin; confirm remote audio is audible; join a student after the teacher begins sharing and confirm the share appears; ensure access requests don't disrupt the share.


## Latest handoff update — December 31, 2026: Live Classroom End class and student media permissions

- Root cause of the teacher's End class failure: the authenticated owner request passed the app's teacher/admin authorization check; LiveKit returned `permissions denied` for `RoomService/DeleteRoom`. LiveKit requires the `roomCreate` video grant for DeleteRoom; `roomAdmin` alone is insufficient.
- Development Edge Function `livekit-recording` v8 is now ACTIVE. Its End class token includes both `roomAdmin` (room moderation) and `roomCreate` (DeleteRoom). The session row is now updated only after LiveKit confirms room deletion, so a failed deletion does not leave the database session marked cancelled while participants remain connected.
- The repository source action allow-list now includes `endSession`, `setStudentMedia` and `setAllStudentMicrophones`, matching Development.
- Teacher UI adds **Allow mic for everyone**. The server validates the assigned teacher/admin/owner, active session, batch enrolment and access window, and grants microphone publishing permission only to currently connected eligible students. Students must still turn their own microphone on. Individual Allow/Revoke mic and camera controls remain available.
- Student UI replaces separate raise-hand buttons with one request for whichever media they still need. A single request can ask for microphone and camera together; teacher approval remains independent for each media type.
- Changes are in PR #99 on `feature/integrated-live-classroom-attendance`. GitHub Quality run #1157 is validating the code change. Vercel refused a matching Preview due to its 24-hour daily deployment limit; do not use an older Preview for this UI acceptance.
- Supabase Development `livekit-recording` v8 is verified ACTIVE. Production remains unchanged. PR #99 stays open, draft and unmerged.
- Next acceptance after a matching Preview is available: verify End class successfully disconnects all room participants and finalizes correctly; use Allow mic for everyone; request mic+camera from a student; approve/revoke each independently; confirm all student controls remain locked until granted.


## Latest handoff update — December 31, 2026: student classroom UI polish

- Student meeting view no longer renders the recording-privacy banner or the explanatory note about hidden peer cameras. Recording-state disclosure remains visible only to authorized teachers/admins.
- The teacher's shared-screen tile now supports double-click/double-tap and a dedicated **Expand screen** control. Student immersive mode displays only the shared screen, using the screen's full available viewport with `object-fit: contain`; students can exit with **Exit screen view** or Escape. Browser Fullscreen API is attempted when supported; the CSS viewport overlay remains the fallback.
- UI changes are in `src/features/courses/LiveClassroomPage.tsx` and `src/styles/live-classroom.css`, documented in `docs/INTEGRATED_LIVE_CLASSROOM.md`, on the existing draft PR #99 feature branch.
- GitHub Quality run #1150 passed migration checks, TypeScript, unit tests, ESLint and production build for final UI commit `9245865585f5070d7f1257ae8c5c1840c7ffa01a`, including the fullscreen viewport-containment adjustment.
- The matching Vercel Preview has not been created for the latest UI commit because the Vercel project reported its daily deployment rate limit. Do not use an older Preview to validate the new UI. Preview/visual acceptance remains pending.
- Development Supabase `livekit-recording` is v7; its action allow-list now accepts both `endSession` and `setStudentMedia`. `livekit-token` remains v12 and `livekit-webhook` v10. Production is unchanged.
- PR #99 remains open, draft and unmerged. Next acceptance after a matching Preview is available: check that students see neither internal notice, then test screen expand/double-tap, screen-only view, exit control and Escape on mobile and desktop. Do not create another class until the UI is accepted.


## Latest handoff update — December 31, 2026: teacher-only video and teacher-approved student audio

This update supersedes older recording notes later in this file where they conflict.

- Live classroom recording target: actual teacher screen-share content as the main 16:9 canvas, with the teacher camera inset; teacher camera fills the canvas when no screen share is active. Request 1920×1080/30fps high-detail screen sharing and 8 Mbps MP4 video encoding. Actual capture sharpness still depends on browser/display capture and network delivery.
- Student cameras must never be included in the MP4. The teacher microphone is always included. Student microphones are blocked by default and are added to the recording only for the specific student approved by the teacher; the student then explicitly unmutes. The teacher can revoke that student's permission, which mutes an active mic and removes microphone publishing permission.
- Student UX: raise hand / request to speak. Teacher UX: per-student **Allow microphone** and **Revoke microphone** controls. Server checks teacher assignment/admin authority, active room participation, student identity/role and batch enrollment before changing LiveKit permissions. Student clients cannot edit their trusted role or microphone permission metadata.
- The recording template subscribes to teacher camera/microphone/screen-share and only those student microphone tracks with trusted server metadata `microphoneAllowed=true`. It never subscribes to student cameras or screen-share audio.
- These changes are committed on `feature/integrated-live-classroom-attendance` in draft PR #99. GitHub Quality run #1113 passed migration check, TypeScript, unit-test step, ESLint and build. Vercel did not create a Preview for the latest commit because the project reported a build-rate limit. The current per-student audio changes have not yet been deployed to Supabase Development; do not deploy the API lockdown without the matching frontend Preview because it would temporarily prevent student microphones in the existing UI.
- The latest head remains in draft PR #99, unmerged. Production Supabase and Vercel remain untouched. A fresh multi-participant acceptance test is still required before claiming the custom recording and permission flow works end-to-end.

## Earlier handoff update — December 31, 2026: LiveKit MP4 recording workflow

This update supersedes older recording notes later in this file where they conflict.

- Active implementation branch for the integrated live classroom: `feature/integrated-live-classroom-attendance`.
- PR #99 remains open, draft and unmerged. Do not merge, mark ready, or deploy Production without explicit approval. Production Supabase and Production Vercel remain untouched.
- User decision: **LiveKit creates a single MP4 file; staff download it to their computer, upload it manually to Google Drive, then paste the Drive link into the lecture's existing Watch recording field.** No Google OAuth, Gmail integration, or automatic Drive upload is wanted for this workflow.
- Temporary recording storage: private Cloudflare R2 bucket. LiveKit Egress writes an MP4 object; the signed download URL is issued only to staff authorized for that lecture. The UI and backend both require a saved Google Drive file link for that lecture before the temporary R2 object can be deleted.
- The Watch recording link field is now available for Live-only lectures that have the integrated classroom. Saving the Google Drive link uses existing protected delivery-source checks. Students still need active batch access, and lecture publication/release and delivery availability checks remain in force. Google Drive file sharing must also allow the intended students to view it.
- Supabase Development migration `live_classroom_recordings_r2_mp4` applied: adds `file_path` and `temporary_deleted_at`, and allows a file-path recording without an HLS playlist.
- Historical initial deployment versions were `livekit-recording` v2 and `livekit-webhook` v9; later Development rollout reached `livekit-recording` v5, `livekit-token` v11 and `livekit-webhook` v10 before this per-student microphone update. The current per-student permission code remains branch-only until Preview validation.
- Supabase Development Edge Function Secrets `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY` are configured. R2 S3 region is `auto`. Never paste these keys into chat, Git, browser code or Vercel frontend configuration.
- The private Development R2 bucket and secrets are configured. End-to-end MP4 and fresh teacher-only template acceptance still need testing. Set a short lifecycle expiration (for example, 14 days) as a backup for temporary files staff do not manually delete.
- No R2 recording/download/Drive-link student acceptance test has been completed yet. Do not describe the flow as end-to-end verified until it has been tested.
- Supabase Development migration `allow_live_lecture_recording_links` is also applied. It updates the student-safe delivery RPC so a published Live-only lecture can expose its saved Google Drive Watch link, while preserving enrollment, publication/release and availability-window guards.
- The previous Supabase HLS bucket/playback code remains as legacy support but is not the target for new classroom recordings. The existing separate lecture-video upload feature remains unchanged.


> **Purpose:** This is the canonical continuity file for future ChatGPT conversations.  
> Before making changes in a new chat, read this file and then verify the current `develop` branch head and latest deployment status.
>
> **Update rule:** Keep this file current after major architecture decisions, deployment changes, or completed feature milestones. Later explicit decisions override older notes.

## Repository and active branch

- Repository: `ashukla1707-beep/statistics-lover`
- Active development branch: **`develop`**
- Do not use `main` as the source of truth for ongoing feature work unless explicitly requested.
- Current verified branch heads (2026-10-04): `develop` = `5c85c41383ce22708a1e188492642f997390fce6`; `main` = `a7cf2408b6b4d74d47f0b5d584c7dc7cd1e45381`. `develop` is newer and remains the canonical implementation branch.
- Current handoff base before this documentation commit: `5c85c41383ce22708a1e188492642f997390fce6`
- Current focus at the 2026-12-31 handoff: **Integrated Live Classroom end-to-end attendance verification** on `feature/integrated-live-classroom-attendance`; attendance finalization is still pending a clean 6-minute student connection test. Batch lifecycle policy remains agreed but implementation is pending. The earlier Razorpay and Android checkpoints below remain historical/contextual unless separately resumed.

## Deployment

- **Current frontend deployment target: Vercel only.**
- Vercel team: **Statistics Lover**
- Vercel project: `statistics-lover`
- Development branch: `develop`; GitHub integration automatically creates Vercel Preview deployments for develop commits.
- `main` remains the production branch unless a later explicit release decision changes it.
- Stable develop alias remains `statistics-lover-git-develop-statistics-lover.vercel.app`.
- Cloudflare deployment automation was removed after the user explicitly decided to continue with Vercel only. The dormant `wrangler.jsonc` may remain for a future hosting switch but is not part of the active release path.
- Do not re-add or rerun Cloudflare deployment workflows unless the user explicitly changes this decision later.

## Backend and services

- Supabase is used for auth/data.
- Browser-visible Supabase configuration is already wired for the frontend.
- Video provider for the current Watch Recording implementation: **Google Drive**.
- Live provider configuration: Google Meet.
- Keep frontend hosting independent from auth/data/video architecture where practical.

## Watch Recording — current product decisions

### Google Drive playback

- Recordings currently use Google Drive preview/embed playback.
- Google Drive controls live inside a cross-origin iframe and cannot be directly styled or removed with our CSS.
- Google Drive serves a problematic mobile player on normal mobile-browser mode.
- Chrome's actual **Desktop site** mode gives the better desktop Google Drive player.
- A normal webpage cannot programmatically turn Chrome's Desktop site setting on.

### Mobile desktop-site gate

- On a browser detected as mobile mode, Watch Recording shows a **Desktop playback required** gate rather than loading the problematic Drive mobile player.
- User is instructed to enable **Desktop site / Request Desktop Website** and reload.
- This gate applies only to Watch Recording; the rest of Statistics Lover remains normal mobile UI.

### Branding overlay

- The Statistics Lover logo overlays the Google Drive popup/branding area.
- Logo overlay was enlarged to better cover the Drive popup button.
- Touch/mobile overlay size is currently large (96×96 in touch CSS) to cover the underlying Drive control.
- Desktop/base overlay is also larger than the original implementation.

### Custom fullscreen — current behavior

- Custom fullscreen is **phone/touch only**.
- It must **not appear on actual desktop computers**.
- On a phone, tapping custom fullscreen:
  1. enters fullscreen,
  2. requests **landscape orientation**,
  3. re-syncs player scaling after rotation for alignment.
- On fullscreen exit, the orientation lock is released.
- Orientation locking is best-effort: browsers that do not permit it still enter fullscreen normally.
- Actual desktops should use Google Drive's native fullscreen control instead.

### Latest relevant commits

- `8e1ef72` — phone-only custom fullscreen + landscape preference.
- `3e88881` — re-enabled custom fullscreen.
- `e15393d` — enlarged logo over Drive popup control.
- `e98d49c` — cleaned leftover JSX after temporary fullscreen-disable experiment.
- `3684ee7` — require desktop browser mode for recordings.
- `ef84cf8` — best visual alignment baseline for the custom fullscreen overlay before the later phone-only/orientation changes.

## Important rejected/abandoned approaches

- **Forced 1024px page viewport** for Watch Recording did not make Google Drive use its desktop player. It only made the outer page look desktop-sized while the Drive iframe still used mobile controls. This was reverted.
- Repeated pixel-by-pixel overlays over the native mobile Drive controls were fragile because Drive changes its control layout between playing/paused/mobile states.
- Do not reintroduce those abandoned hacks unless there is a new technical reason.

## Video storage / piracy discussion

- Existing video library is multiple TB, so a bulk migration away from Drive is not planned right now.
- Google Drive remains the current source.
- Main piracy limitation: if a Drive file is publicly available by link, the underlying Drive URL remains a weaker access boundary than the Statistics Lover enrollment check.
- Potential future deterrents:
  - disable Drive download/copy where applicable,
  - do not expose raw Drive links in the UI,
  - add moving per-student watermarking,
  - later move active videos to a stronger private delivery layer if needed.
- No player can fully prevent screen recording.

## Android direction

- The older plan to make the whole APK a WebView shell is **superseded** by Android checkpoint A3 below.
- The current application shell is a true native Android client (`SplashActivity -> NativeMainActivity`) and must remain native rather than reverting the entire app to a website wrapper.
- Google Drive recording delivery remains a special integration problem. If an embedded recording surface is needed later, keep any WebView/provider-specific player isolated to the recording experience rather than using it as the architecture for the whole app.
- Android real-device validation and the missing native teacher/admin editing workflows remain pending after the current web UI stabilization pass.

## General project working principles

- Treat the merged **Statistics Lover** project as the authoritative product history.
- Do not mix in the older Stat Archive project unless explicitly requested.
- Prefer clean reusable implementations over patch-on-patch fixes.
- Preserve prior UI/product decisions unless a later explicit decision changes them.
- When a deployment fails, inspect build/CI logs before changing code blindly.
- Continue feature work from `develop`.

## New-chat startup checklist

When continuing in a new chat:

1. Read this file.
2. Inspect current `develop` branch head.
3. Inspect latest Vercel `develop` deployment status.
4. Read the current files related to the requested feature before editing.
5. Follow the latest explicit decisions in this file and current code.
6. Update this handoff file after any major milestone or architecture decision.

## Immediate next state

At the latest verified handoff on **2026-10-04**:

- The staged platform audit is complete through **Stage 6**:
  - Auth/Roles: PASS;
  - Student: PASS;
  - Teacher: PASS after the scoped returning-RLS fix;
  - Content Manager: PASS;
  - Admin/Owner: PASS;
  - Production hardening/runtime: PASS.
- Android **1.0.41 / versionCode 42** is the authoritative APK baseline. Do not regress to recovered 1.0.15/16, 1.0.37, or the earlier experimental full-WebView wrapper line unless the user explicitly asks to revert.
- Razorpay integration is complete through **Stage 7C** on the Statistics Lover side:
  - backend order/webhook foundation exists;
  - web checkout is wired;
  - payment-domain acceptance passed;
  - rollout gate remains safely OFF.
- Razorpay activation is blocked only by external Test Mode configuration:
  1. set `RAZORPAY_KEY_ID`;
  2. set `RAZORPAY_KEY_SECRET`;
  3. set `RAZORPAY_WEBHOOK_SECRET`;
  4. configure the Test Mode webhook at `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/razorpay-webhook` for at least `payment.captured` and `payment.failed`;
  5. run one real sandbox payment and verify order -> payment -> receipt -> enrollment;
  6. only then set `commerce_razorpay_enabled=true`.
- Supabase leaked-password protection remains an external Auth configuration item because the connected project tools do not expose that setting.
- Production email/WhatsApp delivery infrastructure exists, but real delivery still depends on provider credentials/templates being configured.
- Vercel is the active frontend host. Latest verified `develop` deployment:
  - deployment `dpl_7y6tZKHaJdy6MFk11bvtQheb23XF`;
  - source commit `5c85c41383ce22708a1e188492642f997390fce6`;
  - state **READY**;
  - stable develop alias `statistics-lover-git-develop-statistics-lover.vercel.app`.
- Canonical `statistics-lover.vercel.app` currently serves the same built assets as that latest develop deployment:
  - JS `/assets/index-D4X7g2U9.js`;
  - CSS `/assets/index-Bt2CpQQC.css`;
  - Razorpay CSP origins are present;
  - manifest/PWA metadata are present.
- GitHub Quality run **37204654493** for current develop head `5c85c413...` completed successfully.
- Cloudflare deployment automation is not part of the active release path; continue with Vercel unless the user explicitly changes hosting direction.
- Next recommended work: configure Razorpay Test Mode secrets/webhook and run the real sandbox payment; in parallel continue real-device acceptance of Android 1.0.41.


### Teaching checkpoint — protected study material

- Supabase migration `learning_resources_foundation` applied successfully.
- Repository migration: `database/migrations/0014_learning_resources_foundation.sql`.
- Admin/content-manager workspace: `/admin/resources`.
- Student resources render at batch, subject, module and lecture scope.
- Resource links are released only through enrollment-gated RPC and support `release_at` scheduling.
- GitHub Quality passed and the `develop` Vercel preview deployed successfully.


### Teaching checkpoint — live delivery + teacher assignments

- Live/recorded delivery admin now manages `available_from` / `available_until` windows; student RPC enforcement already existed and is now fully exposed in admin UX.
- Scheduled live lectures prefill a practical availability window (15 minutes before start through 30 minutes after planned duration), still editable by staff.
- Supabase migration `teacher_assignments` applied and repository migration `0015_teacher_assignments.sql` added.
- Teacher permissions are server-authoritative and scoped to assigned batch/subject through RLS helpers.
- Admin/owner can grant teacher/content-manager roles and manage teacher assignments from `/admin/staff`.
- Teacher workspace is available at `/teacher`, with scoped delivery and resource tools.
- Teacher/staff layer passed GitHub typecheck, lint and build; latest develop Vercel preview is READY.


### Teaching checkpoint — attendance

- Supabase migration `lecture_attendance` applied; repository migration `0016_lecture_attendance.sql` added.
- One validated attendance record per lecture/enrollment with statuses present/absent/late/excused.
- Admin/owner and assignment-scoped teachers can load rosters and mark attendance; students can read only their own records.
- Attendance workspaces: `/admin/attendance` and `/teacher/attendance`.
- Student learning space shows attendance percentage/history.
- Attendance layer passed GitHub typecheck, lint and build; latest develop Vercel preview is READY.
- Supabase advisors currently show no new RLS security findings; leaked-password protection remains an Auth-level warning to address in final security hardening. Performance advisors also flagged several missing creator/marker FK indexes and multiple permissive RLS policies; these are scheduled for the final DB optimization pass.


### Teaching checkpoint — assignments & submissions

- Supabase migrations `assignments_and_submissions` and `teacher_scope_hardening` are applied; repository migrations `0017_assignments_and_submissions.sql` and `0018_teacher_scope_hardening.sql` are committed.
- Assignments can be scoped to batch, subject, module or lecture with release/due dates, late-submission rules, score limits and draft/published/archive status.
- Student submissions are private and stored in the non-public `assignment-submissions` Supabase Storage bucket (25 MB file limit), with student-owned upload paths and protected signed access.
- Student workflow: `/learn/:batchId/assignments` supports response text, attachment upload, draft saving, submission/resubmission while open, and viewing grades/feedback.
- Staff workflow: `/admin/assignments`; teacher workflow: `/teacher/assignments`. Staff can publish assignments, review submissions, open protected attachments and grade/return work.
- Teacher scope hardening separates batch read access from whole-batch management, preventing subject-only teachers from publishing/editing batch-wide resources or assignments.
- Assignment layer passed GitHub typecheck, lint and build. Latest develop Vercel deployment for commit `aa8d806d5e381aa4035c636bb4ab36fe9ab7ff7e` is READY.
- Supabase security advisor has no new database/RLS security findings; leaked-password protection remains the known Auth-level warning for final hardening.


### Assessment checkpoint C1 — question bank

- Supabase migrations `assessment_question_bank` and `assessment_question_bank_save_rpc` applied; repository migrations `0019_assessment_question_bank.sql` and `0020_assessment_question_bank_save_rpc.sql` committed.
- Question bank supports single-choice, multiple-choice, numeric and short-text questions with difficulty, marks, negative marks, explanations and draft/published/archive lifecycle.
- Correctness data is kept in staff-only option/key tables; students have no direct table access to `is_correct`, numeric keys or expected text answers.
- Atomic RPC saves question + options/key in one transaction and validates answer shape before commit.
- PYQ metadata fields (source type/label/year) are present for the later PYQ assessment integration layer.
- Workspaces: `/admin/questions` for content-manager/admin/owner and `/teacher/questions` for assignment-scoped teachers.
- GitHub Quality passed for develop commit `61de69552e888f6f2339bff2a69a1781061edef2`; Vercel develop alias is READY.
- Next assessment checkpoint: C2 Test & Section Builder.


### Assessment checkpoint C2 — test & section builder

- Supabase migration `assessment_test_builder` applied; repository migration `0021_assessment_test_builder.sql` committed.
- Staff can create subject-scoped or whole-batch tests with draft/published/archive lifecycle, total duration, max attempts, shuffle settings and instructions.
- Tests contain ordered subject-specific sections; each section contains reusable Question Bank questions with test-specific marks and negative marks.
- Database validation prevents cross-batch subjects, cross-subject question placement and archived question insertion.
- Subject teachers can build subject tests; only whole-batch-assigned teachers can manage whole-batch tests.
- Workspaces: `/admin/tests` and `/teacher/tests`.
- C2 GitHub Quality passed on develop. Next checkpoint: C3 scheduling and student assignment windows.


### Assessment checkpoint C3 — scheduling & assignment

- Supabase migration `assessment_test_scheduling` applied; repository migration `0022_assessment_test_scheduling.sql` committed.
- Published tests can have one or more active exam windows with open/close timestamps, result-release policy, and batch-wide or selected-student audience.
- Selected-student schedules are validated against active enrollments in the test batch.
- Staff/teacher workspace: `/admin/test-schedules` and `/teacher/test-schedules`.
- Student discovery page: `/learn/:batchId/tests`; only active schedules assigned to the authenticated enrollment are returned by the protected RPC.
- Result policies supported in schema: immediate, after close, scheduled and manual.
- C3 GitHub Quality passed on develop. Next checkpoint: C4 student test-taking with secure resumable attempts.


### Assessment checkpoints C4–C5 — test-taking, attempts, scoring & results

- Supabase migrations `assessment_attempt_foundation` and `assessment_scoring_results` applied; repository migrations `0023_assessment_attempt_foundation.sql` and `0024_assessment_scoring_results.sql` committed.
- Starting a test validates active enrollment, schedule audience/window and max-attempt limits, then creates or resumes a timed attempt.
- Each attempt snapshots question prompt/type, section/order, marks/negative marks, answer key and options so later Question Bank edits cannot change an in-progress or completed attempt.
- Student payload RPC deliberately omits correctness flags and answer keys; direct attempt snapshot tables are staff-only under RLS.
- Student runner route: `/learn/:batchId/test/:scheduleId` with question palette, timer, answer persistence, save/exit, resume and submission.
- Server-side scoring handles exact single/multiple-choice matching, numeric tolerance, normalized short-text answers, negative marking, unanswered counts and total/max score.
- Result visibility follows schedule policy: immediate, after close, scheduled or manual. Manual release controls are available in Test Scheduling.
- Released results include safe per-question review, correct answers and awarded marks only after policy allows release.
- C4/C5 frontend and database commits pass GitHub typecheck, lint and build. Next checkpoint: C6 performance analytics.


### Assessment checkpoint C6 — performance analytics

- Supabase migration `assessment_performance_analytics` applied; repository migration `0025_assessment_performance_analytics.sql` committed.
- Staff/teacher test analytics are derived from finalized immutable attempt snapshots and include attempt/student counts, average/high/low percentages, per-question accuracy/average awarded marks, and recent student attempts.
- Student analytics expose only results whose schedule release policy currently permits visibility; unreleased scores are excluded from the analytics RPC.
- Student performance includes overall released-attempt average/best score, correct/incorrect/unanswered totals, subject-level score/accuracy, and released result history.
- Duplicate selected-option IDs are rejected server-side before MSQ scoring to prevent malformed/malicious answer arrays from affecting exact-set scoring.
- Workspaces: `/admin/test-analytics`, `/teacher/test-analytics`, and `/learn/:batchId/performance`.
- C6 GitHub Quality passed on develop commit `eff3934c8f70e9dfbd20c353d0758ca2ad238d26` (typecheck, lint, build).
- Deployment note: the Vercel connector currently resolves the stable develop alias to older commit `0347d050...` despite later GitHub CI success; latest preview deployment must be resynchronized/verified before release.
- Next assessment checkpoint: C7 PYQ assessment integration.


### Assessment checkpoint C7 — PYQ integration / Assessment layer complete

- Test Builder now carries Question Bank source metadata through saved test placements so existing tests can report their PYQ question count.
- Builder question picker supports All / Original / PYQ filtering and PYQ year filtering; source label/year are visible for both selected and available questions.
- One-click `+ PYQ test` starts a PYQ-focused practice-test workflow while retaining normal subject/batch sections, scheduling, secure runner, scoring and analytics.
- PYQ questions use the same protected answer-key, immutable-attempt snapshot, result-release and performance-analytics pipeline as original questions.
- C7 GitHub Quality passed on develop commit `61fbdb6c6928156c04709070d9d7c58736cb6dca` (typecheck, lint, build).
- Assessment execution-plan items C1–C7 are complete. Next layer: D Commerce & Communication, beginning with orders/payments/provider adapter and enrollment activation.
- Vercel stable develop alias remains known to lag behind current GitHub develop and must be resynchronized before release acceptance.


### Commerce checkpoint D1 — orders, payments, coupons, receipts & enrollment activation

- Supabase migration `commerce_orders_payments` applied and repository migration `0026_commerce_orders_payments.sql` committed.
- Commerce uses server-authoritative `batch_offers` pricing in minor currency units; browser clients never decide the paid amount or enrollment entitlement.
- Orders snapshot subtotal, discount, coupon, currency and payment provider. Coupons support percent/fixed discounts, time windows, minimum order, max discount, global redemption caps and per-user limits.
- Verified payment events are idempotent by provider/event ID. The provider-neutral service-role endpoint `record_verified_commerce_payment` is the adapter boundary for a future Razorpay/Stripe/external webhook; a live third-party gateway is not configured yet because no provider has been selected.
- Admin/owner can verify a manual payment from `/admin/commerce`; successful verification atomically marks the order paid, activates/updates the enrollment and creates a receipt snapshot.
- Public Store: `/store`. Authenticated order history: `/orders`. Header/dashboard now link to these workflows.
- Admin Commerce manages batch pricing, coupons and latest orders/payments. Student order creation cannot mark its own payment as verified.
- Migration `commerce_security_hardening` applied after Supabase advisor review: public offer discovery now uses SECURITY INVOKER, provider payment recording is service-role only, the admin manual-payment wrapper is invoker-safe, the order-offer FK is indexed, and Commerce write policies no longer create duplicate permissive SELECT policies. Repository migration `0027_commerce_security_hardening.sql` is committed.
- Supabase security advisor after D1 reports only the pre-existing Auth leaked-password-protection warning; no Commerce-specific security warnings remain.
- GitHub Quality passed for Commerce styling commit `e81e94ea5f5ff631b9ada8b75646b0f0744b4ac3` and Store/My Orders commit `edb49d1503e172ccb183adc38f2b0cf07004c34b` (typecheck, lint, build).
- Latest Vercel deployment surfaced by the connector is READY for Commerce styling commit `e81e94ea...`; Store/My Orders commit was CI-green but had not yet surfaced in the connector at this checkpoint.
- Next: D2 announcements, in-app notifications, then email/WhatsApp adapter hooks.


### Communication checkpoint D2 — announcements & notifications

- Supabase migration `announcements_in_app_notifications` applied and repository migration `0028_announcements_in_app_notifications.sql` committed.
- Announcements support global, batch and subject scope, draft/published/archive lifecycle, scheduled publish time and expiry. Subject/batch scope is validated server-side.
- Admin/content-manager workspace: `/admin/announcements`. Assignment-scoped teacher workspace: `/teacher/announcements`; teachers cannot publish global announcements.
- Publishing an announcement generates private per-student in-app notifications for eligible active students. Student inbox: `/notifications`, with unread/read state and mark-all-read.
- Supabase migration `notification_channel_outbox` applied and repository migration `0029_notification_channel_outbox.sql` committed.
- Students can manage email/WhatsApp delivery preferences; email defaults enabled and WhatsApp is opt-in. WhatsApp delivery requires a phone number on the profile.
- External email/WhatsApp notifications are queued in a service-role-controlled outbox with retry/attempt state; browser clients cannot read or mutate other users’ deliveries.
- Supabase Edge Function `notification-dispatch` version 1 is deployed ACTIVE with JWT verification plus an explicit service-role-token check. It implements Resend email delivery and Meta WhatsApp Cloud API template delivery, then completes/fails outbox rows through service-role-only RPCs.
- Required release-time external configuration for those channels: `RESEND_API_KEY`, `EMAIL_FROM`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, approved `WHATSAPP_TEMPLATE_NAME`, and optional template language/Graph version. Until configured, in-app notifications are fully operational while external-channel jobs remain dormant.
- Supabase security advisor after D2 reports only the pre-existing leaked-password-protection Auth warning; no announcement/notification-specific security warnings remain.
- GitHub Quality passed for announcement foundation `bccc7d7851acd9ed7bd4a7247803791f4ca6565f`, announcement/inbox UI `c321ef761025fc7e44a9854a09755bc732030db6`, and channel-outbox UI `0aa7ceefcdc4858d58e45d2b8dd1a6a0e038e765`.
- Layer D feature implementation is complete except for live external email/WhatsApp provider credentials/template verification, which is an external release configuration dependency.
- Next product layer: E1 student dashboard completion.


### Product checkpoint E1 — student dashboard complete

- Student dashboard now aggregates real enrolled batches, upcoming/live lecture actions, scheduled tests, released assignments, attendance summaries, pending orders and unread notification counts.
- Dashboard uses existing enrollment-gated/scoped services and `Promise.allSettled` per batch so one failing widget does not blank the whole portal; partial refresh failures are surfaced non-destructively.
- Course cards link directly to learning space and performance; live lecture actions use protected delivery-action URLs; tests, assignments, orders and notification inbox are directly reachable.
- Responsive dashboard styling is in `src/styles/dashboard.css`.
- Initial E1 commit `98ad3963...` exposed a React purity lint on render-time `Date.now()`; fixed in `1aeb15e47773bdb7f12399ce1d1f397c452ae4b7` using stable state initialization.
- E1 final GitHub Quality passed typecheck, lint and build on `1aeb15e47773bdb7f12399ce1d1f397c452ae4b7`.
- Next: E2 teacher dashboard completion.


### Product checkpoint E2 — teacher dashboard complete

- Teacher workspace now functions as a scoped operations dashboard rather than only a navigation grid.
- Dashboard aggregates active teacher assignments, assigned batches/subjects, upcoming lectures, published assignments/tests, announcement count and direct links to delivery/resources/attendance/assignments/question bank/tests/scheduling/analytics/announcements.
- Aggregation begins with `teacher_assignments` under teacher RLS and only follows data returned within those scopes; whole-batch vs subject-only access remains server-authoritative.
- Partial widget failures are non-destructive and surfaced without exposing broader admin data.
- Responsive styling is in `src/styles/teacher-dashboard.css`.
- Initial E2 commit `38b79495...` failed only because of an unused TypeScript import; fixed in `ffa9b3921bcc35b3e4873b58ab11f44b241f32b3`.
- E2 final GitHub Quality passed typecheck, lint and build on `ffa9b3921bcc35b3e4873b58ab11f44b241f32b3`.
- Next: E3 admin operations dashboard.


### Product checkpoint E3 — admin operations dashboard complete

- New role-aware admin overview is available at `/admin/overview` and is now the primary Admin entry point from the header/student dashboard.
- Content-manager/admin/owner users see academic delivery, upcoming lecture, assessment and announcement KPIs; admin/owner additionally receive active-enrollment, pending-order and staff-role counts.
- Sensitive enrollment/commerce/staff queries are not issued for content managers, so restricted operational data is not fetched merely to render unavailable cards.
- Quick actions link to academics, content, assessments, communication, enrollments, commerce and staff according to role.
- E3 GitHub Quality passed on develop commit `27a3fb534663f0a0b7389c94c2078f25b07f2a34` (typecheck, lint, build).
- Next: E4 shared search/filter/pagination controls across long management lists.


### Product checkpoint E4 — search, filter and pagination complete

- Added shared reusable collection controls in `src/features/admin/CollectionControls.tsx` with render-pure pagination, page-size selection, result counts and search toolbar.
- Applied high-volume management controls to Staff, Students/Enrollments, Question Bank, Commerce Orders, Tests, Resources and Assignments.
- Existing contextual filters (course/batch/subject/module/lecture/source/status) are preserved and compose with text search rather than replacing scope controls.
- React lint initially rejected effect-driven pagination resets; the hook was redesigned to derive page state from a reset key with no synchronous setState effects.
- Final E4 GitHub Quality passed on `249b37d7d6810563854ed03e42f7fba85b77da76` (typecheck, lint, build).
- Next: E5 audit logs and operational settings.


### Product checkpoint E5 — audit logs & settings complete

- Supabase migration `audit_logs_app_settings` applied and repository migration `0030_audit_logs_app_settings.sql` committed.
- Critical operational changes on courses, batches, profiles, enrollments, teacher assignments, assignments, tests/schedules, commerce and announcements now emit immutable audit events with actor/action/entity metadata and changed-column names only; full private row snapshots are intentionally not stored.
- Admin/owner Audit workspace: `/admin/audit`, with search, entity/action filters and shared pagination controls.
- Admin/owner Settings workspace: `/admin/settings`, managing non-secret operational values only. Provider/API secrets remain outside browser-visible data.
- Settings updates are themselves audited.
- Initial E5 frontend commit `20ec1e33...` had one missing parenthesis in the settings state initializer; corrected in `6f91e612cd9bd21224f592127dfa6cd323121491`.
- Supabase migration `audit_settings_security_hardening` applied and repository migration `0031_audit_settings_security_hardening.sql` committed: settings RPCs now use SECURITY INVOKER, admin/owner update rights are enforced by RLS, and anonymous settings RPC execution is removed.
- Supabase security advisor after E5 reports only the pre-existing Auth leaked-password-protection warning; no audit/settings-specific findings remain.
- E5 final GitHub Quality passed typecheck, lint and build on `6f91e612cd9bd21224f592127dfa6cd323121491`.
- Next: E6 accessibility, responsive and error-state pass.


### Product checkpoint E6 — accessibility, responsive and error-state pass complete

- Added keyboard skip navigation and route-level focus management to move focus to the main content region after navigation.
- Mobile navigation now closes on Escape and returns focus to the menu trigger; the toggle exposes a dynamic accessible label.
- Added global :focus-visible treatment, screen-reader-only utility, reduced-motion hardening, coarse-pointer touch-target minimums, mobile form font sizing, responsive nav overflow handling and disabled-control affordances.
- Added a top-level React error boundary with a user-facing reload/home fallback instead of an unhandled blank screen.
- Replaced wildcard redirect with a proper 404 page.
- E6 GitHub Quality passed typecheck, lint and build on `8d4a82f663b3afdb9e43fadf19a3aad990e6c1f7`.
- Next: E7 PWA and performance optimization.


### Product checkpoint E7 — PWA & performance complete

- Added installable web manifest, service-worker registration and a conservative same-origin cache strategy for the static shell and versioned assets; authenticated/API requests are not intercepted.
- Added Vercel cache headers for hashed assets, brand assets, manifest and revalidated service worker.
- Converted heavy product/admin/student routes to React lazy imports behind a shared Suspense fallback.
- Vite build now separates React/router and Supabase vendor chunks with Vite 8-compatible manual chunking.
- Initial PWA commit `689b2c4e403918d7831b3a5499c443ec8a218bcb` failed because the chunk configuration used an incompatible form for Vite 8; fixed in `62fc55e6dcfd32a2914374be5a0e12e2eb8923d1`.
- E7 final GitHub Quality passed typecheck, lint and build on `62fc55e6dcfd32a2914374be5a0e12e2eb8923d1`.
- Product layer E is complete. Next: F1 security audit.


### Product checkpoint E7 — PWA & performance complete

- Added dependency-free PWA metadata and a production service worker with same-origin static-asset caching plus navigation offline fallback. Authenticated/API/provider traffic is not cached; cross-origin Google Drive/Supabase traffic is bypassed.
- Fixed the broken favicon reference from a non-existent SVG to the existing Statistics Lover JPG and added manifest/apple-mobile metadata.
- Added route-level React lazy loading for heavy student/admin/teacher screens and Vite vendor chunking for React and Supabase.
- Vercel cache headers now mark hashed `/assets/*` immutable while forcing `sw.js` revalidation.
- Build output after code splitting: core app chunk ~44.43 KB / 9.25 KB gzip; heavy feature pages are separate ~2.7–17.9 KB chunks; React vendor ~73.26 KB gzip and Supabase vendor ~55.01 KB gzip for long-term caching.
- Initial E7 commit `689b2c4...` hit Vite 8 manualChunks typing; corrected in `62fc55e6dcfd32a2914374be5a0e12e2eb8923d1`.
- E7 final GitHub Quality passed typecheck, lint and build on `62fc55e6dcfd32a2914374be5a0e12e2eb8923d1`.
- Vercel preview deployment for the latest commits is currently blocked by the project’s Vercel `build-rate-limit` status, not by application build errors. A clean preview deployment and PWA file smoke check remain mandatory in F release verification once the rate limit clears.
- Product-completion layer E is now implemented. Next: F1 RLS/privilege/browser-secret/provider-link audit.


### Release checkpoint F1 — security audit complete

- All public application tables currently have RLS enabled.
- Supabase security advisor reports only the Auth leaked-password-protection warning; no database/RLS/service-role findings remain.
- Browser production configuration contains only the Supabase publishable client key and provider selections; no service-role, Resend, WhatsApp or payment-provider private credentials are browser-exposed.
- Notification provider credentials are read only inside the service-role-gated Supabase Edge Function.
- Students cannot directly SELECT raw lecture/resource source tables or assessment answer-key tables; those policies are restricted to scoped teachers/staff/admins.
- Student lecture/resource action URLs are returned only through enrollment-gated, release/availability-aware RPCs. Google Drive recording references are normalized to preview URLs. Authorized browser clients can still observe the final playback URL, which is an inherent limitation of browser-delivered Drive playback rather than an RLS bypass.
- Assignment submission storage remains private with owner/scoped-staff policies.
- Added Vercel browser hardening headers: CSP, frame blocking, no-sniff, strict referrer policy and restricted camera/microphone/geolocation permissions.
- Corrected production build marker to `VITE_APP_ENV=production`.
- Security hardening GitHub Quality passed on `d4e8b59d5d6f42cf06be20499c6fd59d52516c40`.
- External release setting still required: enable Supabase Auth leaked-password protection from the Supabase Auth dashboard/API when accessible.
- Next: F2 data-integrity audit.


### Release checkpoint F2 — data-integrity audit complete

- Ran a consolidated live anomaly scan across enrollment uniqueness/windows, teacher scope/windows, learning-resource/assignment scope, assessment scope/sections/questions/schedules/audience, attendance batch alignment, announcement scope/windows, offer/coupon/order math, paid timestamps and receipt snapshots.
- All 20 anomaly classes returned zero rows/issues.
- Verified cross-table invariants are enforced by database validation triggers for teacher assignments, learning resources, assignments, test scope/sections/questions/audience, attendance and announcements.
- Verified core uniqueness/check/foreign-key constraints for enrollment, assessment, commerce and teaching entities.
- Added migration `receipt_integrity_constraints` / repository migration `0032_receipt_integrity_constraints.sql` so receipt snapshots independently enforce currency format, nonnegative amounts, discount caps and arithmetic equality instead of relying only on trusted server creation.
- Next: F3 cross-role acceptance scenarios.


### Release checkpoint F3 — cross-role acceptance complete

- Used an existing active student identity inside rollback-only transactions and temporarily swapped app roles so no permanent account or permission changes were made.
- Student-only: active enrollment/batch access succeeds; direct raw delivery sources, assessment answer keys, audit logs and app settings return no rows.
- Subject-scoped teacher: teacher role and subject access succeed; scoped lecture delivery source is readable; whole-batch management remains false; audit/settings stay inaccessible.
- Content manager: academic/content delivery data is accessible; admin/owner scope remains false and audit/settings stay inaccessible.
- Admin and owner: admin scope is true and audit/settings are readable.
- Suspended account: active-user check, batch access, published subject visibility and notification visibility are all denied.
- Frontend route guards already mirror this split: teacher routes require teacher role; admin-sensitive commerce/enrollment/staff/audit/settings routes require admin/owner; content management routes permit content-manager/admin/owner.
- This matrix also closes the Teaching-layer acceptance-test item because it verifies student access, teacher subject scoping and whole-batch management denial under live RLS.
- Next: F4 production migration/build/deployment verification.


### Release checkpoint F4 — production migration/build verification complete

- Repository contains 33 SQL migration files and live Supabase migration history contains the corresponding 33 named migrations through `receipt_integrity_constraints`.
- Current develop head passed GitHub Quality (typecheck, lint, build).
- Vercel deployment for develop commit `3aae0da6eadf612fe5b203747d65d0bb64a5240d` is READY and owns the stable alias `statistics-lover-git-develop-statistics-lover.vercel.app`.
- Stable alias and raw deployment return identical built asset hashes.
- Deep SPA routes `/store` and `/login` return HTTP 200 through the rewrite.
- `/manifest.webmanifest` and `/sw.js` return HTTP 200 with the expected cache policies.
- Browser security headers, including CSP, no-sniff, referrer policy and frame denial, are present on the deployed response.
- Next: F5 compare/release develop to main, subject to the remaining external release-settings dependencies already documented.


### Android checkpoint A1 — installable test APK built

- Added standalone native Android project under `android-app/` with application ID `com.statisticslover.app.debug` for debug builds.
- Debug APK loads the current verified develop site `https://statistics-lover-git-develop-statistics-lover.vercel.app`; release build configuration targets `https://statistics-lover.vercel.app`.
- Recording route `/learn/:batchId/lecture/:lectureId` switches only that page to a desktop Chrome user agent, then restores the normal mobile WebView user agent after leaving the recording route.
- Native fullscreen uses immersive landscape orientation and restores portrait on exit.
- Android `FLAG_SECURE` is enabled to block normal screenshots/screen recording of the app window as a deterrent; this is not DRM and cannot prevent external-camera/rooted-device capture.
- File chooser support is enabled for assignment uploads. External links such as Google Meet open in the appropriate external app/browser.
- Cleartext HTTP is disabled; SSL errors are cancelled instead of bypassed.
- GitHub workflow `.github/workflows/android-apk.yml` builds and uploads a signed debug APK.
- Android commit `a1ed680e76db151f1cbaf4686f6f76b2b1331024` passed both Android APK workflow run `37127723234` and repository Quality workflow run `37127723208`.
- Generated debug APK SHA-256: `665d5716bd05e113faa6e000722c8fdda372a0c20db8174643891bfdd60afd9c`.
- Next Android step: install on a real phone and validate login/session persistence, recording desktop-UA behavior, fullscreen landscape, assignment file upload, external Meet links, back navigation, and screenshot blocking before production signing.


### Android checkpoint A2 — Stat Archive-style shell build complete

- Rebuilt Statistics Lover Android using the same architecture style as the existing Stat Archive Android app after inspecting `ashukla1707-beep/statarchive-android`.
- Added AndroidX/AppCompat/Core SplashScreen dependencies and enabled AndroidX in the Android project.
- Native launch stack now owns the cold-start splash and keeps it visible until the React app has actually rendered, rather than exposing a blank/basic WebView launch.
- Added a dedicated Statistics Lover WebView data profile, proper Android system-inset handling, Android Back dispatcher behavior, persistent cookies/session handling, trusted-host routing and native app-mode injection.
- Recording route still switches only Watch Recording to a desktop Chrome user agent; fullscreen remains immersive landscape and returns to portrait on exit.
- Assignment uploads use the Android file picker; external links such as Google Meet open outside the app; FLAG_SECURE remains enabled.
- The product UI remains web-driven inside the native shell, matching Stat Archive's architectural model rather than being a full native-screen rewrite.
- Initial Stat Archive-style commit `d187554acf8054eac3c34604e22be0bf395b7035` failed Android compilation because AndroidX mode was not enabled; fixed in `99bfafb34aebabfaa423b2e1ae5795c222a2fd79`.
- Android APK workflow run `37128489532` and normal Quality workflow run `37128489574` both passed.
- Workflow artifact digest: `sha256:4cd7cb096b7fb6846f54f5e2573a28c1a3a4d892cdcce6ffb9f33b549e4e4ab7` (ZIP). Extracted APK SHA-256: `e1321e2e4f39145d06222ee3e77113d349b27829b4924018d96062f56c74fa28`.
- Next Android step: install this A2 APK on the real phone and validate launch/splash feel, login persistence, normal navigation, Watch Recording desktop-UA behavior, fullscreen landscape, uploads, external Meet links and screenshot blocking. If the user means a fully native-screen app rather than Stat Archive-style shell behavior, that is a separate larger rewrite.


### Android checkpoint A2 — Stat Archive-style app-first shell

- User feedback showed the first Android APK still felt like the public website because it launched the marketing Home route.
- Verified the reference Stat Archive APK architecture from `ashukla1707-beep/statarchive-android`: it is also WebView-based, but uses an AndroidX/AppCompat native shell, native splash/launch readiness, dedicated WebView profile, Android back handling, file handling and APK/PWA-specific presentation behavior.
- Statistics Lover Android was upgraded to the same architecture style: `StatisticsLoverApplication`, `LaunchReadyActivity`, AndroidX/AppCompat/Core SplashScreen, safe system insets, dedicated WebView profile, native Back dispatcher, native file chooser, secure fullscreen/orientation handling and app-only DOM mode.
- APK launch target is now `/dashboard`, not the public Home page. Logged-out users are redirected by the existing auth guard to Login; authenticated users land directly in Dashboard.
- Inside Android app mode, the public marketing footer and Home-section navigation are suppressed, the header is compact, and tapping the Statistics Lover brand returns to Dashboard. The normal website is unchanged.
- Recording route still switches only `/learn/:batchId/lecture/:lectureId` to desktop Chrome UA and fullscreen enters immersive landscape.
- AndroidX build blocker was fixed with `android.useAndroidX=true` in `android-app/gradle.properties`.
- App-first commit `e512a46be397787021bc6ea46babcf60c90c6d68` passed Android APK build/verification/upload in workflow run `37128754777`.
- App-first APK artifact SHA-256 (GitHub zip): `797bf5a3e39e90cb7e052d3812e8227d11e78f4785fb8f2f865674ffba98eeb8`.
- Extracted APK SHA-256: `c362630e985019c84f0a952b651cc2c1a6e4709accfa1db442fab83272114e1b`.
- Next: install this A2 APK on the real Android phone and validate that startup lands in Login/Dashboard rather than marketing Home, then validate session persistence, recording desktop-UA/fullscreen landscape, assignment uploads, external Meet routing and screenshot blocking.

### Android checkpoint A3 — true native client build complete

- User explicitly rejected the WebView-based A1/A2 builds, so Android direction changed to a true native client.
- The Android launcher now uses `SplashActivity -> NativeMainActivity`; obsolete `MainActivity` and `LaunchReadyActivity` WebView activities were deleted from the Android source tree.
- Native screens now include sign-in, dashboard, enrolled courses, native subject/module/lecture hierarchy, notification inbox, orders, store/order creation, teacher scope and role-aware operations shell.
- Google Meet/Google Drive lecture actions open as external provider links; the Statistics Lover website itself is not loaded inside an Android WebView.
- Added Supabase Edge Function `native-api` (ACTIVE, verify_jwt=false) as the mobile API. It uses the anon client plus the user's own JWT for RLS-protected operations; service-role access is not used for normal native user data.
- Android session state is stored locally and the native API client supports token refresh.
- Android `FLAG_SECURE` remains enabled as a screenshot/screen-recording deterrent.
- Final WebView-free Android head `9a4bd97495a2cc074eddcebc7dc1171c5e1ab1ea` passed repository Quality workflow and Android APK workflow run `37130958520`.
- GitHub APK artifact id `11277210361`; artifact ZIP digest `sha256:9783bf3e20ff69eedf2c0170e9df3fc9d885e622fc70b96ccaf5cac025fbf318`.
- Extracted APK SHA-256: `c72b271f93ae25b991d64cb4fcf2525ac111adb02cb8f53a22f1e8d7f62e549f`.
- Next: install A3 on a real phone and validate native login/session restore, course learning hierarchy, inbox/orders/store, provider action routing and role-specific screens. Teacher/admin edit workflows remain the next native Android layer after device validation.


### UI stabilization checkpoint — Home, responsive shell & navigation

- Replaced the obsolete public Home foundation copy with current product-facing content for courses/batches, student dashboard, live/recorded learning, tests/performance, assignments/resources and PYQ/study-resource workflows.
- Home CTAs now route to the real Store and Student Login; public section IDs/navigation were simplified to Home, Platform, Assessments, PYQs & Resources and About.
- Repaired Footer links that still targeted removed Home anchors; footer Platform links now use the real Store, Assessments, Resources and Student Login destinations.
- Authenticated Header no longer renders the full marketing navigation alongside account/role links. Medium/tablet layouts now switch to the hamburger navigation at 1180px to prevent the branding/navigation collision seen in user testing.
- Added `src/styles/responsive.css`, imported last, as a cross-product responsive safety layer: flex/grid children receive `min-width: 0`, text/buttons can wrap safely, common action groups wrap, narrow learning/dashboard/assignment actions stack full-width, KPI helper text no longer forces nowrap overflow, and tablet/narrow card headings/actions collapse predictably.
- Added reusable `BackLink` with a dedicated arrow element and applied it to student learning/tests/performance/assignments/results, teacher dashboard, and teacher-mode admin workspaces so back arrows align consistently with their labels.
- Service-worker static cache advanced to `statistics-lover-static-v7` so the stabilized shell is not held behind an old cached UI.
- GitHub Quality passed typecheck, lint and build on `bd14eac3b6ce9c81a973cde5995dc68ca6a8e3d9`. Earlier transient CI failures during the BackLink refactor were only unused-import errors on intermediate commits and were resolved by the final green head.
- The prior Vercel preview lag is resolved. The stable develop alias now serves the stabilized build; automated smoke checks return HTTP 200 for Home, Store, Login and Dashboard SPA routes, and the deployed CSS contains the 1180px header breakpoint, reusable back-link styles and learning-action responsive rules.
- Remaining UI acceptance is visual/real-device only: authenticated phone/tablet screenshots should still be checked for any screenshot-specific regressions as they are reported, but the deployed web baseline is no longer blocking Android A3 work.


### Deployment checkpoint — Cloudflare selected as current frontend target

- User explicitly changed the near-term deployment plan: use **Cloudflare now** and return to Vercel later.
- Added GitHub Actions workflow `.github/workflows/cloudflare-deploy.yml` on develop commit `40441488ec4a33dadd7b720408a0315e0b5a78e2`.
- The workflow builds and verifies the frontend in GitHub Actions, then runs `npx --yes wrangler@4 deploy` against the existing `wrangler.jsonc` static-assets Worker configuration. This intentionally bypasses the previously unreliable Cloudflare Workers Builds Git integration.
- Workflow run `37162214830` passed install, typecheck, lint and Vite build, then stopped at the credential guard because `CLOUDFLARE_API_TOKEN` is missing from GitHub repository secrets. `CLOUDFLARE_ACCOUNT_ID` is also unset.
- No Cloudflare deployment is being claimed yet. The deployment is **wired but blocked on Cloudflare authentication**.
- After the user reported adding the credentials, Cloudflare Deploy run `37162329262` was re-run (attempt 2). Install/typecheck/lint/build all passed again, but GitHub Actions still received an empty `CLOUDFLARE_API_TOKEN` and empty `CLOUDFLARE_ACCOUNT_ID` at the credential check. This means the values are not currently available to the workflow as GitHub **Actions repository secrets** (for example, they may have been added under a different secret store/category or with different names).
- Safe unblock: add `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` as GitHub repository secrets, then rerun the Cloudflare Deploy workflow. Never commit those credentials.
- Vercel remains connected but should not be used as the current acceptance target until the user explicitly switches back.


### Deployment checkpoint — Vercel-only path restored

- User explicitly ended the Cloudflare attempt and decided to use **Vercel only** for frontend deployment.
- The temporary GitHub Actions Cloudflare deploy workflow was deleted on commit `333a3fab6ae53eb4edb9a7474c320e09d4fa5e63`.
- `docs/DEPLOYMENT.md` was restored to a Vercel-only release policy on `fb6ca399601297b19823e0d55e31b2a4018ba9f3`.
- The existing Vercel Git integration is healthy and is again the authoritative deployment path for `develop`.
- During the Cloudflare experiment, Vercel continued to catch up automatically; the develop branch produced READY preview deployments through commit `b9504a1450a0fb8861b89b691ab1f340dff8cfe3`.
- Cloudflare credentials/workflows should not be revisited unless the user explicitly asks to switch away from Vercel later.
- Next deployment task: wait for the latest Vercel preview created from the current documentation/policy commits, verify the stable develop alias, then use that deployment for mobile/tablet/desktop UI acceptance.


### Android checkpoint A3.1 — dedicated native recording activity

- Added a dedicated Android `RecordingActivity` for authorized Google Drive recording actions while keeping the rest of the A3 app true-native. The Statistics Lover website is still not used as the Android application shell.
- Verified the live Supabase `native-api` learning action still calls `get_batch_delivery_actions`; the RPC returns `lecture_id, action_kind, provider, action_url, label`, matching the Android routing contract.
- `LearningScreen` now preserves and renders **multiple actions per lecture** instead of overwriting one action in a single-value map. This prevents Hybrid/live+recorded lectures from losing one of their actions.
- Google Meet and non-Drive provider actions still open externally. Only `watch + google_drive` is routed to the dedicated recording activity.
- Recording playback uses an isolated Android WebView with a desktop Chrome user agent, wide viewport, JavaScript/DOM storage and HTTPS-only app configuration so Google Drive can serve its desktop-style preview inside the recording screen.
- Added a **Statistics Lover custom fullscreen control**. Normal mode keeps the custom button over the lower-right provider fullscreen area; native fullscreen hides the toolbar/system bars, locks to sensor landscape and moves the Exit Fullscreen control to the upper-right so Drive's bottom playback controls stay visible.
- If Google Drive itself requests HTML fullscreen, the activity cancels the provider custom-view takeover and enters the same Statistics Lover activity fullscreen mode instead, avoiding the separate Drive fullscreen layout.
- Android Back exits fullscreen first; outside fullscreen it closes the recording activity and returns to the native learning hierarchy.
- Latest explicit screenshot/testing decision: **debug builds allow screenshots and screen recording**. `FLAG_SECURE` is now applied only to non-debug/release builds in both the native shell and recording activity. This supersedes older A1/A2/A3 notes that said debug testing was screenshot-blocked.
- Android test version advanced to `1.0.3-test` / versionCode 4.
- Final recording commit `5e9e37af9794b310936c6743965ba87abf3a9282` passed GitHub Quality run `37163138687` and Android APK run `37163138675`.
- GitHub APK artifact id `11288521240`; artifact ZIP digest `sha256:7a3604963577563585993a4b26d1b4a43dac2b4e780f24775e274d770b56a976`.
- Extracted debug APK SHA-256 from the workflow: `87a9f605b342bed2408d638e77b0f69666b83d85ae0349cbf2654688d292a6a7`.
- Next Android acceptance: install this APK on the real phone and validate Watch Recording startup, play/pause/seek visibility, custom fullscreen enter/exit, landscape restoration, Android Back, screenshot/screen recording, and Hybrid lecture dual actions. After player/device acceptance, continue native teacher/admin editing workflows.


### Android checkpoint A3.2 — native attendance editing complete

- Added repository source for the existing Supabase Edge Function under `supabase/functions/native-api/` so the deployed mobile API is no longer an untracked dashboard-only function.
- Deployed `native-api` version 2 from the same repository source. It remains `verify_jwt=false` because sign-in/recovery are public actions, while every protected action still requires the user's access token and uses a user-scoped Supabase client so RLS remains authoritative.
- Extended bootstrap teacher assignments with readable course/batch/subject labels while preserving assignment IDs and scope.
- Added protected mobile actions:
  - `attendanceLectures`: returns RLS-visible subject/module/lecture hierarchy, optionally restricted to a teacher assignment's batch/subject.
  - `attendanceRoster`: calls the existing protected `get_attendance_roster` RPC.
  - `saveAttendance`: validates status/note payloads, upserts `lecture_attendance` with the user's JWT, then reloads the protected roster.
- No service-role bypass was added. Existing teacher/admin attendance RLS and the database validation trigger remain the write authority.
- Added native `AttendanceScreen` with scoped lecture selection, roster editing, Present/Absent/Late/Excused status controls, optional notes, Mark All Present and Save Attendance.
- Teacher workspace now displays human-readable assignment context and a **Take attendance** action for each active scope.
- Admin/owner native Ops now exposes **Manage attendance** across their RLS-visible academic scope; content managers are not given attendance write UI because current attendance policies restrict writes to assigned teachers/admin/owner.
- Android test version advanced to `1.0.4-test` / versionCode 5.
- Attendance commit `1b728d205894d5560fd3890e7302813bef5a337a` passed GitHub Quality run `37163518108` and Android APK run `37163518109`.
- APK artifact id `11288462935`; artifact ZIP digest `sha256:bdc0c712d96e00762566396a5a1b23a399e26a580033f59bd5bbc3c247853dba`.
- Extracted debug APK SHA-256: `0a99ceb674322777e19015567637225a7a4c9127f8dee888bd78cabad72ba8ec`.
- Next native layer: assignment submission review/grading for teacher/admin, followed by assessment/content editing and the remaining admin operations modules.


### Android checkpoint A3.3 — native assignment review & grading complete

- Extended the repository-backed `native-api` and deployed live version 3 from the same source.
- Added RLS-scoped mobile actions:
  - `managedAssignments`: returns assignments visible to the caller with course/batch/subject/module/lecture context.
  - `assignmentSubmissions`: uses the existing protected `get_assignment_submissions` RPC.
  - `gradeSubmission`: updates only `graded`/`returned` status, nullable score and feedback through the caller's JWT/RLS, then reloads the protected submission list.
  - `submissionSignedUrl`: creates a short-lived URL through the caller's private Storage permissions for an assignment attachment.
- No service-role grading path was introduced. Existing `assignment_submissions_update_staff` RLS, teacher assignment scope hardening and the `validate_assignment_grade` database trigger remain authoritative. The trigger still rejects scores above the assignment max and stamps grader/time.
- Added native `AssignmentReviewScreen` with assignment context, due/max-score information, submission text, protected attachment opening, grading/return status, decimal score validation and feedback.
- Student draft submissions are visible to authorized staff but deliberately not gradable until submitted.
- Teacher workspace now exposes **Review assignments** per active batch scope; database RLS automatically restricts subject-only teachers to assignments they are authorized to manage.
- Content-manager/admin/owner Ops exposes **Review assignments** according to existing assignment RLS. Attendance remains admin/owner or assigned-teacher only.
- Android test version advanced to `1.0.5-test` / versionCode 6.
- Assignment grading commit `ae6c3e83e67649c645b6c696a1ebb59db51dcb07` passed GitHub Quality run `37163942305` and Android APK run `37163942343`.
- Live Supabase `native-api` is ACTIVE at version 3 and contains all four assignment actions above.
- APK artifact id `11288244610`; artifact ZIP digest `sha256:8ee20fe8440dce21ee354b2002bb662f6d8eb2f1271e92a9da8b5062ebe9bc8e`.
- Extracted debug APK SHA-256: `7a39abb48ae3f06d8b883fcf48dac6cc34b849ef2fbbe72a33d829870da860a2`.
- Next native layer: assessment/test operations, then content/resource editing and the remaining admin modules.


### Android checkpoint A3.4 — native assessment operations complete

- Deployed repository-backed `native-api` version 4 with RLS-scoped assessment operations.
- Added mobile API actions:
  - `assessmentTests`: lists tests visible to the current content-manager/admin/owner or assignment-scoped teacher.
  - `assessmentSchedules`: lists schedules for an authorized test.
  - `setScheduleActive`: pauses/reactivates an existing schedule through normal schedule UPDATE RLS.
  - `setManualResultsReleased`: calls the existing protected result-release RPC to release or hide manual-policy results.
  - `assessmentAnalytics`: calls the existing staff/teacher test analytics RPC.
- No assessment answer keys or student-private data are exposed outside the existing protected analytics/scheduling interfaces.
- Added native `AssessmentOpsScreen` with role-scoped test discovery, schedule windows/status, pause/activate controls, manual-result release/hide controls, and summary performance metrics.
- Teacher workspace exposes **Tests & results** per active batch assignment; subject-only teachers remain restricted by `private.has_teacher_test_access` and existing test/schedule RLS.
- Content-manager/admin/owner Ops exposes **Tests & results** across the caller's RLS-visible scope.
- This layer intentionally manages existing tests/schedules rather than recreating the full question-bank/test-builder editor on mobile. Question/test authoring remains a later native layer.
- Android test version advanced to `1.0.6-test` / versionCode 7.
- Assessment operations commit `92e97349d2e4411915ecb5f37ff5a2dbb62fe09b` passed GitHub Quality run `37164179952` and Android APK run `37164179736`.
- Live Supabase `native-api` is ACTIVE at version 4 with all five assessment operations above.
- APK artifact id `11288926723`; artifact ZIP digest `sha256:2728763e6c880ca59c8c89f105b2b5d0c6306188372930241c557519d28fb4fc`.
- Extracted debug APK SHA-256: `7b859159a27671ceaff615a2f5b85d17d6fc2468b1a7379479faa95c8a5caa0b`.
- Next native layer: content/resource editing (study resources and delivery-source management), then remaining admin operations and optional full assessment authoring.


### Android checkpoint A3.5 — native study-resource management complete

- Deployed repository-backed `native-api` version 5 with native learning-resource management.
- Added API actions:
  - `contentBatches`: lists RLS-visible batches for the operations workspace.
  - `resourceWorkspace`: loads the authorized subject/module/lecture hierarchy plus visible learning resources and their source metadata.
  - `saveLearningResource`: validates resource scope/kind/status/position/provider/HTTPS URL, enforces Google Drive host rules, then inserts/updates the resource and upserts its source through the caller's JWT/RLS.
- No service-role bypass was introduced. Existing teacher manage-scope hardening remains authoritative: subject-only teachers cannot edit batch-wide resources even when those resources are visible for teaching context.
- Added native `ResourceManagerScreen` with:
  - batch selection for content-manager/admin/owner operations;
  - batch/subject/module/lecture target selection;
  - Study Material / Notes / PYQ / Reference kinds;
  - Draft / Published / Archived lifecycle;
  - optional release time and ordering;
  - Google Drive / external provider selection and student-facing action label;
  - create and edit flows.
- Teacher workspace exposes **Study resources** per assignment scope. Subject teachers can create/edit subject/module/lecture resources within their assigned subject; visible batch resources are rendered read-only. Whole-batch teachers can manage batch scope.
- Operations workspace exposes **Manage study resources** for content-manager/admin/owner.
- Navigation hardening commit `ff140ed53a6276dc278f34fb07c0cd0727ed63fc` ensures Cancel exits the editor cleanly and the create action is hidden when no authorized hierarchy target exists.
- Android test version advanced to `1.0.7-test` / versionCode 8.
- Resource implementation commit `cf3460bde5a24526b3b5d8a3d3f5fcab5bed3d49` and hardening commit `ff140ed53a6276dc278f34fb07c0cd0727ed63fc` are Quality-green; latest Quality run `37164468783` and Android APK run `37164468784` both succeeded.
- Live Supabase `native-api` is ACTIVE at version 5.
- APK artifact id `11289171194`; artifact ZIP digest `sha256:aa9cf323a13be65b4e4f9ada1d3ec1dd61ccbc8c9cf62e33c72ff1aba92e9d2e`.
- Extracted debug APK SHA-256: `b216a066bd0168dd84cbf12580b70173bb7e74f646620190e503eea538bb8451`.
- Next native layer: lecture delivery-source management (Meet/Drive/external availability windows), then remaining admin operations.


### Android checkpoint A3.6 — native lecture delivery management complete

- Added native management for protected lecture delivery sources while preserving the existing provider-neutral data model and RLS authorization.
- Repository-backed `native-api` was extended with:
  - `deliveryWorkspace`: loads RLS-visible subjects/modules/lectures plus protected delivery sources for a batch or teacher-assigned subject.
  - `saveDeliverySource`: validates action/provider/link compatibility, label length and optional availability windows, then upserts through the caller's user JWT/RLS.
  - `deleteDeliverySource`: removes a join/watch source only when the caller's DELETE policy allows it; current database policy keeps deletion admin/owner-only.
- Existing database authorization remains authoritative. Live RLS currently permits assigned teachers to read/insert/update delivery sources only for lectures in their teaching scope; content-manager/admin/owner staff policies remain in force. No service-role bypass was added.
- Provider validation matches the database contract:
  - Google Meet → `join` + `https://meet.google.com/...`
  - Google Drive → `watch` + `https://drive.google.com/...`
  - Cloudflare Stream → `watch` + approved Stream delivery hosts
  - External → HTTPS
- Added native `DeliveryManagerScreen`:
  - operations users can choose a batch and manage lecture delivery;
  - teachers get **Live & recording access** inside each assigned batch/subject scope;
  - Live/Hybrid lectures expose join-source editing;
  - Recorded/Hybrid lectures expose recording-source editing;
  - provider, protected link, student label and optional ISO availability window can be edited;
  - admin/owner can remove an existing source; teacher/content-manager UI does not offer deletion when RLS does not allow it.
- Android navigation now exposes **Manage lecture delivery** in Ops and delivery access within teacher assignment cards.
- Android test version advanced to `1.0.8-test` / versionCode 9.
- Source commit `cc8bbb1f72221c4c23de3edb39fdf1768f3997c3` passed GitHub Quality run `37172336885` and Android APK run `37172336921`.
- Live Supabase `native-api` is ACTIVE at version 6 and the deployed function contains all three delivery-management actions using the existing user-scoped RLS client.
- APK artifact id `11291349444`; artifact ZIP digest `sha256:794e9b5ffd0851fd6f15663ca05b93997b84d5b54c9f4f88d12d7c7f2b16a19c`.
- Extracted debug APK SHA-256: `5759180c7de10d5ef123f1292aa62ed5f47dce0ebeb3fa17cabe8247d30b7426`.
- Next native layer: remaining admin operations (enrollment management, announcements/communications, commerce/payment verification, staff/role administration and settings/audit), followed by optional full mobile assessment authoring. Continue real-device testing of the recording/fullscreen path in parallel with these native operations layers.


### Android installed-build clarification

- Real-device observation from the user: the APK currently installed on the phone is still behaving as the older **web/WebView application**.
- This is distinct from the current `develop` Android source, whose launcher is `SplashActivity -> NativeMainActivity` and whose main shell is native.
- Therefore A3.1–A3.6 describe the **new native APK source/build artifacts**, not proof that the user's currently installed APK has been replaced.
- Do not say the user's phone is running A3.x until the latest native APK is explicitly installed and validated on that device.
- `android-app/README.md` previously still described the obsolete WebView architecture and was stale; it has now been corrected to match the current source.
- Current native test build uses versionCode 9 / versionName `1.0.8-test`; older A3 baseline used versionCode 3 / `1.0.2-test`.
- Next device-validation step must first confirm the installed package/version and native launcher behavior before testing A3.6 features.


### Android direction reset — WebView APK is canonical

- User rejected the native A3 APK experience after installing/testing the native build and explicitly preferred the WebView APK.
- Effective immediately, **the canonical Android direction is the WebView shell**, not continued native-screen redevelopment.
- A3.1–A3.6 remain as historical experimental/native implementation checkpoints only. Do not continue A3.7/native admin-screen work unless the user explicitly reverses this decision.
- The WebView APK should reuse the Vercel-deployed Statistics Lover web product so Home, authentication, dashboards, teaching/admin tools and future UI fixes stay synchronized automatically.
- Keep native Android responsibilities focused on the shell: splash, system insets, back handling, file chooser/uploads, trusted-host/external-link routing, recording-specific desktop UA where needed, custom Statistics Lover fullscreen/orientation, and debug screenshot/screen-recording policy.
- Preserve the latest user preference for recording UX: use the Statistics Lover custom fullscreen control rather than relying on Google Drive fullscreen; avoid the rejected player scaling/layout experiments.
- The next Android deliverable should be a refreshed WebView APK built from the current stabilized Vercel web UI, not another native A3 APK.


### Android checkpoint W1 — canonical WebView APK restored

- User explicitly rejected the true-native A3 experience and selected the WebView APK as the preferred/canonical Android experience.
- Restored the proven WebView launcher architecture from the last pre-native shell:
  - `LaunchReadyActivity -> MainActivity`
  - complete Statistics Lover Vercel app remains the UI/source of truth;
  - Android retains splash, system insets, Back navigation, file chooser, external-link routing and recording/fullscreen integration.
- Debug loads `https://statistics-lover-git-develop-statistics-lover.vercel.app/dashboard`; release targets the production Vercel dashboard.
- WebView user agent includes `StatisticsLoverAndroid/1.0.16`. The recording route switches to desktop Chrome UA while retaining that marker, so the web app stays in Android-app mode and bypasses the normal mobile-browser desktop-site gate.
- Added the `StatisticsLoverNative` JavaScript bridge expected by the current recording page:
  - custom Statistics Lover fullscreen enters native immersive sensor-landscape mode;
  - exit restores portrait/system bars;
  - Android Back exits custom fullscreen first and dispatches the web fullscreen-exit event instead of navigating away.
- Debug builds allow screenshots/screen recording; non-debug/release builds retain `FLAG_SECURE`.
- Restored native launch-ready overlay so the WebView is not exposed while React is still starting.
- WebView test version is `1.0.16-test` with versionCode 16. The deliberately higher versionCode is intended to supersede earlier test installs, including the previously referenced 1.0.15 generation.
- Source commit `e0afd4b34cc41ab5a9be1941752ac30d7133f508` passed GitHub Quality run `37173287927` and Android APK run `37173288085`.
- APK artifact id `11291408941`; artifact ZIP digest `sha256:69e20ad378f87d3285c2c0480209abfe7b31361f0c5e5e0936b1d3beb9a84d8f`.
- Extracted debug APK SHA-256: `d202ce3c17ae53e0c9abfee2632f8f4fd16dd46c3571bb46ae0801e2832e9087`.
- Next acceptance: install this exact WebView APK and validate login/session, Android app chrome, Home/Dashboard/Learning navigation, assignment upload, Watch Recording startup, custom fullscreen enter/exit, Android Back, safe status-bar inset, screenshot/screen recording, and external Google Meet routing.


### Android recovery checkpoint — Statistics Lover 1.0.15 / versionCode 16

- User explicitly requested recovery of **Statistics Lover 1.0.15 — versionCode 16** after rejecting the accidentally recreated 1.0.16-test line.
- Important provenance: the original historical 1.0.15 APK binary was not retained in reachable GitHub commits, releases or Actions artifacts. The recovery therefore uses the preserved pre-native WebView shell architecture and current Android app-mode/fullscreen integration rather than falsely claiming byte-for-byte recovery of the old APK.
- Recovery source commit: `9a385f341765c424430d59def3ad6ad52d3e4c5f`.
- Android metadata is now exactly:
  - versionName `1.0.15`
  - versionCode `16`
  - debug package `com.statisticslover.app.debug`
- Canonical architecture remains the app-first WebView shell:
  - `LaunchReadyActivity -> MainActivity`
  - Statistics Lover internal/Vercel navigation remains inside the app;
  - external providers such as Google Meet can open externally;
  - Android app-mode UA marker is `StatisticsLoverAndroid/1.0.15`;
  - recording route keeps desktop-style Drive playback behavior plus the Statistics Lover native fullscreen bridge.
- Restored an in-app update mechanism in `AppUpdateManager`:
  - checks `/android-update.json` on startup;
  - only prompts when the manifest advertises a higher versionCode;
  - uses Android DownloadManager rather than opening the Statistics Lover UI in a browser;
  - can request Android's per-app install permission;
  - verifies SHA-256 when supplied by the update manifest before opening the package installer.
- Current `public/android-update.json` advertises versionCode 16, so the recovered 1.0.15 build will not update itself until a later APK is intentionally published and the manifest is advanced.
- Debug capture remains enabled for testing; release builds keep `FLAG_SECURE`.
- GitHub Quality run `37174214861` passed typecheck, lint and production web build.
- Android APK run `37174214907` completed successfully.
- APK artifact id `11292850972`; artifact ZIP digest `sha256:a140c1f8357abcbdb5d430f975ac9109dd1ba292ed01f2aa7b0377674693aac3`.
- Extracted APK SHA-256: `212b49b53435677b93231a647d38b7db230c8d48081a3e59691fc5fc8b7119bf`.
- The previous W1 1.0.16-test checkpoint is **superseded** by this recovery decision. Do not treat 1.0.16-test as the stable Android baseline.
- Next: install this exact recovered APK and validate launch experience, internal navigation, update-check behavior, recording playback/fullscreen, Android Back, uploads and system insets before making any further APK changes.


### Android authoritative baseline — Statistics Lover 1.0.20 / versionCode 21

- The exact successful Android release was recovered from the dedicated repository `ashukla1707-beep/statistics-lover-android`.
- Verified product/version: **Statistics Lover 1.0.20**.
- Verified Android `versionCode`: **21**. Earlier references to versionCode 20 were an assumption and are superseded by the release metadata.
- Dedicated Android source commit: `7fff278316d50bf6ea3970f6d90ea52316acf8fc`.
- Dedicated release workflow run: **37175526613 — SUCCESS**.
- Release artifact ID: **11292129608**.
- Signed release APK size: **644359 bytes**.
- Signed release APK SHA-256: **`67827ccf3f11abd963383f23c9d170dc8affc5bdf8bb0723110acb614f81bd3b`**.
- Auto-update channel: **1.0.20 / versionCode 21**.
- Package ID: `com.statisticslover.app`; the permanent signing key and existing update chain remain authoritative in the dedicated Android repository.
- This release was rebuilt from the pinned 1.0.15 working runtime behavior and intentionally excludes the later 1.0.16–1.0.18 player-layout/scaling experiments.
- This supersedes the attempted monorepo 1.0.15 recovery, the accidental 1.0.16-test rebuild, and the native A3 experimental APKs as the Android baseline.


### Android source reconciliation — develop now mirrors verified 1.0.20

- Located the dedicated Android repository `ashukla1707-beep/statistics-lover-android` and its canonical project handoff rather than reconstructing the APK from stale monorepo history.
- Mirrored the verified release source commit `7fff278316d50bf6ea3970f6d90ea52316acf8fc` into `statistics-lover/develop/android-app/`.
- Runtime/version/manifest sync commits:
  - `672c39e3556f610595728a759d0f4d797c548d29` — restored verified 1.0.20 runtime, updater and launcher metadata.
  - `cf8fa30e19f946f5713b86ffc6fc01d557b6f595` — synced required release resources and FileProvider paths.
  - `50e084dd4a87994abf2aa294903076dd5006f98d` — removed stale alternate launcher/experimental Android classes and made 1.0.20 the only active monorepo source path.
  - `3e656287426dd1336aba79e70a9495dcae9734d9` — completed the remaining source mirror.
- Verified by Git tree comparison: all Android source/build files mirrored from the dedicated 1.0.20 commit now have identical Git blob SHAs in the monorepo; no extra runtime files remain except the monorepo-specific `android-app/README.md`.
- Monorepo Quality run `37177024373` passed.
- Monorepo Android verification run `37177024460` passed build, APK verification and artifact upload.
- Monorepo debug artifact ID: `11293698157`; debug APK SHA-256: `6b917af726a9e59c4bdcc703f7f1982eefd45f75c23e95a27ddef49298bc727c`.
- The monorepo workflow intentionally does **not** publish over the stable self-update channel. Signed stable release publication remains owned by the dedicated Android repository so existing installs keep the same permanent signing certificate/update lineage.
- For installable stable APK requests, use the verified dedicated-repo **1.0.20 signed release** (644359 bytes, SHA-256 `67827ccf3f11abd963383f23c9d170dc8affc5bdf8bb0723110acb614f81bd3b`) rather than the monorepo debug artifact.


### Android fullscreen fix — 1.0.21 / versionCode 22

- User supplied a real-device recording showing the 1.0.20 custom fullscreen transition rotating into a sideways/narrow layout and settling with incorrect portrait-like geometry.
- Fix was made in the dedicated signed Android repository, not by reconstructing from stale monorepo code.
- Dedicated source fix commit: `c84fda9f4a44ad0d891ee6ec129a02f22e57d433`.
- Verified signed release: **Statistics Lover 1.0.21 / versionCode 22**.
- Dedicated workflow run: **37177622093 — SUCCESS**.
- Signed release artifact ID: **11293579153**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **644607 bytes**.
- APK SHA-256: **`0ebef70a62cf5066494caabee8c057fb4e7a65472f99fcae213825919e700495`**.
- Auto-update channel now advertises **1.0.21 / versionCode 22**, so installed signed 1.0.20 builds can update in-app.
- Root-cause fix:
  - Drive nested WebChromeClient fullscreen is rejected; Statistics Lover custom fullscreen is the only fullscreen owner.
  - fallback JS no longer capture-blocks the React fullscreen handler.
  - custom fullscreen button covers the Drive fullscreen hit area while fullscreen is active.
  - fixed landscape replaces sensor-landscape during fullscreen transition.
  - safe-area padding is removed during fullscreen and restored on exit.
  - WebView resize/orientation reflow is forced across the transition.
  - immersive bars are re-applied on focus return.
- Monorepo Android source has been advanced from the mirrored 1.0.20 source to this 1.0.21 fix and should remain aligned with the dedicated repo for future APK changes.


### Android fullscreen layout correction — 1.0.22 / versionCode 23

- User clarified with screenshots that fullscreen should match the compact 16:9 Drive presentation, not the stretched full-viewport desktop controls.
- Dedicated Android fix commit: `100b1e582da341d6cd153b9d183296a78ae3d28f`.
- Verified signed release: **Statistics Lover 1.0.22 / versionCode 23**.
- Dedicated workflow run: **37178429643 — SUCCESS**.
- Signed release artifact ID: **11294076787**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **644751 bytes**.
- APK SHA-256: **`65b0b90f9db13dd55ff162079db6f1ae390e7c0286db99a074f07907d61586d8`**.
- Auto-update channel now advertises **1.0.22 / versionCode 23**.
- Layout fix preserves 1.0.21 native fullscreen stability while restoring the 1.0.18 compact geometry: fixed 1024x576 Drive canvas + uniform fit-to-viewport scale, with overlay/button/logo using the same scale.
- Do not return to the 1.0.21 stretched 100% x 100% iframe geometry unless explicitly requested.


### Android correction — 1.0.23 / versionCode 24

- User reported two issues after 1.0.22:
  - custom fullscreen should open in landscape;
  - APK homepage was still the older production homepage rather than the working homepage fixed earlier in this project.
- Verified causes:
  - `NativeMainActivity` still had `android:screenOrientation="portrait"` in the manifest;
  - APK `APP_URL` still targeted `https://statistics-lover.vercel.app/`.
- Dedicated Android fix commit: `1f1d510059de11116913ecdb3ced82d8438c11ad`.
- Verified signed release: **Statistics Lover 1.0.23 / versionCode 24**.
- Dedicated workflow run: **37179092335 — SUCCESS**.
- Signed release artifact ID: **11294711461**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **644851 bytes**.
- APK SHA-256: **`01c2098f2e4ae24acf21827aabaf0a6868a7f446ade30e7b1345fbc88882bb92`**.
- Auto-update channel now advertises **1.0.23 / versionCode 24**.
- Fullscreen now:
  - removes the manifest portrait lock;
  - keeps portrait for normal app use via `onCreate`;
  - enters fixed landscape for Statistics Lover custom fullscreen;
  - reasserts landscape at 80 ms and 240 ms during the transition;
  - retains the compact 1024x576 scaled Drive layout from 1.0.22.
- APK web source now points to the stable Vercel develop alias:
  `https://statistics-lover-git-develop-statistics-lover.vercel.app/`.
- This intentionally uses the current working homepage/header/footer/responsive fixes without merging `develop` into production `main`.


### Android session-origin correction — 1.0.24 / versionCode 25

- User reported that 1.0.23 behaved like a fresh browser visit and requested sign-in again.
- Root cause: changing the APK from `statistics-lover.vercel.app` to the `develop` Vercel hostname changed the browser origin; Supabase/WebView session storage is origin-scoped.
- Dedicated Android fix commit: `253bc5650fe325a4d4fd83e70b854e8b8b18780e`.
- Verified signed release: **Statistics Lover 1.0.24 / versionCode 25**.
- Dedicated workflow run: **37179541593 — SUCCESS**.
- Signed release artifact ID: **11294701290**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **644863 bytes**.
- APK SHA-256: **`d10e99dff759d5a60ab8dd47aa17f854047934a074edb8265da4c674cc9644d6`**.
- Auto-update channel now advertises **1.0.24 / versionCode 25**.
- APK `APP_URL` is restored to the stable origin and direct app route:
  `https://statistics-lover.vercel.app/dashboard`.
- Vercel production alias `statistics-lover.vercel.app` was reassigned to current develop deployment `dpl_BRMCC4xjefkc5DAowgaRgwyxBzUP`.
- Verification: production and stable develop aliases both serve JS bundle `index-DC55xXSS.js`.
- This preserves stored login/session continuity while delivering the current working homepage/header/footer/responsive fixes on the original app origin.
- Fullscreen behavior remains the 1.0.23 compact landscape implementation.


### Android UI correction — 1.0.26 / versionCode 27

- User explicitly clarified that the APK should show the **same responsive web UI**, not a separate Android-specific UI.
- Root cause: the always-on `StatisticsLoverAndroid/<version>` user-agent made `src/App.tsx` replace the normal website Header/Footer with `AndroidAppHeader` and `AndroidBottomNav`.
- Web source commit `24f93fbce8bf71be20795774432c2efc37b4d327` also removes that layout substitution for future deployments; Quality run `37179835625` passed.
- APK no longer depends on that web deployment to get the correct UI:
  - normal pages use the WebView's real mobile website user-agent;
  - recording pages alone switch to desktop Chrome + `StatisticsLoverAndroid/<version>` for Drive/native fullscreen;
  - leaving recording restores the normal website user-agent.
- Dedicated Android source commits:
  - `ce99c08224bbb3dc45799abb44995190d02428de`
  - `db01d079bbbf4c7c0c6f3e4df3e0a3de08cff185`
- Verified signed release: **Statistics Lover 1.0.26 / versionCode 27**.
- Dedicated workflow run: **37180060760 — SUCCESS**.
- Signed release artifact ID: **11294094436**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **645119 bytes**.
- APK SHA-256: **`b9fa02ead68b6db5f044ee330a99d9df64f6fef25cabc961c74bf756707bde42`**.
- Auto-update channel now advertises **1.0.26 / versionCode 27**.
- Stable app origin remains `https://statistics-lover.vercel.app/` so existing WebView/Supabase sessions remain on the same origin.
- Fullscreen retains the compact landscape behavior from the accepted fullscreen line.
- 1.0.25 is superseded.


### Android recording startup correction — 1.0.27 / versionCode 28

- User supplied the repeated-loading recording again and pointed out this had been solved earlier.
- Historical checkpoint A15 was recovered from the dedicated Android history: commit `293b1a2e88f4667173f04d4fa8e48d5e4e05578b` identified the exact cause as mobile-UA → desktop-UA switching and a route reload after **Watch recording**.
- 1.0.26 had unintentionally reintroduced that same route-scoped UA switching.
- Dedicated Android fix commit: `84384549591f3e98c8c4342a98e5ae1900d03cc6`.
- Verified signed release: **Statistics Lover 1.0.27 / versionCode 28**.
- Dedicated workflow run: **37180641112 — SUCCESS**.
- Signed release artifact ID: **11294579346**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **655138 bytes**.
- APK SHA-256: **`e98b55697aed956ab6e35af38008e939eb19c6583e21ef5dfd141b7042ade991`**.
- Auto-update channel now advertises **1.0.27 / versionCode 28**.
- Recording startup architecture:
  - WebView/network UA is Drive-capable desktop Chrome + `StatisticsLoverAndroid/<version>` from startup;
  - route navigation never changes UA or reloads the lecture URL;
  - AndroidX WebKit document-start script hides the marker from normal website routes, preserving the website UI;
  - the marker becomes JS-visible only on lecture routes so the existing native fullscreen bridge still works.
- This restores the A15 single-navigation behavior while preserving the newer web-UI requirement, compact landscape fullscreen, stable session origin and auto-update chain.


### Android seek-control correction — 1.0.29 / versionCode 30

- User reported that tapping/dragging the Drive video time/progress line could leave the seek UI stuck even though playback continued.
- Dedicated Android fixes:
  - `d07c1e475485827a63cba505bcf8eff287f1ee67` clears Drive's synthetic touch/mouse scrub state after fullscreen touch release.
  - `75df561f9414c4bff6d0812319584d21627bf199` freezes compact fullscreen scale during transient resize events so Drive's pointer state is not disrupted mid-seek.
- Verified signed release: **Statistics Lover 1.0.29 / versionCode 30**.
- Dedicated workflow run: **37181709525 — SUCCESS**.
- Signed release artifact ID: **11295292272**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **655582 bytes**.
- APK SHA-256: **`6fd0353834cd513d2af8a61784add36e833e78f3f41c1b46a687a31212410751`**.
- Auto-update channel now advertises **1.0.29 / versionCode 30**.
- Existing website UI, A15 single-transition recording startup, compact landscape fullscreen and stable session origin are preserved.


### APK startup landing behavior — auth-aware root routing

- User requested APK startup behavior:
  - anonymous / not signed in -> public Home page;
  - authenticated -> Dashboard;
  - suspended -> Account suspended.
- Implemented in web commit `d12f60e5b2258021d72179aa2ffad47f8c2a86c5`.
- Browser behavior is unchanged: normal website visitors at `/` still see Home.
- APK detection uses the native JavaScript bridge (`window.StatisticsLoverNative`) rather than the user-agent marker, because current APKs intentionally hide that marker on ordinary web routes to preserve website UI.
- The root route waits for `AuthProvider` session hydration before deciding, preventing a signed-in user from briefly seeing Home before Dashboard.
- GitHub Quality run `37182500981` passed typecheck, lint and production build.
- Vercel deployment `dpl_9gqkdAYqoHbvaeoY3LG3gKNVK4Sq` is READY and `statistics-lover.vercel.app` now serves that deployment.
- Production and preview were verified to serve the same JS bundle: `index-DUc0RxZf.js`.
- No APK rebuild is required: Statistics Lover 1.0.29 already launches `https://statistics-lover.vercel.app/` on the stable session origin.


### APK launch/navigation + splash integration — web side for Android 1.0.30

- User requested:
  - anonymous APK cold start -> Home;
  - authenticated APK cold start -> Dashboard;
  - clicking Home from the website menu -> Home even while authenticated;
  - a smooth logo splash while the website/session is loading.
- Web commit `f874aad193f934a098c94ffb688bb66692504d72` separates startup routing from normal Home navigation:
  - root `/` is always `HomePage`;
  - APK cold-start route `/app-start` alone performs auth-aware startup routing;
  - while auth status is `booting`, `/app-start` renders nothing so the native splash remains visible;
  - authenticated -> `/dashboard`, suspended -> `/account-suspended`, anonymous -> `/`.
- Added `NativeReadySignal`, which calls `StatisticsLoverNative.appReady()` after auth has hydrated and the final non-startup route has rendered. This lets Android keep a circular logo splash over the WebView until the actual destination is ready.
- Quality run `37183208568` passed.
- Vercel deployment `dpl_8j8Fbyyfna9woyqwe2tbTuSk7PCH` is READY and assigned to production alias `statistics-lover.vercel.app`.
- Android 1.0.30 / versionCode 31 uses `https://statistics-lover.vercel.app/app-start` as its cold-start URL, while all menu Home navigation still uses `/`.


### Android 1.0.30 final launch/splash checkpoint

- Verified signed Android release: **Statistics Lover 1.0.30 / versionCode 31**.
- Dedicated Android source commit: `72adfccf12f2e288e7c6b2f005e7ca12255f173b`.
- Dedicated Android workflow run: **37183354378 — SUCCESS**.
- Signed release artifact ID: **11296375705**.
- Signature verification: **PASSED** (APK Signature Scheme v2).
- Self-update publication: **PASSED**.
- APK size: **669698 bytes**.
- APK SHA-256: **`d4f21fa5e1c14b337c0880948e0a1adafe4ad83421b183fa4afe95625dd7ca5b`**.
- Auto-update channel is now **1.0.30 / versionCode 31**.
- Launch behavior:
  - APK cold-start URL is `https://statistics-lover.vercel.app/app-start`;
  - anonymous -> Home;
  - authenticated -> Dashboard;  - suspended -> Account suspended;
  - menu/brand Home links continue to `/` and always show Home, including for authenticated users.
- Splash behavior:
  - old `SplashActivity` + 350 ms handoff removed;
  - `NativeMainActivity` is the launcher and uses Android SplashScreen directly;
  - WebView starts immediately behind a native overlay;
  - existing Statistics Lover logo asset is shown clipped as a circular splash logo;
  - native overlay remains until the final web route calls `StatisticsLoverNative.appReady()`;
  - WebView fades in over 180 ms while splash fades out over 220 ms;
  - 10-second fallback prevents a permanent splash if an old web bundle is ever served.
- Web startup-routing commit: `f874aad193f934a098c94ffb688bb66692504d72`; Quality run **37183208568 — SUCCESS**.
- Production Vercel alias now serves deployment `dpl_8j8Fbyyfna9woyqwe2tbTuSk7PCH`; both `/` and `/app-start` serve bundle `index-DrSE62Uv.js`.
- Monorepo Android mirror commit: `8aba1d238cef2b3e7b0b7cf209d1f7d5c52edf28`.
- Monorepo Quality run **37183540738 — SUCCESS**.
- Monorepo Android verification run **37183540801 — SUCCESS**.
- Existing website-style UI, stable session origin, auto-update lineage, single-transition recording startup, compact landscape fullscreen, inline-player exit fix and Drive seek-control stabilization remain preserved.


### Android/web theme + splash correction — 1.0.31 / versionCode 32

- User screenshots showed two splash logo states: Android system splash first displayed a zoomed/masked logo, then the custom circular overlay displayed a second logo.
- Restored the earlier validated **420x420** original logo blob `4af648e1fcba3aa00ec481101b05cbe36ebc7393`; the previous current asset was only 240x240.
- Web commit `f973e87514b4df8c6efabb1bcb23689d2bdbffac` adds automatic `prefers-color-scheme` light/dark styling, separate light/dark browser theme colors, service-worker cache v8, and the higher-resolution logo.
- Web Quality run `37184284499` passed.
- Vercel deployment `dpl_Cfeg8GzJYRGoi2uHfyo6j1a3anU8` is READY and assigned to `statistics-lover.vercel.app`; production root and `/app-start` serve bundle `index-DaYV35YY.js`.
- Dedicated Android source commit: `7c7a6b34f13980af62c7f51c05b10acd6621e410`.
- Verified signed release: **Statistics Lover 1.0.31 / versionCode 32**.
- Dedicated workflow run: **37184367615 — SUCCESS**.
- Signed release artifact ID: **11296217436**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **672466 bytes**.
- APK SHA-256: **`4dc85506f5576cd6351dc1ffb9d76c78f5711a4368932c60677b091697459f48`**.
- Auto-update channel: **1.0.31 / versionCode 32**.
- Splash fix:
  - Android system splash icon is now transparent, so it no longer shows a competing first logo;
  - the Statistics Lover logo appears only once in the custom overlay;
  - overlay uses FIT_CENTER, circular clipping and the 420x420 original, eliminating the previous CENTER_CROP zoom/crop.
- Native theme:
  - light splash/window/system bars: `#F7F8FB` with dark icons;
  - dark splash/window/system bars: `#0B1020` with light icons;
  - added Android `values-night` resources;
  - system theme is re-applied on `uiMode` changes.
- Monorepo Android mirror synced through commits `242e50e1f54a5448168268a96c6a007520aadf3d`, `8ce5d8398d2c206d494c38bfa3b922d88a951ac5`, `fb997d76e22986fa800854f6e8b03722b50cbe41`, `2b7b8f048ab1b944b7f1e13bf60129a690e598d0`, `16272074bdb789610ba9a39b7d1dda95c04c4653`, and `a46f4a1d05f5d914aad637c2ce164f94c1980235`.
- Existing auth-aware startup/Home behavior, website UI, session continuity, single-transition recording startup, compact landscape fullscreen, inline-player exit and Drive seek fixes remain preserved.


### Android startup recovery — 1.0.32 / versionCode 33

- User reported the app stopped opening after the 1.0.31 native splash/theme experiment.
- Dedicated Android recovery commit: `93f09e2040d92b0cef02010c27b1895df00aff97`.
- Recovery restores the exact known-working 1.0.30 native startup/splash implementation while preserving current web routing, recording/fullscreen fixes, seek-control fixes, signing and auto-update lineage.
- Verified signed release: **Statistics Lover 1.0.32 / versionCode 33**.
- Dedicated workflow run: **37185313234 — SUCCESS**.
- Signed release artifact ID: **11296617602**.
- APK size: **669694 bytes**.
- APK SHA-256: **`9f9d75b65ee75f7f9a4d0384cbb5047783d67c24720e039a4dedf89cf8e42211`**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- Auto-update channel now advertises **1.0.32 / versionCode 33**.
- The 1.0.31 Android-native theme/splash changes are rolled back and must not be reintroduced until this recovery is confirmed opening correctly on-device.
- The web light/dark theme deployment remains untouched.


### Android splash/theme correction — 1.0.34 / versionCode 35

- User confirmed the 1.0.32 rollback reopened the app but did not resolve the duplicate splash/logo-quality problem.
- Root cause: 1.0.32 restored the 1.0.30 system splash icon and the older 240x240 Android logo, so Android still showed a first masked/zoomed logo before the custom circular overlay.
- Final fix deliberately preserves the known-working 1.0.32 startup architecture:
  - system splash icon is transparent and has zero icon animation;
  - logo appears only once in the custom native overlay;
  - Android logo is the validated 420x420 web original (blob 4af648e1fcba3aa00ec481101b05cbe36ebc7393);
  - custom logo uses FIT_CENTER + circular clipping instead of CENTER_CROP;
  - no values-night/styles.xml override is used.
- Native light/dark resources:
  - light shell/splash/system bars #F7F8FB;
  - dark shell/splash/system bars #0B1020;
  - adaptive light/dark system-bar icons;
  - spinner #C6005A light / #FF5397 dark;
  - safe uiMode refresh updates native chrome without changing the Activity startup flow.
- Web dark mode remains active through prefers-color-scheme; production currently serves bundle index-DaYV35YY.js.
- Dedicated Android commits: f3b4121e7cbf5fd5e83b9110f2d51981b04f19b5, 2663cb82dd320eb4d2b945faaa12b2c216ea1195, a7ca7352ce8eedb530f6d9cdaca5a27d6f150f98.
- Verified signed release: Statistics Lover 1.0.34 / versionCode 35.
- Dedicated workflow run: 37186374672 — SUCCESS.
- Signed release artifact ID: 11296689615.
- Signature verification: PASSED.
- Self-update publication: PASSED.
- APK size: 672938 bytes.
- APK SHA-256: 9bb92f9cc7a9557cb0aea70a2c239f3338b894419c65b929298e329cd5838a55.
- Auto-update channel now advertises 1.0.34 / versionCode 35.
- Monorepo source sync commits: 8702b508af45d780dbe828a07f2e8f2733120ef1, 26d4236a0e85c115c63000834467f0dc541513c2, 2df1c081b3b7e05bd476e540766d476ef2e06bb1.
- Existing auth-aware startup/Home routing, website UI, stable session origin, single-transition recording startup, compact landscape fullscreen, inline-player exit fix and Drive seek stabilization are preserved.


### Android 1.0.35 splash/header-logo recovery

- Real-device recording showed that the 1.0.34 circular splash logo was not visible and the website header logo was missing.
- Dedicated Android fix commit: `fade6a561dbbd4420a5440f689b24f8f93de170c`.
- Verified signed release: **Statistics Lover 1.0.35 / versionCode 36**.
- Dedicated workflow run: **37187831151 — SUCCESS**.
- Signed release artifact ID: **11298046692**.
- Signature verification: **PASSED**.
- Self-update publication: **PASSED**.
- APK size: **673018 bytes**.
- APK SHA-256: **`18837a88c4c313238d5f0a28c4cbcf649517b17fef2d6d123503b5fb4c25d9bd`**.
- Auto-update channel now advertises **1.0.35 / versionCode 36**.
- Splash fix: native circular logo overlay has a 1300 ms minimum visible duration so early web readiness cannot remove it before the system splash exits.
- Header logo fix: web commit `7d11ea92da7256128a92aa9ef9d01fdbd18a0f7a`, cache-busted logo URL, SW cache v9, Quality run `37187777649`, Vercel deployment `dpl_DpDi4Wwwynu3UtbaMvxGKsm3fJUR` assigned to production.
- Production bundle verified as `index-Cbxz-gPm.js` and contains the new logo URL.
- Automatic light/dark theming remains active in Android DayNight resources and web `prefers-color-scheme` CSS.


### Current logo/splash recovery checkpoint — web side

- User reported that both the APK splash logo and the website/header logo were still missing.
- Web-side audit confirmed the Header component could still depend on a cached public image path in older installed WebViews/service-worker shells.
- First mitigation commit `68eba241f514f195a8ac855292e1e336818bbec7`:
  - moved the header logo into the Vite bundle as `src/assets/statistics-lover-logo.jpg`;
  - Header imports the bundled logo instead of relying only on a public URL;
  - service worker cache bumped to `statistics-lover-static-v10`.
- That build passed Quality run `37188788958` and Vercel deployment `dpl_GRwRhyfLRse6w7iSFyxvNjt3GirH` was READY.
- Production alias `statistics-lover.vercel.app` was assigned to that deployment and verified to serve bundle `index-Difc2g3c.js`.
- The repo logo asset itself was then found to be visually degraded.
- The clean **1254×1254 original user-uploaded Statistics Lover logo** is now the authoritative web logo asset.
- Web original-logo commit: `06d0d0a769198814007f01f169c832bd25f0722b`.
  - replaces `public/brand/statistics-lover-logo.jpg`;
  - replaces bundled `src/assets/statistics-lover-logo.jpg`;
  - updates manifest icon size metadata to 1254×1254;
  - bumps service-worker cache to `statistics-lover-static-v11`;
  - updates logo cache-busting URLs to `?v=20261004-3`.
- Current verification state for `06d0d0a...` at this checkpoint:
  - GitHub Quality run `37189461579` is **still in progress**;
  - a Vercel deployment for that exact commit had **not yet appeared** in the last deployment poll;
  - therefore do **not** claim the 1254×1254 web/header logo is live in production until the Quality run and matching Vercel deployment are verified.
- Android 1.0.37 already uses the same 1254×1254 original logo and its signed release is verified.


### CURRENT ANDROID BASELINE REFERENCE — Statistics Lover 1.0.37

- The authoritative APK baseline is **Statistics Lover 1.0.37 / versionCode 38**.
- Dedicated Android source commit: `1b101de64428322554afe1f637c708d25ef54491`.
- Android workflow run: **37189418107 — SUCCESS**.
- Signed release artifact ID: **11297979731**.
- Signed APK SHA-256: **`1ee53781bcd0e3375f4a458768c50c292d2cea97499e6de48de1a660c84a1415`**.
- Auto-update channel: **1.0.37 / versionCode 38**.
- The clean original **1254×1254** Statistics Lover logo is the canonical logo source for both Android splash and website/header work.
- Web original-logo commit `06d0d0a769198814007f01f169c832bd25f0722b` has now passed GitHub Quality run **37189461579**.
- At the last Vercel poll, no deployment for exact commit `06d0d0a...` had appeared yet. Do not claim the matching 1254×1254 web/header logo is live until a Vercel deployment for that exact commit is verified and assigned.
- Future Android work must start from 1.0.37 rather than older 1.0.35/1.0.34 splash experiments.


## LOGO / APK STARTUP CHECKPOINT — 2026-10-04

- User recording confirmed that the previously deployed logo appeared blank in the website header while Android also showed a blank custom splash.
- The 420×420 logo copy previously treated as healthy was structurally damaged despite having a JPEG header; strict decoding of the same bytes extracted from Android 1.0.38 failed.
- Web authoritative logo source is now the clean pre-corruption 240×240 JPEG blob `86549c806ec54b82cbe8765082cffcc7a0a4c28f`.
- Web repair commit: `faa50b124acbed7c48fa02aef3dbdba54e8decad`.
- New cache-safe asset: `statistics-lover-logo-clean.jpg`.
- Header imports the new clean asset; old public and bundled logo paths were also overwritten with clean bytes to prevent accidental reuse.
- Service-worker cache advanced to `statistics-lover-static-v13`; public cache-bust is `?v=20261004-5`.
- Vercel deployment `dpl_C3iFuqcRcwxsuxugG5zxcCwU9ZA6` is READY and `statistics-lover.vercel.app` is mapped to it.
- Live production bundle `index-8bpmSzop.js` renders the header `brand-logo` from bundled asset `/assets/statistics-lover-logo-clean-Dqadk_XN.jpg`.
- The bundled asset returns HTTP 200, `image/jpeg`, 13085 bytes, JFIF.
- Matching Android baseline is **Statistics Lover 1.0.39 / versionCode 40**, which removes the second custom splash overlay and changes the launcher icon to the Statistics Lover logo.


## STAGE 1 COMPLETE — Authentication, roles and authorization (2026-10-04)

- Stage 1 of the post-APK platform audit is complete.
- Live Supabase role/RLS acceptance was executed using rollback-only transactions; **no permanent account, role, course, assignment, or suspension changes were retained**.
- Verified role boundaries:
  - Student isolation: **PASS**.
  - Teacher assignment-scoped access: **PASS**.
  - Content Manager content scope: **PASS**.
  - Admin normal staff grant + privileged escalation block: **PASS**.
  - Owner privileged role authority: **PASS**.
  - Suspended-account server enforcement: **PASS**.
- Every public application table currently reports RLS enabled.
- Frontend `RequireAuth` route matrix was reviewed and matches the intended five-role model.
- Current browser auth session restoration and suspension routing were reviewed.
- Production Vercel runtime errors for the checked 24-hour window: **none**.
- Supabase runtime Auth traffic shows successful login/refresh/logout; observed error classes were ordinary invalid-credential, stale-token/session and email-send-rate-limit cases.
- Supabase Security Advisor has one remaining Auth warning: **Leaked Password Protection Disabled**. This is an Auth configuration item, not a migration, and is deferred to production hardening because the connected toolset does not expose that setting.
- `native-api` remains `verify_jwt=false` intentionally because it mixes public auth actions with token-protected actions. Protected actions validate/use the supplied access token and remain constrained by RLS. Do not flip the entire function to platform JWT verification without first splitting public/protected endpoints.
- Android **1.0.41 / versionCode 42** remains the authoritative APK baseline; Stage 1 made no Android release changes.
- Repeatable rollback-only test suite added at `database/tests/auth_role_acceptance.sql`.
- Audit record added at `docs/STAGE1_AUTH_AUDIT.md`.
- Next major checkpoint: **Stage 2 — Student end-to-end workflow**, including enrollment isolation, learning content release boundaries, lectures/resources, assignments/submissions, tests/results, notifications and orders.


## STAGE 2 COMPLETE — Student end-to-end workflow (2026-10-04)

- Stage 2 was executed against the connected live Supabase project with temporary fixtures inside a transaction; **all fixture/data changes were rolled back**.
- Student workflow acceptance: **PASS**.
- Verified:
  - active enrollment grants protected batch learning access;
  - a non-enrolled catalog batch does not grant protected content access;
  - released lectures are visible and future lectures are hidden;
  - raw lecture delivery/provider-source rows remain hidden from students;
  - safe delivery-action RPC exposes only allowed released actions;
  - learning-resource RPC exposes released resources only; future/draft resources remain hidden;
  - released assignments appear, future/draft assignments do not;
  - open assignment submission works; future assignment submission is rejected;
  - assigned open test schedules appear through the student RPC;
  - raw question bank, answer keys and internal attempt snapshots are not directly readable;
  - active attempt payload is sanitized and contains no answer-key fields;
  - answer-save + submit flow works;
  - manual result policy withholds results until staff release;
  - released result becomes visible and contributes to student analytics;
  - notifications are isolated by user and availability window;
  - mark-read and notification-preference updates operate on the current user;
  - student can create/read an own pending commerce order and cannot read another user's orders.
- Student pages/services were checked against these same server-authoritative RPC/RLS surfaces.
- Audit record: `docs/STAGE2_STUDENT_AUDIT.md`.
- Repeatable test: `database/tests/student_workflow_acceptance.sql`.
- No production schema or Android changes were required. Android **1.0.41 / versionCode 42** remains the authoritative APK baseline.
- Next checkpoint: **Stage 3 — Teacher workflow and assignment-scoped authoring/attendance/grading/testing boundaries**.


## STAGE 3 COMPLETE — Teacher scoped workflow (2026-10-04)

- Stage 3 teacher end-to-end acceptance is complete and **PASS**.
- One real production defect was discovered and fixed:
  - teacher lecture creation and assignment creation failed when the frontend requested the newly inserted row/id (`INSERT ... RETURNING`);
  - plain inserts worked, proving the insert authorization itself was correct;
  - the failure came from self-referential teacher SELECT policies that re-queried the newly inserted table row by id.
- Live Supabase migration `teacher_insert_returning_rls` applied successfully.
- Repository migration: `database/migrations/0033_teacher_insert_returning_rls.sql`.
- The fix keeps existing teacher scope boundaries and only rewrites teacher SELECT visibility to equivalent row-field checks.
- Regression probes for frontend-style lecture/assignment creation with returned rows: **PASS**.
- Full rollback-only teacher matrix: **PASS**.
- Verified:
  - subject assignment grants batch read context but not whole-batch management;
  - assigned subject/module authoring works;
  - unassigned subject/module authoring is blocked;
  - lecture delivery, resources, assignments, attendance, grading, question-bank, test builder/scheduling/analytics and subject announcements work in assigned scope;
  - whole-batch resource/assignment/test/announcement operations remain blocked for a subject-scoped teacher;
  - audit logs/settings remain inaccessible and direct profile visibility remains own-profile only.
- Audit record: `docs/STAGE3_TEACHER_AUDIT.md`.
- Regression/acceptance test: `database/tests/teacher_workflow_acceptance.sql`.
- Android **1.0.41 / versionCode 42** remains unchanged.
- Next checkpoint: **Stage 4 — Content Manager content lifecycle and publishing boundaries**.


## STAGE 4 COMPLETE — Content Manager lifecycle (2026-10-04)

- Stage 4 Content Manager acceptance: **PASS**.
- Rollback-only live fixtures verified end-to-end academic/content lifecycle.
- Allowed and verified:
  - course create/publish/archive;
  - batch create/activate;
  - subject/module create/publish;
  - lecture create/publish;
  - protected delivery source;
  - learning resources/sources;
  - assignments;
  - question bank;
  - test builder, schedules and analytics;
  - scoped announcements.
- Restricted and verified:
  - hard-delete remains admin/owner-only;
  - enrollment administration blocked;
  - teacher assignment administration blocked;
  - commerce offer mutation blocked;
  - staff/role assignment blocked;
  - attendance marking blocked;
  - audit logs/settings blocked;
  - direct profile visibility remains own profile only.
- Frontend role gates match the database boundary; `AcademicManagementPage` already hides delete controls from Content Manager.
- Audit: `docs/STAGE4_CONTENT_MANAGER_AUDIT.md`.
- Acceptance test: `database/tests/content_manager_workflow_acceptance.sql`.
- No schema fix was required in Stage 4.
- Android **1.0.41 / versionCode 42** remains unchanged.
- Next checkpoint: **Stage 5 — Admin and Owner administration, commerce, audit/settings and privileged-role boundaries**.


## STAGE 4 COMPLETE — Content Manager content lifecycle (2026-10-04)

- Stage 4 Content Manager workflow acceptance: **PASS**.
- Live tests used rollback-only fixtures; **no temporary content, roles, enrollments, assessments, announcements, or commerce data were retained**.
- Verified Content Manager can create/edit/publish:
  - courses and batches;
  - subjects, modules and lectures;
  - lecture delivery sources;
  - learning resources/provider sources;
  - assignments;
  - question bank entries;
  - tests and schedules;
  - manual result-release state;
  - announcements.
- Verified restricted boundaries:
  - own-profile-only identity visibility;
  - no enrollment visibility/management;
  - no commerce-order visibility;
  - no audit-log/settings visibility;
  - no privileged role escalation;
  - core academic/content deletion remains Admin/Owner-only.
- Frontend delete affordances for core content already match those RLS boundaries; schedule deletion is intentionally staff-scoped.
- Audit record: `docs/STAGE4_CONTENT_MANAGER_AUDIT.md`.
- Repeatable test: `database/tests/content_manager_workflow_acceptance.sql`.
- No schema or Android change was required in Stage 4.
- Android **1.0.41 / versionCode 42** remains authoritative.
- Next checkpoint: **Stage 5 — Admin and Owner operations, enrollment/staff/commerce/settings/audit and destructive-operation boundaries**.


## STAGE 5 COMPLETE — Admin & Owner operations (2026-10-04)

- Stage 5 operational acceptance: **PASS**.
- Owner workflow was exercised live with rollback-only fixtures.
- Verified Owner operations:
  - platform-wide profile visibility;
  - audit log and application-settings access;
  - enrollment CRUD;
  - teacher-role/assignment administration;
  - commerce order visibility;
  - manual payment finalization;
  - receipt creation;
  - paid-order enrollment/access provisioning;
  - protected settings update;
  - destructive core-content deletion.
- Admin privilege boundaries remain verified by Stage 1 live rollback tests:
  - Admin can grant Teacher/Content Manager;
  - Admin cannot grant Admin/Owner;
  - Owner remains the privileged role authority.
- Live Admin/Owner RLS policies were re-reviewed and match the frontend route model for enrollments, commerce, audit, settings, staff and destructive operations.
- The combined test that would temporarily rewrite the real Owner identity into Admin was not forced after the safety layer blocked that pattern; no bypass was attempted.
- Audit record: `docs/STAGE5_ADMIN_OWNER_AUDIT.md`.
- Repeatable Owner test: `database/tests/admin_owner_operations_acceptance.sql`.
- No schema or Android change was required in Stage 5.
- Android **1.0.41 / versionCode 42** remains authoritative.
- Next checkpoint: **Stage 6 — production hardening, runtime health, performance/security advisors, deployment consistency and final audit closure**.


## STAGE 6 COMPLETE — Production hardening and audit closure (2026-10-04)

- The staged post-APK platform audit is complete through Stage 6.
- Runtime/deployment checks:
  - latest completed GitHub Quality run before the Stage 6 checkpoint: **PASS**;
  - Vercel runtime error scan for the checked 24-hour window: **no runtime error clusters**;
  - canonical website, manifest and service worker return HTTP 200;
  - canonical security headers are present;
  - service-worker cache remains `statistics-lover-static-v13`.
- Supabase Security Advisor remaining warning:
  - **Leaked Password Protection Disabled** — external Auth configuration item; connected tools do not expose this setting.
- Supabase Performance Advisor found 4 unindexed foreign keys.
- Live migration `foreign_key_covering_indexes` applied successfully.
- Repository migration: `database/migrations/0034_foreign_key_covering_indexes.sql`.
- Added indexes:
  - `learning_resource_sources_created_by_idx`;
  - `learning_resources_created_by_idx`;
  - `lecture_attendance_marked_by_idx`;
  - `teacher_assignments_assigned_by_idx`.
- Remaining advisor findings about unused indexes and multiple permissive RLS policies are intentionally deferred until representative production traffic exists; changing them now would add regression risk without a demonstrated bottleneck.
- Audit closure:
  - Stage 1 Auth/Roles: PASS.
  - Stage 2 Student: PASS.
  - Stage 3 Teacher: PASS after teacher `INSERT ... RETURNING` RLS fix.
  - Stage 4 Content Manager: PASS.
  - Stage 5 Admin/Owner: PASS.
  - Stage 6 Hardening/Runtime: PASS with external configuration items noted.
- Audit record: `docs/STAGE6_PRODUCTION_HARDENING.md`.
- Android **1.0.41 / versionCode 42** remains the authoritative APK baseline.
- Remaining external/configuration work:
  1. enable Supabase leaked-password protection;
  2. configure/verify production email and WhatsApp delivery credentials before depending on those channels;
  3. revisit performance-only RLS/index advisor findings after meaningful production traffic exists.


## STAGE 7A COMPLETE — Razorpay payment backend foundation (2026-10-04)

- Payment gateway integration has started from the audited Stage 6 baseline.
- Razorpay selected as the first gateway adapter because the commerce schema already supports `razorpay` and Statistics Lover pricing is INR-oriented.
- Live Supabase migration `razorpay_gateway_foundation` applied.
- Repository migration: `database/migrations/0035_razorpay_gateway_foundation.sql`.
- New live Edge Functions:
  - `razorpay-checkout` — **ACTIVE**, `verify_jwt=true`;
  - `razorpay-webhook` — **ACTIVE**, `verify_jwt=false` because Razorpay cannot supply a Supabase user JWT; the function verifies the Razorpay HMAC itself.
- Security/authorization:
  - provider order binding is service-role-only;
  - gateway order refs are unique per provider;
  - browser never receives Razorpay Key Secret;
  - checkout callback HMAC uses the server-stored Razorpay order id;
  - payment status/amount/currency are re-verified server-side before existing payment finalization/enrollment provisioning;
  - webhook raw body is HMAC-verified;
  - deterministic provider event ids preserve idempotency.
- Rollout gate added: `commerce_razorpay_enabled=false`.
- Public safe config RPC `get_public_commerce_config()` returns only the enabled boolean.
- Required custom Edge Function secrets are not yet configured through the connected toolset:
  - `RAZORPAY_KEY_ID`;
  - `RAZORPAY_KEY_SECRET`;
  - `RAZORPAY_WEBHOOK_SECRET`.
- Required webhook URL: `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/razorpay-webhook`.
- Minimum webhook events: `payment.captured`, `payment.failed`.
- Do **not** enable Razorpay yet; first complete frontend wiring, then configure test-mode secrets/webhook, execute a sandbox payment, and only then flip the rollout gate.
- Android **1.0.41 / versionCode 42** remains unchanged; its WebView already handles `upi:` and `intent:` external navigation, so no Android change is currently required for Razorpay web checkout.


## STAGE 7B COMPLETE — Razorpay web checkout wiring (2026-10-04)

- Web checkout is now connected to the Stage 7A Razorpay backend and remains behind `commerce_razorpay_enabled=false`.
- Store behavior:
  - Razorpay disabled: existing manual-order behavior is preserved.
  - Razorpay enabled: Statistics Lover creates a server-authoritative `razorpay` order, opens Razorpay Standard Checkout, and sends only payment/order/signature callback values to the authenticated verification function.
- My Orders supports retrying pending Razorpay orders and shows a payment-success confirmation after verified checkout.
- New client helper: `src/features/commerce/razorpayCheckout.ts`.
- Public payment availability is read only through `get_public_commerce_config()`.
- Razorpay Key Secret is never present in browser code; only public Key ID is returned by the backend when checkout is prepared.
- Production CSP now allows `https://checkout.razorpay.com` plus required `https://*.razorpay.com` connection/frame endpoints.
- CI correction during Stage 7B:
  - fixed an accidental escaped-newline formatting error in `commerceService.ts`;
  - removed impure `Date.now()` use from React render; order expiration remains server-authoritative.
- GitHub Quality run **37200532510 — SUCCESS** (typecheck, lint, build).
- Stage 7B audit: `docs/STAGE7B_RAZORPAY_WEB_CHECKOUT.md`.
- Android remains **1.0.41 / versionCode 42**. No native change is currently required because the existing WebView handles JavaScript, third-party cookies, and external `upi:` / `intent:` schemes.
- Razorpay remains intentionally **disabled** until external Test Mode configuration is available.
- Required activation sequence:
  1. configure Supabase Edge Function secrets `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`;
  2. configure Razorpay Test Mode webhook to `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/razorpay-webhook` for at least `payment.captured` and `payment.failed`;
  3. execute one complete sandbox payment;
  4. verify order -> payment -> receipt -> enrollment and webhook idempotency;
  5. only then set `commerce_razorpay_enabled=true`.


## STAGE 7C COMPLETE — Razorpay pre-activation verification (2026-10-04)

- Statistics Lover-side Razorpay integration is complete up to the external merchant-credential boundary.
- Production frontend deployment:
  - source commit with deployed checkout tree: `94c478ad8da379e4531b31b95cb7432adb7f4e02`;
  - Vercel deployment `dpl_3nP47KJYuLgJcASzuXSRySB4dbwh` — **READY**;
  - GitHub Quality run **37200948393 — SUCCESS**;
  - canonical alias `statistics-lover.vercel.app` reassigned to this deployment;
  - live bundle `index-D4X7g2U9.js`;
  - live CSP verified to include Razorpay checkout script/connection/frame origins.
- Rollout state remains safe: `get_public_commerce_config()` returns `razorpay_enabled=false`.
- Live rollback-only internal Razorpay payment-domain acceptance: **PASS**.
- Verified:
  - student Razorpay order creation;
  - trusted provider-order binding;
  - amount mismatch rejection;
  - no premature enrollment on rejected payment;
  - valid verified payment -> paid order;
  - provider payment reference persistence;
  - receipt generation;
  - enrollment activation;
  - idempotent verified-event replay;
  - no duplicate payment event or receipt.
- Repeatable acceptance test: `database/tests/razorpay_gateway_acceptance.sql`.
- Audit record: `docs/STAGE7C_RAZORPAY_PREACTIVATION.md`.
- Required external Razorpay Test Mode configuration remains:
  - `RAZORPAY_KEY_ID`;
  - `RAZORPAY_KEY_SECRET`;
  - `RAZORPAY_WEBHOOK_SECRET`;
  - webhook URL `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/razorpay-webhook`;
  - events `payment.captured` and `payment.failed`.
- After external secrets/webhook are configured, execute a real Razorpay Test Mode sandbox payment and verify order -> payment -> receipt -> enrollment before setting `commerce_razorpay_enabled=true`.
- Do not commit or expose Razorpay Key Secret/webhook secret in browser code, Vercel public env, GitHub, or APK.
- Android remains **1.0.41 / versionCode 42**; no native change is required at this checkpoint.


## CONTEXT REFRESH — 2026-10-04 18:51 IST

- This refresh supersedes older handoff lines that still referred to recovered Android 1.0.15 / versionCode 16 or earlier UI-stabilization checkpoints as the current focus.
- Current canonical development head: `5c85c41383ce22708a1e188492642f997390fce6` — `chore: deploy latest develop to production`.
- Current `main` head: `a7cf2408b6b4d74d47f0b5d584c7dc7cd1e45381`. Do not assume `main` contains the newest implementation; verify `develop` first.
- Latest GitHub Quality for develop: run `37204654493` — **SUCCESS**.
- Latest Vercel develop deployment: `dpl_7y6tZKHaJdy6MFk11bvtQheb23XF` — **READY**.
- Canonical production URL and stable develop alias were fetched on this refresh and serve the same current application asset hashes, including the Razorpay-enabled CSP and PWA metadata.
- Android authoritative baseline remains **Statistics Lover 1.0.41 / versionCode 42**.
- Staged acceptance/hardening status remains complete through Stage 6; Stage 7A–7C Razorpay implementation/pre-activation verification is complete.
- Razorpay remains intentionally disabled until external Test Mode credentials/webhook and one end-to-end sandbox payment are completed.
- Remaining external configuration blockers:
  - Supabase leaked-password protection;
  - production email/WhatsApp provider credentials/templates;
  - Razorpay Test Mode secrets and webhook.


## RAZORPAY KYC PAUSE — Next payment milestone (2026-10-04)

- Razorpay gateway implementation is technically complete through the pre-activation stage.
- Current customer-facing gateway state remains intentionally **disabled** with `commerce_razorpay_enabled=false`.
- Razorpay merchant account/KYC has not yet been completed by the owner.
- Do not request, store, or paste Razorpay secrets into chat.
- The next payment-gateway action is intentionally paused until the owner confirms that **Razorpay KYC/account activation is complete**.
- When KYC is complete, continue in guided steps, one step at a time:
  1. enter Razorpay Test Mode;
  2. generate Test Mode API keys;
  3. create a dedicated Razorpay webhook secret;
  4. configure Supabase Edge Function secrets `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET`;
  5. configure the Razorpay Test Mode webhook to `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/razorpay-webhook`;
  6. enable at minimum `payment.captured` and `payment.failed` events;
  7. execute a full sandbox payment;
  8. verify order -> verified payment -> receipt -> enrollment -> webhook idempotency;
  9. only after the sandbox pass, set `commerce_razorpay_enabled=true`;
  10. later repeat the same controlled process with Live Mode keys/webhook after Razorpay live activation.
- Until KYC is complete, make no further Razorpay activation changes.
- Android remains **1.0.41 / versionCode 42** and requires no payment-specific rebuild at this checkpoint.


## RAZORPAY TEST-MODE SETUP RESUMED — 2026-10-06
- The Razorpay merchant account exists and KYC is **under review**, not yet approved.
- The owner explicitly authorized proceeding with **Test Mode** setup while KYC review is pending.
- Test-mode configuration and a sandbox transaction may proceed one step at a time; production/live payment activation still requires appropriate merchant approval and successful payment verification.
- Next user-facing step: sign into Razorpay's web dashboard and switch to **Test Mode**. Guide the owner through Test API key creation, safe Supabase secret configuration, webhook setup, and sandbox payment testing one step at a time after they confirm each screen.
- Never ask the owner to paste key secrets or webhook secrets into chat. Keep `commerce_razorpay_enabled=false` until Test Mode end-to-end verification has passed.
- Android 1.0.41/versionCode 42 stays unchanged.


## RAZORPAY TEST-MODE WEBHOOK DELIVERY VERIFIED — 2026-10-06

- Razorpay Test Mode account API key/secret have been saved by the owner in Supabase Edge Function secrets (not exposed to the chat).
- Separate webhook secret was saved in Supabase and entered into Razorpay; the owner confirmed the webhook settings screenshot:
  - URL `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/razorpay-webhook`;
  - enabled, in Test Mode;
  - events `payment.captured` and `payment.failed`.
- Owner created a standalone Razorpay Test Mode Payment Link for INR 1 and completed a simulated card payment.
- Supabase live function gateway logs show Razorpay's POST to the `razorpay-webhook` function on **2026-10-06 17:26:27 UTC**, sender `Razorpay-Webhook/v1`, returning **HTTP 200**.
- The standalone Payment Link is not mapped to an internal Statistics Lover commerce order. Thus this confirms **webhook delivery/HTTP success**, not full platform checkout, receipt, or enrollment.
- At this checkpoint the database has **zero active batch offers**, **one active batch**, **zero pending Razorpay commerce orders**, and the rollout flag `commerce_razorpay_enabled=false`.
- Next stage: design/create a controlled, reversible sandbox **Statistics Lover store offer** and test the actual checkout order -> Razorpay capture -> verified webhook/payment -> receipt -> enrollment end-to-end. Do not turn on the global rollout flag for actual customers prematurely; avoid exposing a test product on the public store without deliberate controls.
- KYC remains under review, live-mode activation is not authorized, and Android 1.0.41 remains unchanged.


## RAZORPAY RESTRICTED SANDBOX PREPARED — 2026-10-06

- Explicit authorization received to prepare an isolated INR 1 end-to-end checkout test.
- New hidden course `statistics-lover-razorpay-sandbox` remains **draft**, hidden batch remains **draft**, and offer remains **inactive**.
- Store RPC `get_public_batch_offers()` still returns no public offers.
- New `public.commerce_sandbox_orders` server-owned marker table is RLS-enabled; no public/anonymous/authenticated direct access.
- New `create_razorpay_sandbox_order()` RPC only allows active Owner to create or reuse a pending ₹1 Razorpay test order. Customer-facing order creation is unchanged.
- Razorpay checkout Edge Function permits a narrowly scoped bypass of the global disabled flag **only** for a server-marked test order belonging to a currently authorized Owner, of amount 100 paise in INR. Other users still receive 503.
- New Owner-only route: `/admin/razorpay-sandbox`.
- The actual simulated card payment remains a separate user action; do not claim this end-to-end test passed until receipt/enrollment and webhook idempotency are verified on a real sandbox gateway order.
- Keep `commerce_razorpay_enabled=false` and Android 1.0.41 unchanged.


## STAGE 7D — OWNER-ONLY ₹1 RAZORPAY SANDBOX (2026-10-06)

- Prepared private draft course + draft batch + inactive INR 1 offer. Public Store RPC still has **zero offers**.
- Dedicated active-Owner-only RPC `create_razorpay_sandbox_order()` creates or reuses an unexpired ₹1 test order and server-only marker row.
- Table `commerce_sandbox_orders` is RLS-enabled and unavailable for direct reads by normal/anonymous users.
- `razorpay-checkout` Edge Function version 4 ACTIVE with JWT verification, allowing a tightly constrained Owner+sandbox-marked+100-paise test order even though global `commerce_razorpay_enabled=false`. Public checkout stays disabled.
- Owner-only browser route: `/admin/razorpay-sandbox`.
- Rollback-only role/order/store-isolation acceptance: PASS. GitHub Quality 37504558472: SUCCESS.
- Source migration: `database/migrations/0036_razorpay_restricted_owner_sandbox.sql`. Repeatable test: `database/tests/razorpay_owner_sandbox_acceptance.sql`. Runbook: `docs/STAGE7D_RAZORPAY_SANDBOX.md`.
- Next action: verify canonical Vercel deployment then make exactly one Razorpay Test Mode checkout from Owner account and inspect captured payment, receipt, enrollment and webhook idempotency. **Do not claim real end-to-end success until then.**
- Keep global gateway disabled and Android 1.0.41 unchanged.


## RAZORPAY CHECKOUT AUTH FIX — 2026-10-06

- Owner reached `/admin/razorpay-sandbox` and used **Start ₹1 test checkout**.
- The Owner-authenticated `create_razorpay_sandbox_order()` RPC succeeded, producing a pending ₹1 Razorpay order with private marker and **no provider_order_reference**, so no gateway payment started.
- Live Supabase function logs for Razorpay checkout showed HTTP 401 even while the authenticated RPC returned HTTP 200.
- Cause identified: the stateless Edge Function was calling `supabase.auth.getUser()` without passing the user's bearer access token, so Supabase Auth looked for a non-existent local Edge session.
- Fix: parse/require a Bearer token from the request and call `supabase.auth.getUser(accessToken)` explicitly. This validates the session with Supabase Auth without weakening Owner/marker/price checks or disabling JWT enforcement.
- Global `commerce_razorpay_enabled=false` remains unchanged. The original pending test order is deliberately retained for retry.
- Must validate the corrected deployed Edge Function and retry in the Owner browser before claiming payment/receipt/enrollment success.


## RAZORPAY OWNER CHECKOUT — 403 PERMISSION FIX (2026-10-06)

- After Edge Function v5 corrected JWT validation, owner retested private ₹1 checkout and received **Payment request failed**.
- Live Supabase gateway logs: authenticated `/auth/v1/user` 200; `app_settings` 200; owned `commerce_orders` 200; `commerce_sandbox_orders` 200; but `GET user_roles?role=owner` returned **403**, leading to checkout 400. No Razorpay Order was created, no payment captured.
- Root cause: hardening intentionally revoked `service_role` direct SELECT on `user_roles` and `profiles`. Original checkout called `admin.from("user_roles")` and later `admin.from("profiles")`. This is an authorization integration defect, not a failure of the signed-in Owner.
- Narrow fix: build `userClient` with the bearer JWT verified by `auth.getUser(accessToken)`; read only that user's own `user_roles` and `profiles` through their authenticated RLS. Keep service role for the server-only sandbox marker and authoritative commerce order. No table grants/RLS policies weakened, no change to global `commerce_razorpay_enabled=false`.
- Await one real sandbox checkout retry; verify provider order binding -> captured test payment -> receipt -> enrollment, then webhook idempotency before declaring full success.


## RAZORPAY SANDBOX EDGE v6 — VERIFIED RLS INTEGRATION FIX (2026-10-06)

- Follow-up Owner sandbox failure `Payment request failed` was traced exactly with timestamped Supabase logs: checkout authenticated JWT 200, looked up owner sandbox marker 200, but service-role query to `public.user_roles` returned **403**. `public.profiles` also intentionally withholds service-role SELECT.
- Fixed `razorpay-checkout`: validated caller bearer JWT is now supplied to `userClient` as its global Authorization header. The Owner role check and caller's own profile are read with this caller-scoped client under existing RLS. Server-only order and marker queries remain under `service_role` as before.
- **No RLS change or broader table grants** were made.
- Live Edge Function `razorpay-checkout` **v6 ACTIVE**, JWT validation ON.
- Rollback-only Owner RLS acceptance test **PASS**: authenticated Owner can read their own `user_roles` and `profiles`, no service-role grants required.
- GitHub Quality run **37506464229 SUCCESS**, typecheck/lint/build.
- Vercel deployment `dpl_4uCRrrFYD2Vai4v9ERotYNyP92hP` **READY**, aliased to `statistics-lover.vercel.app`.
- Canonical `/admin/razorpay-sandbox` GET 200 with CSP present.
- The private ₹1 sandbox order is still pending and has no gateway provider order reference; no payment has been captured.
- The global Razorpay setting remains `commerce_razorpay_enabled=false`. Public offers count remains zero.
- Next step is **a single Owner browser retry** of `Start ₹1 test checkout` using official Razorpay Test Mode card; inspect result and verify order -> payment -> receipt -> enrollment -> webhook replay/idempotency. Do not claim this end-to-end test has passed until it actually does.
- Android 1.0.41/versionCode 42 unchanged.


## RAZORPAY CHECKOUT v7 — SEPARATE TOKEN VERIFICATION FROM OWNER RLS (2026-10-06)

- Owner screenshot at ~17:51 UTC showed `Authentication required` after v6. The private order RPC returned HTTP 200 and authenticated JWT (ES256, Owner user, unexpired token) was present in the Edge request; checkout v6 returned 401 without an observable `auth/v1/user` request.
- v5 successfully verified the Owner via `auth.getUser(accessToken)` but failed at a separate direct service-role `user_roles` SELECT (403); v6 added the caller Authorization header directly to that same GoTrue client, unintentionally regressing token verification.
- v7 separates clients: `tokenVerifier.auth.getUser(accessToken)` with no global Authorization header, and `callerClient` carrying that **verified JWT** for own `user_roles`/`profiles` RLS lookups.
- Only minimal diagnostic code logs on a failed token verification (no token, IDs or credentials), with actionable session text. No change to public gateway flag, Owner restriction, or service-role table grants.
- Recheck production deploy and GitHub quality, then retry actual ₹1 Test Mode checkout. Do not claim payment success without verified captured event, receipt, enrollment, and webhook idempotency.


## RAZORPAY CHECKOUT — TEST MODE CREDENTIALS BLOCKER (2026-10-06)

- Owner retried the private ₹1 test checkout on Edge v7 at ~17:59 UTC. The browser reported **"Authentication failed"**.
- Live logs confirm the **Statistics Lover authentication path is healthy**: Owner sandbox order RPC 200; Supabase Auth `/auth/v1/user` 200; app setting 200; owned order read 200; private sandbox marker 200; Owner role read via caller JWT 200.
- The next operation is `POST https://api.razorpay.com/v1/orders` with `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`. It returned Razorpay's upstream **"Authentication failed"** error, surfaced to the browser by the checkout function as HTTP 400. Razorpay documents that error for mismatched, expired, revoked or wrong-mode API credentials.
- Existing private order remains **pending**, unbound to a Razorpay provider order (no `provider_order_reference`), and has no recorded payment. No real payment occurred.
- Added explicit Razorpay upstream-auth error mapping (without exposing secrets, Key ID or token) so next attempt indicates **API key configuration**, not Statistics Lover login.
- The owner previously regenerated a Razorpay Test Key pair. **Manual owner step required:** in Supabase Edge Function Secrets, overwrite **both** `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` with the latest matched **Test Mode** pair exactly as saved/downloaded (trim leading/trailing whitespace). Do not regenerate a third time unless the saved Secret is lost. Do not share keys in chat.
- Other secret `RAZORPAY_WEBHOOK_SECRET` and existing test webhook configuration should remain unchanged.
- This ChatGPT connector cannot read or update Supabase Edge Function secrets; never attempt to infer or export them. Once the owner confirms both values saved, retry `/admin/razorpay-sandbox` and verify payment, receipt, enrollment, webhook idempotency.
- Keep `commerce_razorpay_enabled=false` and public offers at zero; Android 1.0.41 remains unchanged.


## RAZORPAY TEST CREDENTIALS RECHECK — 2026-10-06 18:12 UTC

- After the owner reported updating Supabase's `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`, the owner retried the private ₹1 Owner sandbox checkout.
- Live Supabase function logs at **18:11:08 UTC** and **18:12:26 UTC** explicitly recorded `razorpay-checkout: Razorpay API credentials rejected {status:401, endpoint:'orders'}`. Thus failure is **upstream Razorpay Orders API HTTP 401**, not login, RLS, or missing webhook.
- The currently active Razorpay checkout Edge Function was **version 12** when checked, `ACTIVE`, with JWT verification enabled. Its Orders API request builds HTTP Basic authorization from the configured `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET`.
- Public gateway flag remains `commerce_razorpay_enabled=false`; one private pending INR 1 test order was present with **no gateway provider reference** (not paid or captured). Public offers remain zero.
- No additional application code change is indicated. The next dependency is an owner action in Razorpay **Test Mode**: regenerate a **single matching Key ID + Key Secret pair**, immediately save/download both, and replace BOTH Supabase Edge Function secrets (raw values with no quote or whitespace). Regeneration revokes prior pair; never mix old and new credentials. Leave `RAZORPAY_WEBHOOK_SECRET` unchanged, and don't paste secrets into chat.
- Only after replacing the pair should the Owner retry `/admin/razorpay-sandbox`. Verify Razorpay creates an order, then sandbox payment capture, signed verification/webhook, receipt, enrollment, idempotency; keep public gateway OFF until full validation and merchant approval.


## STAGE 7E COMPLETE — RAZORPAY ₹1 END-TO-END SANDBOX PASS (2026-10-06)

- Owner completed a real **Razorpay Test Mode** ₹1 payment through Statistics Lover's private Owner-only `/admin/razorpay-sandbox` flow.
- Verified directly in live Supabase:
  - paid order `754107b7-5c9c-46b5-88a2-fc858c75f7bc` with Razorpay order reference `order_Tkif3DIYBkbr6k`;
  - payment reference `pay_TkihnbgMzwosmA`, verified captured event `payment:pay_TkihnbgMzwosmA:captured`;
  - paid at **2026-10-06 18:23:25 UTC**, correct total **INR 1.00 / 100 paise**;
  - exactly **one** verified payment row, **one** receipt, **one active sandbox enrollment**;
  - captured payment row's `payload.source=webhook`, `status=captured`, `captured=true`; the Razorpay webhook handler validates its `x-razorpay-signature` HMAC before recording;
  - rollback-only replay of the exact verified provider event **PASS**, unchanged payment/receipt/enrollment counts (1/1/1).
- External Razorpay Test API key pair is now functional. Supabase checkout Edge Function was **v14 ACTIVE** with JWT verification on.
- Public `commerce_razorpay_enabled=false` **unchanged**, public store offers count **0**. No real-money purchases enabled.
- A **second** sandbox order `8d8f2f77-2261-4cea-9082-4ccfc68eb7c4` remained **pending** after the successful payment and had no captured payment/receipt/enrollment. **Do not submit another payment** for it; leave for orderly sandbox cleanup/expiry.
- Full Stage 7E report: `docs/STAGE7E_RAZORPAY_SANDBOX_PAYMENT_VERIFIED.md`.
- Remaining business blocker: Razorpay **KYC/live account approval**, followed by separate controlled Live Mode key/webhook configuration, real-mode verification, launch authorization and production readiness review. **Do not turn on the public Razorpay flag automatically.**
- Android **1.0.41 / versionCode 42** remains untouched.


## FUTURE BACKEND STORAGE EVALUATION — 2026-10-07

- Owner raised concern about Supabase free-tier **database storage limits** and requested that alternative backends be documented for future consideration.
- **No migration is authorized or planned now. Keep Supabase as the active authentication, PostgreSQL database, storage, RPC/RLS, and Edge Functions backend.** Do not change current production configuration, deployments, or application code based on this note.
- Before revisiting, measure actual Supabase database size, table/index growth, file-storage usage, and expected growth; distinguish database storage from object storage and egress. Optimize and archive data where safe before proposing migration.
- Potential alternatives to evaluate: **Neon PostgreSQL** (closer SQL compatibility, but free database allowance may not materially exceed Supabase and auth/storage/RLS/functions need replacement); **Cloudflare D1 + Workers** (potentially more generous database capacity but SQLite conversion and major rewrite of PostgreSQL/RPC/RLS/auth workflows); **Appwrite** (integrated services but substantial schema and authorization migration). Compare current published pricing/limits when decision is revisited.
- Preserve Google Drive as the video provider unless separately authorized. Any migration requires a full impact assessment covering user accounts, RLS/permissions, course/assessment records, private assignment attachments, payment webhooks, Razorpay checkout/receipts/enrollment, and rollback/testing before approval.
- This is a **future research option only**, not a decision to switch backend or frontend hosting.

## ANDROID 1.0.41 COLD-START 404 — ROOT CAUSE IDENTIFIED, FIX DEFERRED (2026-11-12)

- Owner reports the installed Android app opens a **404 Not Found** page on every cold launch. Tapping **Go home** opens the website homepage successfully; closing/reopening returns to the 404. Android App info screenshot confirms installed app version **1.0.41**.
- Investigation covered both GitHub repositories:
  - Web app: `ashukla1707-beep/statistics-lover`, active development branch `develop`; production branch `main`.
  - Native Android app: `ashukla1707-beep/statistics-lover-android`, active branch `main`. This is the authoritative Android source; the old `android-app/` directory in the web repository is an outdated mirror and must not be treated as the current APK source.
- Android source verification:
  - `app/build.gradle.kts` on Android `main` sets `applicationId=com.statisticslover.app`, `versionCode=42`, `versionName=1.0.41`.
  - Both debug and release `BuildConfig.APP_URL` are set to `https://statistics-lover.vercel.app/app-start`.
  - `NativeMainActivity.java` calls `webView.loadUrl(BuildConfig.APP_URL)` on a fresh launch.
  - `downloads/version.json` confirms versionCode 42 / versionName 1.0.41 and published APK SHA-256 `69c31479d1eed910e71ee838023446dd00c08fb52a433c75d399c6dd9f8e3c31`.
- Web route verification:
  - Web `develop` branch `src/App.tsx` defines the native-shell-only `/app-start` startup route. It redirects non-native browsers to `/`; for the native shell it waits for auth/session restoration and then directs signed-in users to Dashboard, signed-out users to Home, and suspended users to the Suspended page.
  - Web `main` branch `src/App.tsx` does **not** define `/app-start`.
  - Vercel production deployment checked on 2026-11-12 was **READY**, built from web `main` commit `9bcc232417af53354316a8dafc8c3d35f688b9e8` (message: `fix: aggregate topic labels consistently across different test sections`).
  - Both branches have SPA rewrites in `vercel.json`; the relevant mismatch is that the production React app's route table lacks `/app-start`, while the Android APK explicitly requests that path.
- **Diagnosis:** The confirmed Android launch path and production/develop route mismatch explain the observed cold-start 404 and why navigating to `/` works. This is a web release/branch synchronization issue, not evidence of a Supabase outage or a broken APK install.
- **Deferred fix (owner said “we will do it later” on 2026-11-12):** Do not change files, deploy, rebuild APK, or switch the APK URL now. At the next authorized release, follow the project's normal release procedure to promote the intended `develop` web changes (including `/app-start`) to production `main`, then verify the production route and Android cold-start behavior.
- Keep `/app-start` as the intended APK startup route; do not replace it with `/` as a workaround because the route handles native splash/session restoration and role-aware startup.
- Before executing the deferred release, re-check current `develop` and `main` heads, inspect the full diff and release scope (develop may contain unrelated work), confirm the latest Vercel production deployment/alias, and run route checks for both `/` and `/app-start`. Then ask/obtain explicit authorization before promoting/deploying. After deployment, test the APK cold launch, Go home, back navigation, and signed-in/signed-out startup.
- No application code or deployment was changed as part of the 2026-11-12 investigation.


## EXAM PLATFORM HANDOVER — 2026-12-17 (PAUSE UNTIL NEXT WORK SESSION)

### Repository state
- Work is isolated on `feature/exam-platform-expansion` in `ashukla1707-beep/statistics-lover`; `develop` remains the base/source branch and `main` production.
- Branch head at the time this note was written: `95831832cc4ed7adfe32be5cb51d0f19557a1e5f`.
- The feature branch contains exam-platform changes, security hardening, analytics, and migration filename cleanup. Do not merge, deploy to production, or apply production migrations without explicit owner approval.
- A Vercel Preview URL was surfaced in the conversation as `https://statistics-lover-h4t0r27o3-statistics-lover.vercel.app` with a reported READY deployment. Treat this as a preview link only; re-check the current Vercel deployment and branch association before relying on it. READY means deployment built, not that all application flows or DB migrations are verified.
- Previous attempt to run local Git/build checks was blocked by unavailable GitHub DNS/network in the execution environment. GitHub Actions had no successful run for the latest feature-branch commit when last checked. Typecheck, lint, build and end-to-end tests remain unverified.

### Study Material — IMPORTANT GAP
- The product requirement is a distinct Study Material module, separate from Question Bank and Test Builder.
- Required content: theory, notes, formulas, rendered/editable LaTeX, diagrams/images, solved examples; organize by course/batch, subject, chapter and topic; staff can create, edit, publish/manage content.
- Study Material is NOT implemented as part of the current feature-branch changes. No complete Study Material page/service/schema/workflow was identified in the branch diff. Do not tell the owner it is complete.
- Next work session: inspect the existing content/course/module/lecture infrastructure and navigation/permissions; design and implement a proper separate Study Material module with persistence and RLS. Do not overload Question Bank records or treat lectures as proof that the requested full module exists. Confirm whether chapters/topics should map to existing modules/lectures before schema changes.

### Question Bank — CURRENT CODE CHANGES
- Existing Question Bank was enhanced (not rebuilt from scratch) in `src/features/admin/QuestionBankPage.tsx`, `src/features/admin/questionBankService.ts`, and related styles/components.
- Existing scope selection uses course → batch → subject, with module/lecture organization. The product rule remains strict: questions are authored for a selected batch and subject and must not be automatically shared/reused across different batches or subjects. Verify actual backend scope enforcement/RLS; UI filters alone are not sufficient.
- Manual question types supported in current UI/service: single choice, multiple choice, numeric and short text. Descriptive questions remain future work.
- Question metadata includes difficulty, source/PYQ year, marks, negative marks, explanation, status (draft/published/archived), options/answers.
- Added MathContent renderer/component and math styles for mathematical prompt content. Verify LaTeX editing/rendering in prompt, options, explanation and student/PDF contexts.
- Question Bank list has search/filter/pagination (20 rows per page is display pagination, not intended as a storage limit).
- Added client-side draft persistence for current authoring/import state.
- Added file import in QuestionBankPage for CSV, Excel .xlsx, and Word .docx. It requires headers including `type,prompt,options,correct_answer`; optional fields include explanation, marks, difficulty. Options and multiple correct answers are pipe-separated.
- Import constraints currently in code: maximum 200 questions per file and 5 MB file size; legacy .xls/.doc unsupported. The UI parses and previews rows, validates them, saves valid questions as drafts, and retries only unsaved rows. Confirm whether this per-file cap is acceptable or should be raised/removed (user's overall requirement is no fixed question-bank count cap; per-import batch cap was added in code).
- Imported questions are saved as drafts; teacher review before publication is required.
- Question image/PDF extraction code exists in `src/features/admin/QuestionImageImport.tsx` and related styles. It uses browser-local extraction/OCR per docs; not externally AI-backed. Validate printed and handwritten input quality, PDF support, math/diagram preservation, language assets and review/edit/save workflow. Do not claim extraction is production-tested.
- Bulk import and image/PDF extraction are code-implemented but not end-to-end verified. Do not claim complete/working until tested against a safe development Supabase environment.

### Test Builder relationship
- Test Builder can select questions from the selected batch/subject Question Bank and create additional inline test-only questions.
- Inline test-only questions are stored with the test placement and must never be saved into or shared through Question Bank.
- Current types: single choice, multiple choice, numeric, short text; descriptive future.
- Test Builder, test-only snapshot, student runner, analytics, answer-key protection, and PDF export changes are documented in earlier project context and `docs/EXAM_PLATFORM_EXPANSION.md`.
- Student attempt autosave/manual-submit overlap guard was changed in `src/features/courses/StudentTestAttemptPage.tsx`.

### Migrations and safety
- New migrations: `0040_test_only_assessment_questions.sql`, `0041_test_only_question_security_hardening.sql`.
- A pre-existing duplicate migration prefix was addressed by renaming `0009_delivery_source_creator_index.sql` to `0042_delivery_source_creator_index.sql`; the feature branch migration directory was checked and reported no duplicate version prefixes after cleanup.
- Migration files have NOT been applied to Supabase in this work. Validate ordering, SQL compatibility, function signatures, RLS policies/grants, answer-key non-disclosure and result-release behavior on a separate development Supabase project first.
- No production database migrations, production deployment, merge, or PR were performed/authorized.
- Never request or paste provider secrets in chat. No external AI provider is currently part of the agreed image extraction approach; local browser OCR was specified.

### Next work session — resume checklist
1. Re-check feature branch head and current Vercel preview URL/status/commit.
2. Run TypeScript typecheck, lint and production build; fix issues on the feature branch.
3. Inspect full migration history (including historical duplicate versions), verify 0040/0041 dependencies and RLS/RPC answer-key protections; apply only to a dedicated development Supabase project after review.
4. End-to-end test Question Bank manual CRUD, batch/subject isolation, CSV/XLSX/DOCX import, row validation/retry, image/PDF OCR extraction and review/publish.
5. Implement the separate Study Material module (theory/notes/formulas/diagrams/solved examples; course/batch/subject/chapter/topic hierarchy; editor, persistence, access control and student view).
6. Test Test Builder bank selection and test-only question isolation, student attempts/scoring/result release, analytics and PDF paper/key/solutions.
7. Report verified vs unverified items clearly. Keep production untouched unless owner explicitly authorizes release.

### Owner's latest instruction
- Owner asked to update this project context and continue tomorrow. Pause work here; resume from the checklist above in the next session.

## DEPLOYMENT CHECKPOINT — CLOUDFLARE FEATURE PREVIEW VERIFIED; VERCEL RELEASE DEFERRED (2026-12-28)

- Owner chose to pause the Cloudflare production switch and resume the release through **Vercel tomorrow**. This is the latest hosting/release decision and supersedes any implication that the Cloudflare production branch should be changed now.
- Cloudflare remains connected to the GitHub repository and has successful feature-branch build/deploy evidence:
  - Worker/service: `statistics-lover`;
  - branch: `feature/exam-platform-expansion`;
  - source commit shown in Cloudflare: `1af9f12` (full SHA previously verified as `1af9f126421376bb17a388c1e5acbebf64334ac3`);
  - build ID: `bcadac7b`;
  - build command: `npm run build`;
  - deploy command: `npx wrangler preview`;
  - Cloudflare displayed successful initialization, clone, install, build and deploy stages.
- The owner opened the feature preview at `https://feature-exam-platform-expansion-statistics-lover.hiddenlovewithstatistics.workers.dev/dashboard` and explicitly confirmed that the dashboard and login work and that they can use the application. This is user-reported browser acceptance, not an independently automated end-to-end test.
- Cloudflare Production was inspected and remains on branch `main`; active production version shown was `1180efc4`, deployed 11 days earlier at the time of inspection. No Cloudflare production branch setting, traffic allocation, production deployment, Git merge, PR, or Supabase migration was changed.
- Cloudflare settings showed this service is a static-assets-only Worker. The production Builds settings were not inspected to completion; do not infer that changing the branch is the correct release action.
- **Next session (owner requested Vercel tomorrow):**
  1. Re-check current GitHub heads for `feature/exam-platform-expansion`, `main`, and `develop`; the feature SHA above is the last confirmed checkpoint, not an assumption about tomorrow's latest head.
  2. Re-check Vercel project/deployment history, current production alias and exact deployment commit. Earlier successful production history showed a direct Vercel production deployment from `feature/exam-platform-expansion`; do not merge the heavily diverged feature branch into `main` merely to release it.
  3. Verify the exact intended feature commit with current CI/build checks and inspect any required Supabase migrations/schema dependencies before release. A Cloudflare preview build does not prove database compatibility or production readiness.
  4. Check current Vercel deployment limits/status. The previously observed Vercel rate-limit failure was specific to the then-current commit/time; re-check rather than assuming the limit remains exhausted.
  5. Use the previously established Vercel production release approach only after verifying the target commit and obtaining the owner's explicit go-ahead for the production deployment. Preserve the current production deployment as the rollback point.
- Until that review and authorization, keep Vercel production and Cloudflare Production unchanged. Cloudflare preview is a verified test environment only; it is not the production release.


## ANDROID UPI CHECKOUT — FIX INTEGRATED, PRODUCTION VERIFICATION PENDING (2026-12-29)

- Android app repository: `ashukla1707-beep/statistics-lover-android`; native Android source of truth is that repository, not the legacy `android-app/` mirror in the web repository.
- Android PR #2 was merged to Android `main`: commit `f5b8df246552a651d5d3a40b985f192f7d863d27`, version **1.0.43 / versionCode 44**. The signed release APK was built/published. The app's WebView startup URL remains `https://statistics-lover.vercel.app/app-start`.
- Native UPI intent handling is implemented in `NativeMainActivity.java`: intercept `upi:` and `intent:` navigation and open the external payment app; Android manifest package visibility queries include GPay, PhonePe, Paytm and BHIM. Do not replace the native app shell with a full-WebView wrapper.
- Website-side Razorpay fix was merged through PR #63 into `feature/exam-platform-expansion`, merge commit `f7fa9506d21995703c1fd260282ba6d35bc35166`. In `src/features/commerce/razorpayCheckout.ts`, the Razorpay options type includes `webview_intent: boolean` and checkout initialization sets `webview_intent: true`, enabling UPI Intent app selection from Android WebView.
- This website fix is present on the feature branch but must not be described as live in production until the exact commit is successfully deployed to Vercel production and verified on the production domain. The Vercel deployment attempt on 2026-12-29 was blocked by the daily deployment API quota (HTTP 402, retry-after 86,400 seconds); re-check quota before retrying.
- **Verification/fix sequence after the website production release:**
  1. Confirm Vercel production is READY for the exact feature commit and that `https://statistics-lover.vercel.app` serves the new build.
  2. On the installed Android **1.0.43 / versionCode 44** app, start a test checkout and confirm Razorpay displays UPI app choices and launches the selected app.
  3. If UPI choices still do not appear, inspect the actual Razorpay checkout options delivered by the production web build and the Android WebView navigation path in `NativeMainActivity.java`; verify `upi:` / `intent:` URLs are intercepted and handed to Android's external intent resolver, and confirm the manifest package visibility declarations. Use device logs and a safe test-mode checkout to identify whether the remaining fault is website configuration, WebView interception, or installed-app resolution.
  4. Make only the narrowly scoped correction indicated by that evidence in the authoritative repository (web or Android), run its typecheck/lint/build or Android release checks as applicable, then publish a new signed APK only if native Android code/manifest actually changes.
  5. Re-test the complete UPI handoff on a physical Android device. Do not make another payment or enable live Razorpay/public checkout merely to test app launching; use an approved sandbox/test flow.
- No claim of end-to-end Android UPI success has been made yet. The website-side flag is integrated; production deployment and physical-device verification remain outstanding.


## REPOSITORY INTEGRATION PLAN — ALL FEATURE BRANCHES (2026-12-29)

This is the owner's latest confirmed workflow and supersedes the earlier 2026-12-28 deployment checkpoint's proposed direct feature-branch-to-production release path.

### Canonical branch workflow
- `main` is production.
- `develop` is the integration branch and source of truth for ongoing development.
- Feature branches are reviewed and merged into `develop` through pull requests.
- A production release is prepared from `develop` to `main` through a release pull request, after integration checks and acceptance testing.
- Vercel is the active frontend host. Production deployment must follow the configured production branch/release process; do not bypass the branch workflow with a direct feature-branch production deployment.

### Next work session — complete integration audit
1. Inventory all relevant feature branches in the web repository, not only `feature/exam-platform-expansion`. Also identify open PRs, recently merged branches, stale branches, and feature work that may already be present in `develop`.
2. Compare each candidate branch against current `develop` and inspect its commits, file diff, dependencies, migrations, and test status. Identify overlap, conflicts, prerequisites, and unfinished work.
3. Prepare a prioritized integration sequence. Do not assume every branch is ready; leave incomplete, redundant, risky, or conflicting work separate and report why.
4. Integrate each approved, completed feature through an appropriately scoped PR into `develop`. Resolve conflicts deliberately and preserve all existing work. Do not merge the old heavily diverged PR #58 blindly.
5. Run the relevant checks and regression tests on the integrated `develop`: typecheck, lint, production build, CI, and feature-level acceptance tests. Review Supabase migration ordering, RLS/RPC/security changes, and required backend dependencies before applying any migration. Do not apply production migrations without explicit authorization.
6. Once `develop` is stable, prepare a release PR from `develop` to `main`. Review the full release diff and obtain the owner's explicit approval before merging/deploying production.
7. Verify the Vercel production deployment and live domain after release. Then verify Razorpay UPI checkout on a physical Android device using an approved safe test flow.

### Scope and safety
- The first task is the **complete feature-branch inventory and audit**, followed by feature-to-`develop` integration; it is not an immediate production deployment.
- Preserve branch history and avoid force pushes, destructive resets, blind bulk merges, or dropping unmerged commits.
- Keep unrelated or unfinished feature work out of the release until reviewed and approved.
- Do not claim a feature is integrated, tested, deployed, or production-ready until the corresponding GitHub/CI/Vercel/backend evidence is checked.
- The scheduled Vercel quota/readiness check is informational only; it does not authorize or perform deployment.


### Conflict-resolution rule — latest change takes precedence, with review
- When two feature branches or commits conflict, compare their commit dates/order and inspect the actual code and intent.
- If the newer commit clearly supersedes the older implementation for the same behavior, use the newer implementation and do not reintroduce the older version.
- Do not resolve every conflict by blindly choosing the newest file or commit: preserve non-conflicting changes from both branches, and reconcile independent functionality where possible.
- If the newer change is incomplete, breaks required behavior, has unresolved dependencies, or the intent is ambiguous, pause that conflict, explain the trade-off, and ask the owner before choosing.
- Run the relevant tests and regression checks after resolving conflicts. Record which change was retained and why.


### Implementation quality rule — no patchwork
- Do not make quick, local, band-aid patches or stack fixes on top of fragile workarounds just to make a symptom disappear.
- First identify the root cause and inspect the surrounding architecture, data flow, dependencies, and existing conventions.
- Prefer a clean, maintainable, complete correction in the appropriate source layer. Refactor or replace the faulty implementation when that is the sound solution, while preserving required behavior and unrelated working features.
- Avoid duplicate logic, special-case hacks, dead code, and repeated overrides. Keep the implementation cohesive and reusable where appropriate.
- Add or update tests and run relevant regression checks. If a proper correction requires broader scope or carries risk, explain the plan and obtain approval before proceeding rather than applying a temporary workaround.
- Do not describe a workaround as a completed fix. Document any unavoidable temporary mitigation explicitly, including its limitations and removal plan, and obtain the owner's approval first.


## STUDENT PAYMENT RECEIPTS — FEATURE PR (2026-12-29)

- PR #59 adds an authenticated student receipt route `/orders/:orderId/receipt`, a receipt link from My Orders when a verified receipt exists, and browser print / Save PDF.
- The feature is receipt-only. Do not add refund processing, refund webhooks, refund ledger, refund status, or refund-related student UI; Statistics Lover does not currently offer refunds.
- The receipt is read through the student's own `commerce_receipts` row and associated order. Live RLS limits receipt/order reads to the owning student (plus authorized admins/owners).
- The live payment finalization function creates the immutable receipt only after a payment is recorded as verified; the UI's Paid / Verified label is based on receipt existence.
- PR #59 remains unmerged pending successful preview of its final integrated commit and final checks. Do not deploy production without separate explicit approval.


## INTEGRATION AUDIT CHECKPOINT — EXAM PLATFORM + STUDENT RECEIPTS (2026-12-29)

### Completed feature-to-develop integrations
- PR #58 (Exam Platform Expansion) was retargeted from `main` to `develop`, reviewed as an integration PR, and merged on 2026-12-29.
  - Merge commit: `26fb9307b6f10f39da43de7182873437c42c2918`.
  - During conflict resolution, the complete `develop` implementation of `src/features/commerce/razorpayCheckout.ts` was retained because it includes both `webview_intent: true` and the more complete UPI lost-callback reconciliation flow. The newer feature-branch change only added the flag and would have dropped recovery behavior.
  - GitHub Quality (typecheck, lint, build) passed on the final pre-merge feature commit; exact Vercel Preview was READY. Post-merge `develop` preview subsequently became READY and post-merge Quality passed.
- PR #64 (authenticated student payment receipts) was prepared on a clean branch from the then-current `develop` head, reviewed, and merged on 2026-12-29.
  - Merge commit: `ce61ba6455048738611abfb0f12a614491e06520`.
  - Scope: authenticated `/orders/:orderId/receipt` route, View receipt link in My Orders, receipt display/print/save-PDF, receipt summary in order data.
  - Verified against live Supabase: student receipt/order reads are owner-restricted by RLS; receipt creation remains in the verified-payment finalization function. No new migration or broader RLS grant was introduced.
  - GitHub Quality passed and the exact PR Vercel Preview was READY. The post-merge `develop` Vercel Preview for `ce61ba6...` is READY.
- Older receipt PRs #59 and #65 were closed as superseded by PR #64. Their code was not merged directly.

- PR #66 (`feat: restore private topic insights on develop`) merged on 2026-12-29 as commit `bb48b681b48e9cd0e3b895ba0b3d0b86ec0bd136`. It restores release-aware chapter/topic accuracy, personalized study-focus guidance, and latest-test ranking within the newer expanded student performance page, preserving section analytics, current batch ranking, practice tests and attempt history. Live `get_my_assessment_insights` RPC is security-definer, checks active-user and batch access, filters to the signed-in student's released attempts, and returns aggregate rank without peer identities. GitHub Quality and exact `develop` Vercel Preview both passed; preview deployment `dpl_2wdvfSc4GqZH82CkrmWSrvZuTc5J` is READY.
- `main` was not changed and no production deployment or production database migration was performed.

### Current verified branch/deployment checkpoint
- Current `develop` head: `537014f052bd0f317c50ba2e95a4452cf965554c`.
- Current `main` head at this checkpoint: `a432fb11eb5aa7145dc7cb3fc64defa8843ef667`.
- Exact `develop` Vercel Preview deployment: `dpl_HkmegtjRkvRqZ9KbCfUEcAMRNAPr`, READY, source commit `537014f...`, alias `statistics-lover-git-develop-statistics-lover.vercel.app`.
- GitHub Quality on `develop` documentation commit `537014f...` passed (typecheck, lint, build).
- This is a preview only (`target=null`); it does not represent a production deployment.
- The compare between `main` and `develop` is heavily divergent: `develop` has 662 commits not in `main`, `main` has 51 commits not in `develop`, with 175 files in the compare diff. Do not create/merge a production release PR until the full release diff and the 51 main-only commits have been reviewed. Do not merge `main` wholesale into `develop` or merge `develop` wholesale into `main` without this review.

### Remaining feature-branch audit decisions
- `feature/universal-math-content` / draft PR #57: keep draft and do not merge yet. It adds a shared Markdown/LaTeX renderer and LaTeX question importer, but the current importer uses a non-nesting-aware regular expression for braced LaTeX commands (so common nested constructs such as `\\frac{a}{b}` can be cut off) and saves imported questions sequentially without transactional/batch retry semantics. Rework the parser and import workflow properly, add representative nested-brace/table/image/math tests, and rerun Quality/Preview before promotion. The current `develop` MathContent and assessment behavior must be preserved.
- `feature/question-bank-visual-content`: do not merge as-is. Live Supabase already has `visual_content` fields and the private `question-visuals` bucket. The current live `question_visuals_read_authenticated` storage policy permits all active authenticated users to read/list bucket objects, rather than checking whether a student is entitled to the related published question or attempt. Design a proper server-authoritative access policy for staff, authors and enrolled students/eligible attempts, then test object listing/download/signing and snapshot rendering. Do not weaken the current data boundary or expose all uploads to every authenticated account.
- `feature/automatic-stream-upload` and `feature/drive-archive-stream-delivery`: keep separate. They depend on Cloudflare Worker routes and Stream/archive tables, but the active frontend hosting decision is Vercel-only and the live database later applied the `revert_pr36_pr37` migration that removed the archive/stream tables. Revisit only with a complete Vercel-compatible backend/storage design and explicit architecture approval; do not restore the old Cloudflare worker path as a workaround.
- Old academic/enrollment/admin/auth/protected-lecture feature branches are superseded snapshots: their functionality and source paths have newer implementations in `develop`; do not bulk-merge their stale commits.
- Older auth email/login, hero layout, Drive/fullscreen, APK startup and UPI fix branches are superseded by newer implementations already in `develop`. The current develop auth redirects include the deployed-origin email redirect and password-reset route; the current app includes `/app-start`; current Razorpay checkout has UPI intent and reconciliation.
- `feature/remove-hero-logo` and old logo-binary branches are product/asset decisions, not automatic merges. Review against the currently configured clean logo asset before changing branding.
- Topic accuracy, personalized study-focus guidance and private test ranking from the older `main` line were checked against the current `develop` performance page and live RPC; the newer `develop` page retains these functions alongside expanded practice/attempt history. Do not re-add the older page wholesale.

### Next tasks
1. Complete the separate security redesign for question visual storage and plan a dedicated integration PR only after proof tests.
2. Rework shared LaTeX/Markdown import into a robust parser and complete import preview/retry behavior; keep PR #57 draft until then.
3. Review the remaining `main`-only commits and the full `develop` → `main` diff, including migration naming/history, asset and Android shell differences. Prepare a release PR only after this reconciliation.
4. Keep Vercel production unchanged until a reviewed `develop` → `main` release PR has passed tests and the owner explicitly approves production deployment.


### Migration source-of-truth gap discovered during main/develop reconciliation (2026-12-29)
- `database/README.md` states that database changes are migration-first and the Supabase dashboard is not the schema source of truth.
- Live Supabase migration history includes `student_topic_insights_and_private_test_rank` (version `20261006195508`), `student_assessment_section_topic_fallback` (`20261006195903`) and `group_topic_insights_by_effective_label` (`20261006200030`). The live `public.get_my_assessment_insights(uuid)` RPC and private security-definer implementation exist and the current student performance page calls this RPC.
- The first two SQL source files (`0033_student_topic_insights_and_private_test_rank.sql` and `0034_student_assessment_section_topic_fallback.sql`) are present on old `main` but absent from current `develop`; the third live migration's source file was not found in either branch tree during this audit. The live database is currently functional, but a fresh environment bootstrapped from `develop` may not recreate this full feature. Restore and verify the authoritative SQL source in a canonical migration location before any production release.
- Migration filenames in the custom `database/migrations` folder have duplicate numeric prefixes on current `develop` (including `0024`, `0028`, `0035`, `0041`, `0043`, `0044`, `0045`, `0046`, and `0047`); old `main` also has duplicate `0009`. Do not resolve this by blind renaming or replaying migrations. First establish the actual migration execution mechanism, preserve exact applied Supabase versions, map each file to the live migration ledger, and create a canonical ordered source manifest. No migration was applied or renamed during this audit.
- This is an explicit production-release blocker until the SQL source archive and migration numbering/ordering are reconciled and validated on a separate development database.


## FEATURE INTEGRATION — RICH CONTENT AND QUESTION VISUALS (2026-12-29)

- Integration branch: `integration/question-visual-rich-content`, based on the current `develop` head; feature work is being ported cleanly rather than merging stale, divergent histories.
- Adds a shared safe Markdown/GFM + KaTeX renderer while preserving the existing `MathContent` parser for legacy `\\QuestionImage`, `\\includegraphics`, and inline SVG syntax. Raw HTML is not enabled in Markdown rendering.
- Adds structured question visual metadata (HTTPS image references, private-storage image references, and sanitized inline SVG) to the Question Bank. Private image storage uses the `question-visuals` bucket and short-lived signed URLs.
- Adds visual snapshot support on assessment attempt questions and includes those visuals in authenticated attempt/result payloads; existing result-release gating and answer-key protection remain unchanged.
- Added migration candidates: `0052_question_visual_content.sql`, `0053_save_assessment_question_with_visuals.sql`, and `0054_attempt_visual_payloads.sql`. These require review and non-production environment validation before any production release. No production migration is authorized or applied by this integration.
- The old `feature/question-bank-visual-content` and draft PR #57 are source references only; do not merge their stale histories. Current `develop` already contains the OCR/PDF import flow and a mature custom math renderer; this integration extends rather than replaces those.
- CI can validate TypeScript/lint/build, but Storage policies, signed image access, SQL migration execution, immutable snapshot behavior, and full UI flows still require development-environment verification and owner acceptance testing.
- No production deployment or `main` update is included.


### Owner implementation rules — reaffirmed 2026-12-29
- **No patchwork:** identify and correct root causes. Do not stack band-aid fixes, duplicate overrides, or fragile special cases. Prefer a cohesive implementation and remove obsolete paths when appropriate.
- **Conflict resolution:** compare commit order and behavior. Keep the newest implementation when it clearly supersedes the older one, preserve independent changes, and pause only when the newest change is incomplete or its intended behavior is ambiguous. Test after resolution.
- **Branch workflow:** integrate feature branches through reviewed PRs into `develop`; prepare a separate `develop` → `main` release PR only after integration checks. Production deployment requires the owner's explicit approval. Vercel is the active host.


## FEATURE BRANCH AUDIT — CONSOLIDATION STATUS (2026-12-29)

- Current integration baseline: `develop` at `aa135db5dc86cf9381397d951235585aa3f06fe0`. The merged rich-content/visual integration passed GitHub Quality workflow #817. Vercel produced a READY preview for this exact commit: `https://statistics-lover-2wc4wwrdg-statistics-lover.vercel.app`. This is a preview deployment, not production.
- The following older branch families are already represented in current `develop` through merged PRs/newer implementations: academic catalog/enrollment/admin/auth foundations (#2–#26); protected lecture and Drive/player work (#26–#54); Android startup/UPI fixes (#56, #60–#63); exam platform (#58); student topic insights (#66); authenticated student receipts (#64); and rich Markdown/LaTeX + question visuals (#67).
- `feature/universal-math-content` and draft PR #57 are superseded by merged PR #67. Do not merge the old 24-commit branch; it predates the current develop baseline and would reintroduce stale file histories.
- `feature/razorpay-refunds-receipts` / PR #59 and `feature/student-payment-receipts` / PR #65 were explicitly superseded by clean receipt integration PR #64. The old receipt page/service code is already present in develop. No separate refund implementation is established by the old PR; do not claim refunds are implemented.
- `feature/student-payment-receipts-integration` is behind current develop with no unique commits.
- `feature/automatic-stream-upload`, `feature/drive-archive-stream-delivery`, and `feature/cloudflare-workers` depend on the old Cloudflare Worker/Stream/archive architecture. The active hosting choice is Vercel and the live database has a documented revert of old stream/archive tables. Do not merge or restore this architecture as part of routine feature consolidation; it needs a fresh Vercel-compatible design and explicit architecture approval.
- Old logo, hero, fullscreen, Drive-control, and auth fix branches are superseded by merged PRs/current develop. Do not reapply old visual changes or binary assets.
- This audit does not authorize production deployment. Before any release, resolve the documented migration-source and migration-ordering gap, review the new question-visual SQL/Storage policies in a separate development Supabase environment, and prepare a reviewed `develop` → `main` release PR. Production deployment still requires explicit owner approval.


## QUESTION VISUAL STORAGE ACCESS HARDENING (2026-12-29)

- Development Supabase project: `Statistics Lover Dev` (`wjsudutyvsssfhrdqvbr`). Production Supabase was not changed.
- Audit found an overly broad permissive SELECT policy, `question_visuals_read_authenticated`, allowing every active authenticated user to read/list every object in the private `question-visuals` bucket. A narrower SELECT policy alone would not fix this because permissive policies are OR-combined.
- The replacement helper `private.can_access_question_visual(text)` allows only: the uploader's own UUID-prefixed folder; content managers/admins/owners; teachers assigned to the subject/test containing the visual; and students whose own assessment attempt snapshot references that exact `storage://` object.
- Uploads now require an active teacher/content-manager/admin/owner and a path beginning with that user's auth UUID. The app uses `upsert:false`; update policies are removed, and delete remains admin/owner only.
- Existing development data contained 35 empty-object `{}` visual snapshots and 104 array snapshots. There were no non-empty object snapshots and no uploaded objects in the bucket. Normalize only those empty placeholders to `[]`, set the correct default, and enforce array-only snapshots without discarding payloads.
- Source migrations: `0052_question_visual_content.sql` is hardened for the legacy default/shape; `0055_restrict_question_visual_storage_access.sql` applies the access-policy correction to existing environments.
- Supabase Storage policy behavior follows the current private-bucket RLS model; signed URLs remain time-limited. See Supabase Storage access control: https://supabase.com/docs/guides/storage/security/access-control.
- **Development verification complete:** migration `restrict_question_visual_storage_access` applied successfully on 2026-12-29 (Supabase migration version `20261229142203`). The old broad SELECT policy is absent; the only question-visual SELECT policy calls `private.can_access_question_visual`. Upload requires an active teacher/content-manager/admin/owner in their own UUID folder; delete is admin/owner only; browser UPDATE policies are removed.
- The access helper is executable by `authenticated` and not by `anon` or `PUBLIC`. All 139 assessment-attempt question snapshots are arrays, the 35 empty `{}` placeholders were normalized to `[]`, the default is `[]`, and no non-empty legacy object payload was discarded. A transactional smoke test passed for an owning student, unrelated student denial, active owner, and unknown-user denial; the temporary test change was restored. The development bucket had zero stored objects at validation time.
- Supabase Security Advisor showed no new question-visual finding. Remaining warnings relate to existing unrelated public commerce RPCs and leaked-password protection. No production migration or production deployment was performed.


## SVG DIAGRAM TEST COVERAGE — COMPLETED (2026-12-29)

- Merged PR #72 into `develop`: automated browser-DOM tests for `sanitizeInlineSvg`, with Vitest + jsdom.
- Coverage includes Cartesian axes, curves/paths, geometry points, mathematical labels, linear gradients, clipping paths, arrow markers, pattern fills, safe local references, per-diagram ID prefixing, and preservation of the SVG namespace.
- Security regressions covered: script/foreignObject/link/event-handler stripping, unknown element/attribute removal, external/protocol-relative/data paint-reference rejection, malformed XML, non-SVG roots, oversized input, and removal of comments/processing instructions.
- The sanitizer keeps SVG label text and CDATA, retains safe local fragment references only, and prefixes IDs per rendered diagram to prevent duplicate IDs and reference collisions across questions.
- GitHub Quality now runs `npm run test -- --reporter=dot` between typecheck and lint/build. This suite is required on PRs to `develop` and `main`.
- PR #72 Quality passed (typecheck, SVG unit tests, lint, build); post-merge Quality workflow #827 passed. Vercel READY preview for develop commit `7f2ac0bc590ac735d21684eacfac15132d2bc323`: `https://statistics-lover-bpsixtfi7-statistics-lover.vercel.app`.
- This work is on `develop` only. No production deployment was made. Physical visual review of representative generated diagrams remains part of owner acceptance testing.


## ACADEMIC FOUNDATION + ADMIN BRANCH INTEGRATION AUDIT — ALREADY IN DEVELOP (2026-12-29)

The following feature branches were audited against `develop` at `aed01ea1bc397d687f0259d3c82e9a1dbcdb6690`:

- `feature/academic-content-hierarchy` — head `100506475f1f64106d21cf3fc09ccfca6345d5b6`
- `feature/academic-enrollment-foundation` — head `e28ca7decd85f6eaae5c92ddeba476101b1e4c59`
- `feature/admin-academic-management` — head `9b63ef1e438011768cb112563fe54e71317be8a9`
- `feature/admin-student-enrollments` — head `e562e2ecfda9f0d87b8f90eb8b8963449de5fc05`

### Database / migration verification
- Academic enrollment foundation migrations `0004_academic_enrollment_foundation.sql`, `0005_academic_enrollment_access_hardening.sql`, and `0006_subject_module_lecture_foundation.sql` have identical Git blob SHAs on all four feature branches and current `develop`.
- The connected Supabase Dev project `wjsudutyvsssfhrdqvbr` (`Statistics Lover Dev`) already records the corresponding migrations as applied: `academic_enrollment_foundation`, `academic_enrollment_access_hardening`, and `subject_module_lecture_foundation`.
- No migration was needed or applied during this integration audit. No production database was touched.

### Application code verification
- `courseService.ts`, `AcademicManagementPage.tsx`, `academicAdminService.ts`, `ContentManagementPage.tsx`, `enrollmentAdminService.ts`, and the three foundation migration files are already present in `develop`; several key files are byte-for-byte identical to the feature-branch versions.
- `StudentEnrollmentsPage.tsx` on `develop` is newer than the old feature branch: it uses the shared collection pagination/toolbar controls. Do not replace it with the older page implementation.
- `contentAdminService.ts` on `develop` contains later additions (including `listAllManagedSubjects`) absent from the old hierarchy branch.
- `learningService.ts` on `develop` has since gained student learning resources and protected lecture-delivery actions; the old branch version lacks these capabilities.
- `LearningPage.tsx`, `DashboardPage.tsx`, `Header.tsx`, and `App.tsx` have been further developed on `develop`; the old branch versions must not be copied over. Current routes and admin workspaces are already integrated.
- The academic-management and student-enrollment pages are registered in the current app and available via the current navigation and route structure.

### Integration decision
- All useful foundation, academic-management, content-hierarchy, and student-enrollment functionality represented by these branches is already integrated or superseded by newer `develop` implementations.
- The old branch heads are substantially behind current `develop`; merging them wholesale would regress pagination, learning resources, delivery actions, dashboard behavior, navigation, and current lazy-loaded routes.
- These branches are therefore marked **audited / already integrated or superseded**, not merged as old histories. Keep remote branches until normal branch-cleanup review; do not delete them automatically.
- No application-code changes, patch work, database changes, or production deployment were made for this audit.

### Verification source
- GitHub branch/blob comparisons against `develop` at the commit above.
- Supabase Dev migration history checked on 2026-12-29 and included the three academic foundation migration names.


## PROTECTED LECTURE DELIVERY + DRIVE ARCHIVE / STREAM BRANCH AUDIT (2026-12-29)

Audited branches against `develop` at `75fbc51cfc295f755cec05cde89c4112071fd20c`:

- `feature/protected-lecture-delivery` — head `e2303c9a214f385a577594e2dac492b5e0abbd64`
- `feature/drive-archive-stream-delivery` — head `1fb9b0eb4a22c44db97ed3b2e1d962dd8b050c0c`
- `feature/automatic-stream-upload` — head `f66497dbccbcbf438a4002a8ec62d55372822027`

### Protected lecture delivery — already integrated and further evolved
- Migrations `0007_protected_lecture_delivery.sql` and `0008_delivery_rpc_security_hardening.sql` are present with identical Git blob SHAs on current `develop` and the historical delivery branches.
- Provider-link validation and Google Drive preview normalization are in current `develop` as migrations `0009` and `0010`. The delivery-source creator index is maintained as migration `0042` to avoid the old duplicate numeric-prefix sequence.
- Current routes exist for `/admin/delivery`, `/teacher/delivery`, and `/learn/:batchId/lecture/:lectureId`. The delivery editor supports teacher mode and time-window controls. The current learning service loads student delivery actions through `get_batch_delivery_actions`.
- Current `develop` versions of the delivery admin page/service, provider validation, learning page/service, and lecture player are newer than the historical feature branch versions. Keep the current implementations; do not copy older files over them.
- Supabase Dev project `wjsudutyvsssfhrdqvbr`: `lecture_delivery_sources` exists with RLS enabled and seven staff/teacher policies. `private.get_batch_delivery_actions(uuid)` is SECURITY DEFINER in the non-exposed `private` schema; its public wrapper is SECURITY INVOKER. The authenticated role can execute the public RPC; anon cannot. The RPC verifies batch enrollment and publication/release windows before returning delivery actions.
- Supabase Security Advisor returned no lecture-delivery-specific finding. Current warnings are unrelated existing public commerce RPC grants and leaked-password protection.

### Drive archive + automatic Stream upload — intentionally reverted
- Historical migrations `0011_drive_archive_stream_delivery.sql` and `0012_stream_upload_pipeline.sql` were applied in the development project, then migration `0013_revert_pr36_pr37.sql` deliberately dropped both `public.lecture_recording_archives` and `public.lecture_stream_assets`. The rollback comment records that no Stream assets or Cloudflare delivery rows existed at rollback time and that the original Drive source remains in `lecture_delivery_sources`.
- Direct schema verification on 2026-12-29 confirms `lecture_delivery_sources` exists, while `lecture_recording_archives` and `lecture_stream_assets` do not.
- The old `feature/drive-archive-stream-delivery` adds a separate staff-only Drive archive table and splits the student playback source to Cloudflare Stream. This is not part of the active database schema.
- The old `feature/automatic-stream-upload` adds `worker/index.ts`, `streamUploadService.ts`, `streamPlaybackService.ts`, Cloudflare Stream bindings, a Cloudflare Worker API, Stream upload tracking, resumable TUS uploads and signed playback-token generation. These files are absent from current `develop`.
- The old automatic upload design requires a Cloudflare Worker deployment plus `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_STREAM_API_TOKEN` Worker secrets for large resumable uploads. It is not a Vercel-compatible implementation and conflicts with the owner's current Vercel-only frontend/release route. Do not reintroduce the Worker, Stream table, or archive table as a routine branch merge.
- No archive/Stream schema migration or Worker code was applied by this audit. No Cloudflare Worker was deployed or configured.

### Decision / next work
- Mark `feature/protected-lecture-delivery` as **already integrated / superseded by newer develop code**.
- Mark `feature/drive-archive-stream-delivery` and `feature/automatic-stream-upload` as **deferred / reverted**, not ready to merge. Keep their remote branches for historical reference; do not delete them automatically.
- Current Vercel delivery path remains Google Drive preview / HTTPS external provider actions behind the enrollment-authorized RPC. The existing manual Cloudflare Stream provider option is not equivalent to the reverted automatic signed-upload/playback workflow; do not promise automated upload or signed playback is active.
- Any future recording archive + automated video upload work must first be designed as a Vercel-compatible server-side integration, including private object storage, staff authorization, safe upload initiation, processing state, short-lived student playback authorization, RLS, secret management, cleanup/retention and migration plan. Obtain explicit architecture approval before creating new storage resources, paid Cloudflare Stream resources, or new backend infrastructure.
- This audit made no application-code changes, no database changes, and no production deployment.


## PRIVATE LECTURE VIDEO STORAGE — VERCEL / SUPABASE DEV IMPLEMENTATION (2026-12-29)

- Feature branch: `feature/vercel-private-lecture-video`; PR #78 targets `develop`. No production release or migration is authorized by this implementation.
- Replaces the deferred Cloudflare Worker/Stream design with Supabase Storage and the existing Vercel-hosted React app. No Cloudflare Worker, Stream account, third-party video service, or paid-plan upgrade is required for this initial constrained implementation.
- Development Supabase project `wjsudutyvsssfhrdqvbr` has migrations `0056_lecture_video_storage_pipeline.sql` and `0057_lecture_video_asset_cleanup.sql` applied. Migration ledger names: `lecture_video_storage_pipeline`, `lecture_video_asset_cleanup`.
- Private bucket: `lecture-videos`; public=false; MIME allowlist MP4/WebM; per-object limit 47,185,920 bytes (45 MiB). The connected Supabase organization is on the Free plan, whose Storage quota is 1 GB and cached egress quota is 5 GB. The Free plan's maximum upload file size is 50 MB; the implementation uses a 45 MiB guardrail below that limit. Do not increase this limit or change plans without a storage/quota review and owner approval.
- Upload workflow: authorized staff create a database upload record through `start_lecture_video_upload`; RLS policies then constrain TUS resumable upload requests to the owning uploader / assigned teacher or authorized content staff and that exact object path. 6 MiB chunks are used. An interrupted network upload remains in `uploading` and can resume with the same file. Completion verifies object existence and stored metadata before marking the asset `ready`.
- Student workflow: only ready assets for a published/released Recorded or Hybrid lecture in a batch with active enrollment are returned by the video RPCs. The signed URL is created only after the enrolment-aware RPC and the private Storage SELECT policy check. URL lifetime is 60 minutes. The learning page keeps the existing authorized Google Drive link as a fallback.
- Admin workspace adds upload progress, file checks, same-file resume, and remove for completed uploads. Allowed file types are MP4/WebM. The browser player uses the native HTML video element.
- This version stores and plays the uploaded source directly. It does **not** transcode, package adaptive HLS/DASH, produce multiple resolutions, or provide DRM. Large full-length recordings will generally exceed the 45 MiB per-file free-plan guardrail; review storage plan/quota or an approved external video architecture before raising limits.
- Database verification on 2026-12-29: bucket is private, limit/MIME list correct, table RLS enabled, authenticated RPC grants present, anon execution denied, arbitrary object paths denied by policy helpers, zero assets/objects at validation. Supabase Security Advisor showed only previously known unrelated commerce RPC/password-protection warnings.
- No sample video has been uploaded and no real teacher/student device playback test has been performed yet; the owner plans to test the workflow later. Do not claim end-to-end playback on a real recording until such a test is completed.


## NEXT RELEASE MILESTONE — MAIN / DEVELOP RECONCILIATION (2026-12-29)

### Current repository state
- Current `develop` HEAD at this checkpoint: `975ea699f1a1003689af72bead7d0f47ec28f281` — private resumable lecture-video implementation merged via PR #78.
- Current `main` HEAD at this checkpoint: `a432fb11eb5aa7145dc7cb3fc64defa8843ef667`.
- GitHub compare reported `develop` **681 commits ahead** of `main`, and `main` **51 commits ahead** of `develop` (19 changed paths in the compare result). These counts are a point-in-time snapshot and must be refreshed before any release action.
- No production deployment or production database migration was performed as part of the latest feature integration. Production branch remains unchanged.

### Owner-approved next task
The next task is a complete, careful **production branch reconciliation and release-readiness audit**, beginning with the 51 commits present on `main` but absent from `develop`, followed by migration source/history reconciliation. This is an audit and preparation task, not permission to deploy.

### Required order of work
1. Re-fetch current `main` and `develop` heads and compare them. Do not rely on the commit counts above if either branch has moved.
2. Inventory every main-only commit and its affected paths. Group related commits, identify production-only bug fixes, configuration, assets, Android shell/route differences, dependency changes and migrations. Determine which changes are still required and which are already superseded by newer `develop` implementations.
3. Review each relevant diff against current `develop`. Preserve required production fixes without reverting newer features. If two commits conflict, follow the owner's rule: prefer the latest intended implementation, but first establish chronology, dependencies and behavior; do not blindly choose a later commit if it removes a required fix.
4. Reconcile database migration source-of-truth before creating a release PR:
   - Establish which migration runner actually executes the custom `database/migrations` folder and how it orders files.
   - Inspect the Supabase migration ledger in Dev and Production separately; never infer applied state from filenames alone.
   - Resolve duplicate numeric prefixes on `develop` (previous audit found duplicates including `0024`, `0028`, `0035`, `0041`, `0043`, `0044`, `0045`, `0046`, and `0047`) without blindly renaming or replaying applied migrations.
   - Restore authoritative SQL source for live assessment/topic-insight functionality that was found on old `main` but missing from `develop`; the previous audit specifically identified `0033_student_topic_insights_and_private_test_rank.sql`, `0034_student_assessment_section_topic_fallback.sql`, and a third live migration whose source was not located in either branch tree.
   - Build a canonical, ordered migration manifest mapping source files to exact migration versions and live ledger entries. Verify a fresh Dev/bootstrap path without replaying or mutating Production.
5. Review current Supabase schema, RLS/storage policies and required secrets/configuration against the candidate release. Any new SQL should be applied only to the Development project for validation, with explicit migration tracking.
6. Create a focused, reviewable `develop` → `main` release PR only after reconciliation is complete. Avoid bulk merges that obscure the actual release diff. Re-run Quality, tests, security checks and Vercel build/preview against the exact candidate.
7. Inspect the final release diff, deployment target, environment variables, database migration plan and rollback strategy. Present the release summary and blockers to the owner.
8. **Do not merge the release PR, deploy to Vercel Production, change production Supabase, alter DNS/Cloudflare, or publish an Android APK without explicit owner approval at the release checkpoint.**

### Preserved project rules
- Integrate approved feature work into `develop` first; do not routinely merge stale feature-branch histories.
- Do not merge the old heavily diverged PR #58 blindly.
- Prefer the latest intended implementation when resolving commit conflicts, after checking dependencies and preserving required behavior.
- **No patch work:** implement complete, coherent changes with appropriate tests and documentation; avoid temporary or partial workarounds.
- Do not delete remote branches automatically; retain them until a separate branch-cleanup review.
- Current hosting direction is Vercel. Cloudflare Worker/Stream/archive branches remain deferred/reverted and must not be revived without a fresh architecture decision.
- The private lecture-video implementation is on `develop`; it uses the private Supabase `lecture-videos` bucket with a 45 MiB per-file guardrail on the current Free plan. It has not yet had a real-video, physical-device acceptance test.
- Android UPI website fix remains unverified on Production until the relevant Vercel production deployment and physical Android checkout are tested.
- Keep production unchanged during this reconciliation and audit.

### Completion criteria
- All required main-only behavior is represented in the candidate `develop` release without losing newer work.
- Migration source files, ordering, ledger versions and bootstrap path are reconciled and documented.
- No unexplained schema/policy/configuration gap remains.
- Quality and Vercel Preview pass on the exact release candidate.
- A focused release PR, release notes, migration plan and rollback plan are ready for owner review.
- Production remains untouched until explicit approval.


## STUDENT TEST REATTEMPT FAILURE — ROOT CAUSE FIXED IN DEV (2026-12-29)

### Reported issue
- In the IIT JAM 2027 Target Batch, the student could open the other two closed tests for practice reattempts but got a generic "Test unavailable / Something went wrong" screen for `Pr` and `test 2`.
- The four schedule records in the screenshot were matched to the connected Statistics Lover Dev database by titles and exact open/close times.

### Root cause
- `assessment_attempts_schedule_enrollment_number_key` is a unique index on `(schedule_id,enrollment_id,attempt_number)`.
- Migration `0045_keep_latest_two_practice_attempts.sql` correctly retains only the newest two practice-attempt rows for each student/schedule, deleting older rows and leaving gaps in the attempt-number sequence.
- The old `private.start_assessment_practice_attempt` used `COUNT(*) + 1` to allocate the next `attempt_number`. For the student's `Pr` attempts, the retained sequence was #4 and #6 (with #5 already pruned); for `test 2`, the retained practice sequence was #4 and #5 while older rows had been pruned. Counting remaining rows caused the next attempt number to collide with the unique index.
- The other two tests happened not to have a numbering gap that collided, explaining the different behavior in the same learning space.

### Fix
- Added migration `0058_fix_assessment_practice_reattempt_numbering.sql`.
- Allocates the next number from `COALESCE(MAX(attempt_number),0)+1`, never from the retained-row count.
- Acquires a transaction-level advisory lock keyed by schedule + enrollment before checking/reusing/creating practice attempts, preventing simultaneous taps from racing the next number.
- Keeps existing active-attempt resume behavior and the latest-two-practice retention policy. No existing attempts, scores, answer snapshots or schedule records are reset or deleted by this migration.

### Development verification
- Migration ledger name: `fix_assessment_practice_reattempt_numbering`; applied only to Supabase Dev project `wjsudutyvsssfhrdqvbr`.
- Ran the real public practice-start RPC for both failing schedules in rollback-only PL/pgSQL subtransactions using the matching student identity. Both calls completed successfully; the deliberate sentinel exception rolled back all test-created attempts and snapshots.
- Post-probe verification confirmed the retained records are unchanged: `Pr` remains at 3 retained attempt rows / highest attempt #6; `test 2` remains at 4 retained rows / highest attempt #5. No test attempt was added by the probe.
- Function definition in Dev contains both `MAX(attempt_number)` allocation and the advisory lock. The unique index remains intact.
- This fix is on `fix/assessment-practice-reattempt-number` and PR review into `develop` is pending. Production Supabase and production deployment were not touched.
- Student-facing real-device retry and playback verification is still required after the approved `develop` build is available.


## ADMIN TEST ANALYTICS REFINEMENT — DEV VALIDATED (2026-12-29)

- Feature branch: `feature/admin-assessment-analytics-refinement`, PR to `develop` pending.
- Root causes found in the video review:
  - The live Dev `private.get_assessment_test_analytics` definition was still the original 0025 version; it did not return the `subjects` array expected by the current dashboard. Source file `database/migrations/0038_batch_subject_analytics.sql` existed in the repository but its migration name was not present in the Dev migration ledger.
  - Batch unique-student count was derived from the union of each test RPC's recent-50 attempt sample, so it could undercount students in larger batches. It also labelled this sample-derived value as students sampled.
  - Question accuracy was returned as 0 for questions with no answered responses, conflating "no answers yet" with "everyone answered incorrectly".
  - Question-analysis rows rendered all full prompts inline and omitted snapshot diagrams, producing an excessively long and difficult-to-scan mobile page.
  - Grouping question snapshots by randomized question position can split one source question into multiple analytics rows when question shuffling is enabled.
  - Question-bank source subjects can belong to another batch. In the Dev data, the Final Test question source referenced a subject from the separate `[SANDBOX] Razorpay ₹1 Payment Test` batch; this must not be presented as an IIT JAM batch subject.

### New Development migrations
- `0059_refine_admin_assessment_analytics.sql` — returns subject data, question visuals/positions, null accuracy for unanswered questions, exact latest-per-student score context, and new exact batch aggregate RPC `get_assessment_batch_analytics(uuid)`.
- `0060_fix_assessment_analytics_subject_aggregate.sql` — corrects the subject aggregation query shape using a derived aggregate before JSON construction.
- `0061_group_analytics_by_stable_question.sql` — aggregates across randomized question positions using the stable source-question placement rather than the per-attempt display position.
- All three migrations are recorded as applied to Development project `wjsudutyvsssfhrdqvbr` only. No Production schema or data was changed.

### Analytics behavior
- Batch metrics return exact finalized scored attempt count, distinct student count across the full batch, tests with results, scheduled/practice attempt counts, all-attempt average and the average of each student's latest scored attempt per test.
- Batch category breakdown prefers section subject, then test subject, then a question-bank subject only when its `subjects.batch_id` matches the selected batch. If none matches, it displays `Test · Section` instead of an unrelated source subject.
- Test analytics returns exact summary counts but keeps the detailed recent-attempt list capped at 50; the UI explicitly labels this as a recent sample. Individual student movement and trend charts are therefore sample-bounded, not a lifetime export.
- Questions with no answered responses have `accuracy_percentage=null` and display "No answers yet"; answered but all-incorrect questions correctly display 0%.
- Question type accuracy is weighted by answered responses (`correct / answered`), not an unweighted average of per-question percentages.
- The question-analysis list is collapsed by default for mobile scanning. Expanding a row renders the complete prompt through `MathContent` with fitted display maths and displays snapshot images/SVG diagrams via `QuestionVisuals`.
- Question accuracy and response counts combine all scored snapshots for the same source question; a shuffled position no longer creates another question row.

### Development data verification (IIT JAM 2027 Target Batch)
- Batch overview RPC returned 10 scored attempts, 2 unique students, 4 tests with results; 8 scheduled and 2 practice attempts; all-attempt average 22.33%; latest-per-student-per-test average 27.5%.
- Batch categories include `Mathematical Statistics` and `Final Test · Section 1`. The latter is intentionally section-classified because the question-origin subject belongs to a different sandbox batch and the test section has no subject assignment.
- Final Test returned 30 unique source-question analysis entries (not 88 position-split rows); 21 questions had no answered responses and are now labelled accordingly.
- Public RPCs are SECURITY INVOKER wrappers; execute grants verified for `authenticated` and denied for `anon`. Security Advisor still reports only previously known unrelated commerce/auth warnings.
- The dashboard has not yet passed a complete CI + Vercel Preview cycle on this feature branch, and no Production release is authorized by this work. Real-device administrator acceptance remains pending.


## ADMIN ASSESSMENT ANALYTICS REFINEMENT — MERGED / VERCEL PREVIEW QUOTA BLOCKER (2026-12-29)

- PR #86 `feat: refine admin assessment analytics` was merged into `develop` at `f7433effecfa62d5a913e6298df84d5b792a6051`.
- Post-merge GitHub Quality run #864 passed all stages: TypeScript, SVG unit tests, lint and production build. The repository's Workers Builds check also passed.
- Supabase Dev project `wjsudutyvsssfhrdqvbr` has migrations `0059_refine_admin_assessment_analytics`, `0060_fix_assessment_analytics_subject_aggregate` and `0061_group_analytics_by_stable_question` applied and verified.
- Vercel did **not** produce a deployment for the exact merged `develop` commit. The Vercel create-deployment API returned HTTP 402 `api-deployments-free-per-day`: more than 100 deployments in the daily free quota, retry window 24 hours. A subsequent lookup for the exact `develop` SHA returned no deployment record. Do not link the older preview deployments as if they contain this analytics change.
- Once the Vercel quota window permits a new preview, create/verify a preview for the latest `develop` SHA and run admin mobile acceptance checks. This is not permission for a production deployment.
- Production Git branch remains at `a432fb11eb5aa7145dc7cb3fc64defa8843ef667`; no Production database or deployment changes were made for PR #86.


### Vercel preview recovery update (2026-12-29)
- Although the explicit Vercel create-deployment API request for the analytics feature commit was blocked by the daily free-deployment quota, the Git-connected Vercel integration later built the latest `develop` commit `30a80e20475228717408085289e7b5dab5d7e10e`.
- Deployment `dpl_5VG8vXwYtEqJXGmSmDJBNrmFgcea` reached **READY** at `https://statistics-lover-hf4iarpc4-statistics-lover.vercel.app`. This commit includes the merged analytics code plus the project-context update; it is a valid preview of the current `develop` tree.
- GitHub Quality #865 passed TypeScript, SVG unit tests, lint and build. The Workers Builds check for analytics merge commit also passed.
- Production `main` remains `a432fb11eb5aa7145dc7cb3fc64defa8843ef667`; no Production deploy or database migration was performed.


---

## CURRENT HANDOFF — EXAM PLATFORM HARDENING (2026-12-30)

This section is the latest verified handoff for the exam-platform hardening work. Where older sections in this long-running file describe an earlier branch, deployment, or project focus, use this section for the state of PR #94 as of 2026-12-30.

### Repository, branch and PR state

- Repository: `ashukla1707-beep/statistics-lover`.
- Working branch: `fix/exam-platform-hardening`.
- Draft PR: [#94 — fix: harden assessment student access and question snapshots](https://github.com/ashukla1707-beep/statistics-lover/pull/94).
- Base branch: `develop`.
- Latest verified head: `aa48633948548c18b0a8a158b91aa7169fb5ec23`.
- PR state at the latest check: **OPEN, DRAFT, NOT MERGED**; GitHub reports it as mergeable.
- PR contains 29 commits and changes 16 files (918 additions, 228 deletions) at the latest metadata check.
- The owner tested the Question Bank on this branch and confirmed: **“It's good working good.”**
- Do not merge PR #94, deploy to Production, or apply persistent Production database changes without the owner's explicit approval.

### Latest Question Bank and importer state

- `src/features/admin/QuestionBankPage.tsx` was corrected to use the native `MathContent` renderer for question prompts, options, numeric/short-text answer displays, explanations and previews. This restores the math-rendering path used by the known-good `feature/exam-platform-expansion` implementation.
- The Question Bank continues to retain the hardening branch's `QuestionVisuals` support, inline SVG rendering, diagram builder, and private image attachments.
- `src/features/admin/BulkLatexImport.tsx` was copied from the exact source branch `feature/exam-platform-expansion` (note the slash in the branch name). Its parser is exported as `parsePaper` for regression tests.
- The restored importer supports the Statistics Lover custom LaTeX question format, including `\\Question`, `\\Option`, `\\AnswerKey` and `\\Explanation`.
- Do not describe this importer as supporting the separate standard exam-class `\\question` / `choices` format unless that parser is added and verified independently. It also does not execute arbitrary raw TikZ/PGFPlots source.
- The Question Bank supports manually attached PNG/JPEG/WebP/GIF visuals in the private `question-visuals` bucket, with the existing per-file and per-question limits. Cropped figures can be attached manually; automatic PDF figure detection/cropping is not implemented.
- User-facing acceptance of the Question Bank on this branch is complete; full end-to-end exam workflow acceptance is still pending.

### Included exam-platform hardening

- Student attempt history and activity analytics use the guarded `get_my_assessment_activity` RPC rather than direct student reads of staff-only attempt data.
- Student views hide unreleased scores and solution links; expired attempts are classified as completed.
- Scheduled test snapshots support test-only questions, explanations and visual payloads, including subjectless sections.
- Per-question answer writes are serialized; autosave tracks dirty answers to avoid out-of-order overwrites.
- Stale identity is cleared during account switching.
- SQL acceptance coverage includes test-only snapshot persistence, unreleased-score confidentiality, and student attempt/snapshot access controls.
- Active migration files use unique 14-digit timestamps under `supabase/migrations/`. The older four-digit `database/migrations/` tree is a legacy reference archive and must not be renumbered or treated as the active migration directory.

### Backend / database verification

- Target development Supabase project: `wjsudutyvsssfhrdqvbr` (Statistics Lover Dev).
- The Dev project was verified to contain `assessment_questions.visual_content`, `public.save_assessment_question_with_visuals`, the original `public.save_assessment_question`, and the private `question-visuals` storage bucket.
- The Dev migration ledger already contained the relevant question-visual migrations and private storage/access changes.
- The new student workflow migration and its SQL acceptance script were executed together in a transaction that was rolled back. The script reported `PASS: Stage 2 student end-to-end rollback acceptance`.
- That rollback-only acceptance run did **not** retain schema or data changes. No persistent migration was applied as part of this PR handoff.
- Do not apply migrations again merely because this context was updated. Check the live Dev migration ledger and PR migration state first.

### CI and preview deployment status

- Latest verified GitHub Actions Quality run: **52617448832** (run number 892), on head `aa48633948548c18b0a8a158b91aa7169fb5ec23`.
- CI completed with conclusion **success**. Verified stages include dependency installation, active migration-version check, TypeScript, the full test command (including SVG/unit tests), lint, and production build.
- A Vercel lookup for the exact head SHA `aa48633948548c18b0a8a158b91aa7169fb5ec23` returned **no deployment found** at the latest check. Therefore there is no verified Vercel Preview for the current PR head.
- The latest Vercel deployment returned for the branch was an older deployment on commit `614ecdb55aae32268a6f835503ab5478f3c6a3f0`, and it had state **ERROR** with `npm run build` exiting with code 2. This is not the current head and must not be presented as a build result for `aa48633`.
- Prior Vercel deployment attempts encountered the daily free-deployment quota. Do not assume that explains the current no-deployment result without a fresh Vercel check.
- GitHub CI passing does not substitute for a Vercel Preview deployment or real-browser acceptance.

### Current acceptance plan — next work

The owner agreed to complete end-to-end workflow testing before merging PR #94. Proceed one step at a time in **Statistics Lover Dev**, not Production:

1. **Test creation and persistence (next step):** create a draft test with two sections; add one reusable Question Bank question and one test-only question; set marks and negative marks; save, leave the page, reopen the test, and verify both questions, sections and mark settings persist. Do not publish it to students.
2. **Scheduling:** schedule the draft/test for a Dev batch and verify the intended student audience and availability window.
3. **Student attempt:** use a test student to verify access, question navigation, answer autosave, refresh/recovery and submission.
4. **Results and solutions:** verify answer evaluation, explanations, result-release gating and student-visible score/solution behavior.
5. **Security and analytics:** verify students cannot read other students' attempts or unreleased answers/scores, and check admin/batch analytics against the test activity.

- Do not mark any step as passed until the owner performs it or the relevant live behavior is directly verified.
- Do not use Production students or publish a real test during this acceptance sequence.
- After acceptance, recheck the exact PR head, CI, preview deployment and database migration requirements; then present the release summary for explicit owner approval. PR #94 remains a draft until that approval.


---

## POST-MERGE HANDOFF — PR #94 MERGED INTO DEVELOP (2026-12-30)

### Merge record
- PR [#94](https://github.com/ashukla1707-beep/statistics-lover/pull/94) was merged into `develop` on 2026-12-30.
- Merge commit: `23254e5010f74fa0d9c9ebb2f54029eac3b5fe4c`.
- Pre-merge `develop` SHA: `aec9852cd3046c57b890248b0536d0fdff87c972`.
- Merged feature head: `d893ad648768cdb0175797f2906fc28f932caef8`.
- Feature branch `fix/exam-platform-hardening` is intentionally retained at `d893ad648768cdb0175797f2906fc28f932caef8`.
- Revert reference branch: `safety/develop-before-pr-94-20261230`, pointing exactly to pre-merge `develop` SHA `aec9852cd3046c57b890248b0536d0fdff87c972`.
- Rollback strategy: do not reset or force-push `develop`. If a rollback is needed, create a new revert commit that reverts merge commit `23254e5010f74fa0d9c9ebb2f54029eac3b5fe4c) with its first parent as mainline, preferably through a dedicated revert PR. Keep the feature and safety branches until the owner explicitly authorizes cleanup.

### Post-merge verification state
- The latest pre-merge Quality run on PR head `d893ad648768cdb0175797f2906fc28f932caef8` completed successfully (run `52619098056`).
- Quality run for merge commit `23254e5010f74fa0d9c9ebb2f54029eac3b5fe4c` was queued at the first post-merge check. Recheck the exact merge/current develop head before further release decisions.
- The latest Vercel `develop` deployment lookup still returned the older deployment for pre-merge commit `aec9852cd3046c57b890248b0536d0fdff87c972`; no READY Preview for the merge commit was confirmed at that time.
- This merge is into `develop` only. Production branch `main`, Production deployment and Production Supabase have not been changed by PR #94.

### Student Tests loading blocker — Dev database action pending
- In the deployed hardening preview, the student Tests page showed `Unable to load tests.`.
- Code inspection confirmed `StudentTestsPage.tsx` calls `loadStudentAssessmentAttempts(batchId)` after loading schedules. That helper calls the guarded `get_my_assessment_activity` RPC; if the RPC errors, the page's combined load path fails and shows the generic load error.
- Direct inspection of Statistics Lover Dev project `wjsudutyvsssfhrdqvbr` found `get_my_assessment_schedules` (private implementation + public invoker wrapper), but did not find either `private.get_my_assessment_activity(uuid)` or `public.get_my_assessment_activity(uuid)`.
- The Dev migration ledger ended at `20261229190504` and did not contain migration `20261229210531_student_safe_assessment_activity_and_test_only_snapshots`.
- That migration is included in the merged `supabase/migrations/` tree and defines the missing activity RPC as well as snapshot hardening. It has **not** been persistently applied to Dev or Production.
- This missing Dev RPC is the leading, directly supported explanation for the student Tests loading failure. Apply the migration to **Dev only**, after reviewing the merged migration and verifying the migration ledger, then verify function existence/execute grants and retest student loading. Do not apply to Production without separate explicit approval.
- Until the Dev migration is applied and verified, do not treat student Tests, attempts, result release, or security acceptance as passed.

### Next actions
1. Check Quality run and Vercel Preview for the exact merged/current `develop` head.
2. Review and apply migration `20261229210531_student_safe_assessment_activity_and_test_only_snapshots.sql` to Statistics Lover Dev only, as a separate database step with backup/rollback awareness.
3. Verify the two `get_my_assessment_activity` functions and authenticated execute permission in Dev.
4. Reopen the merged `develop` Preview as the student and confirm the Tests list loads; then continue the end-to-end workflow acceptance plan above.
5. Keep Production and `main` untouched until explicit release approval.


---

## FOLLOW-UP — DEVELOP QUALITY PASSED, PREVIEW STALE, DEV RPC MISSING (2026-12-30)

- Current `develop` HEAD at this checkpoint: `ed0efe4da7169cade666d0c9973b97043989c08d` (post-merge documentation commit; includes PR #94 merge commit `23254e5010f74fa0d9c9ebb2f54029eac3b5fe4c`).
- GitHub Quality run `52620633301` on the current `develop` HEAD completed successfully.
- Vercel has **not** produced a Preview for merge commit `23254e5` or current `develop` HEAD `ed0efe4`. The branch's latest known READY Preview is still old commit `aec9852`; do not use that Preview as proof the merged code is deployed.
- The owner reported that the Tests / performance area continues to show failures on the develop experience. The supplied screenshot shows the Tests page error `Unable to load tests.`; it does not by itself prove unrelated performance/reporting screens are broken.
- Root cause evidence for the Tests page remains: `StudentTestsPage.tsx` loads `loadStudentAssessmentAttempts(batchId)`; that calls `get_my_assessment_activity`. Direct SQL inspection on Dev project `wjsudutyvsssfhrdqvbr` returned no function named `get_my_assessment_activity`. The Dev migration ledger does not contain `20261229210531_student_safe_assessment_activity_and_test_only_snapshots`.
- Required migration exists on `develop` at `supabase/migrations/20261229210531_student_safe_assessment_activity_and_test_only_snapshots.sql`. It has not been persistently applied to Dev or Production. No database write was performed during this follow-up.
- Next: get explicit owner authorization for applying that exact migration to **Statistics Lover Dev only**; apply it with the approved migration mechanism; verify both private/public function signatures and authenticated execute permission; then ensure a fresh Vercel Preview is built for current `develop` HEAD and retest Tests, attempts and performance. Do not touch Production.


---

## LATEST HANDOFF — PR #95 MERGED; DEV ASSESSMENT RPCS AND RELEASE GATES FIXED (2026-12-30)

### Current branch and merge state
- Current verified `develop` HEAD at the time this note was written: `933fb1bcd64659a50af07f3c46963d62ea151fda`.
- PR [#94](https://github.com/ashukla1707-beep/statistics-lover/pull/94) merged exam-platform hardening. Its feature branch remains available.
- PR [#95](https://github.com/ashukla1707-beep/statistics-lover/pull/95) merged the result-release policy fixes at `933fb1bcd64659a50af07f3c46963d62ea151fda`.
- PR #95's feature branch `fix/assessment-result-release-gating` is retained.
- Safety references:
  - `safety/develop-before-pr-94-20261230` = pre-PR94 `develop` commit `aec9852cd3046c57b890248b0536d0fdff87c972`.
  - `safety/develop-before-pr-95-20261230` = pre-PR95 `develop` commit `8d5dea51012cc189668b0512ac8792da62896f5f`.
- Use a new revert commit/PR for rollback; do not force-push or reset `develop`.
- Production branch `main` was last verified at `a432fb11eb5aa7145dc7cb3fc64defa8843ef667`; do not change it without owner approval.

### Dev database migrations applied and verified
Target project is Statistics Lover Dev, Supabase project ID `wjsudutyvsssfhrdqvbr`. These migrations have been applied there; neither has been applied to Production:

1. `20261229215219_student_safe_assessment_activity_and_test_only_snapshots`
   - Source file: `supabase/migrations/20261229215219_student_safe_assessment_activity_and_test_only_snapshots.sql`.
   - Introduces the student-owned `get_my_assessment_activity` RPC and hardens attempt snapshot creation for test-only/subjectless sections and visuals.
   - Note: the original source filename had timestamp `20261229210531`; the Supabase migration tool recorded it remotely as `20261229215219`, so the active file was renamed to match the actual Dev ledger version. Do not restore the old filename/version.

2. `20261229215719_assessment_result_release_policy_score_redaction`
   - Source file: `supabase/migrations/20261229215719_assessment_result_release_policy_score_redaction.sql`.
   - Enforces release policy for result-detail reads, submit responses and student attempt history.
   - Keeps the legacy `get_my_assessment_schedule_attempts` implementation in `private` as SECURITY DEFINER and exposes a SECURITY INVOKER public wrapper.
   - Returns NULL `score` / `max_score` and `result_released=false` until `private.assessment_result_is_released(attempt_id)` permits release.

### Database verification performed (rollback-only student simulation)
- Confirmed these functions exist in Dev with authenticated EXECUTE granted and anonymous EXECUTE denied where intended:
  - `public.get_my_assessment_activity(uuid)` (SECURITY INVOKER wrapper) and `private.get_my_assessment_activity(uuid)`.
  - `public.get_my_assessment_schedule_attempts(uuid)` (SECURITY INVOKER wrapper) and private implementation.
  - `public.get_assessment_attempt_result(uuid)`, `public.submit_assessment_attempt(uuid)` and their private implementations.
- Student access probe:
  - One sample student's enrollment query returned one eligible course/batch enrollment.
  - `get_my_assessment_schedules` returned four schedules for the tested batch.
  - `get_my_assessment_activity` returned 13 attempts belonging to that student.
  - Five were unreleased; zero unreleased activity rows contained score/max-score values.
  - Cross-batch activity access was denied with `Batch access required`.
  - Direct SELECT against `assessment_attempts`, `assessment_attempt_questions` and `assessment_attempt_options` returned zero rows for the simulated student; RLS policies on these tables are staff-scoped.
- Student performance RPC probe returned:
  - Analytics JSON summary: 5 attempts, 23.33% average, 80% best percentage, 11 correct, 5 incorrect, 38 unanswered; two subject rows.
  - Batch rank: rank 2 among 2 students; average 23.33%.
  - Topic insights: three rows.
- Release-policy probe used an existing scored Dev attempt and changed only its schedule policy/timestamps inside transactions that were rolled back:
  - Manual results stayed hidden after the schedule closed.
  - Scheduled results stayed hidden before the future release timestamp, even after the schedule closed.
  - `after_close` results became available after the close time.
  - Submit response score/max fields remained NULL until release.
  - Legacy schedule-attempt history returned NULL score/max fields and false release status while unreleased.
- No attempt, schedule or score data was changed by these acceptance probes because each test transaction was rolled back.
- Dev migration ledger verified both versions `20261229215219` and `20261229215719`.

### CI and Vercel deployment
- PR #95 pre-merge Quality run `52622681252` completed successfully.
- Post-merge Quality run `52622972574` on merge commit `933fb1bcd64659a50af07f3c46963d62ea151fda` completed with conclusion **success**.
- A READY Vercel Preview was built for `develop` commit `7f11da58a0e84c4a1bddee0dedd66cfc3d0ea426`:
  - deployment `dpl_42hqSG3LRhubtaU7jTKFr9ggiegy`
  - URL: https://statistics-lover-g267tyklo-statistics-lover.vercel.app
  - Includes the PR #94 runtime code and the student activity frontend; PR #95's application change is a TypeScript-only nullability correction plus SQL migration source. Supabase is shared Dev, so the Dev RPC changes are live for that preview as well.
- A fresh Vercel Preview for later develop commits was blocked by the Vercel daily free deployment quota (HTTP 402 `api-deployments-free-per-day`, retry-after 86400 seconds at the time). Do not change billing/settings automatically.
- Production deployment remains `dpl_BM1uqe8QyYVzZwUJ9s6Ncnr3wMAg`, READY, branch `feature/exam-platform-expansion`, commit `00a42910e7c8884ffa346e5c35a1c8c7307e231c`. No Production deployment or Production Supabase changes were made.

### Remaining acceptance work
- The user must retest the current READY Preview in a real browser/mobile session:
  1. Open the Vercel Preview URL above (not the old `workers.dev` domain), sign in as a Dev student, then hard refresh/re-login if a stale session persists.
  2. Verify Learning Space → Tests loads assigned schedules.
  3. Open an assigned test and verify start/resume, answer autosave, refresh/recovery and submission.
  4. Verify manual/scheduled/immediate/after-close result-release behavior in the UI.
  5. Open Performance and confirm summary, subject/section/topic analytics, rank and history render.
- Database/RPC simulation has passed, but it is not a substitute for the owner's physical-browser test. Do not mark the full end-to-end acceptance plan complete until the user confirms the live UI.
- After Vercel's quota resets, create/verify a Preview built from the exact then-current `develop` HEAD and check GitHub Quality on the same SHA.
- Keep `main`, Production Vercel deployment and Production Supabase untouched until a separate, explicit release approval.

---

## LATEST HANDOFF — PHASE 2 TEST BRANCH READY; 100K EXPLANATIONS; DEV QUESTION BANK CLEARED (2026-12-30)

### Current test branch and PR
- Active user-testing branch: `fix/phase-2-math-rendering-import`.
- Base is the stable `develop` commit `c6e0d35006cf2610dd640459aa6c0cb016089395`; comparison confirms the branch is ahead of this base and not behind it.
- Draft PR: [#96 — fix: complete Phase 2 math rendering and LaTeX import](https://github.com/ashukla1707-beep/statistics-lover/pull/96).
- Phase 2 application-code validation HEAD: `72e6d9d9172fedb508ce1176e4414a3f9c4c3e79` (all Quality checks passed). Subsequent commits `bc08c9b` and `73950ee` only updated `PROJECT_CONTEXT.md`; no application code changed after the passing code-validation HEAD. `73950ee40f7068d5358c594af623fc75caaf5e2e` is the latest fully verified branch/Preview checkpoint before this context-only handoff update.
- Latest completed code Quality run: `52684121510`, run 910, completed **success**. Typecheck, Vitest suite, lint and build all passed.
- Documentation-only HEAD `bc08c9b` triggered Quality run `52686637797` (run 911), which completed **success**. The next documentation-only sync commit `73950ee` triggered run `52686736321` (run 912); typecheck passed and the Vitest suite was running at the latest check. No application code changed in either documentation-only commit.
- Latest READY Vercel Preview at this checkpoint: deployment `dpl_32sXtjxidXWSe2TYTCZWrM8fmPj3`, built from branch checkpoint `73950ee40f7068d5358c594af623fc75caaf5e2e`.
  - URL: https://statistics-lover-qlm2tiga7-statistics-lover.vercel.app.
  - Earlier exact-HEAD documentation checkpoint `bc08c9b` also had a READY Preview: `dpl_5YXUPkqfmzFCafkoAm4HFeBhugi6`, URL https://statistics-lover-ngw2tv9eo-statistics-lover.vercel.app.
  - This is a Preview deployment only. No Production deployment was made.
- Keep PR #96 draft/unmerged until the owner finishes the manual tests and approves the merge. Do not merge into `develop` automatically.

### Phase 2 scope on the test branch
- Keep the existing Statistics Lover numbered LaTeX importer format only:
  - `\\Question{...}`, `\\Option{...}`, `\\AnswerKey{...}`, `\\Explanation{...}`, `\\QuestionImage{...}`.
- The user explicitly said standard exam-class import is not needed. Support for `\\question`, `\\choice`, `\\correctchoice` and `\\CorrectChoice` was removed from the branch. Do not re-add it unless the user asks.
- Shared `MathContent` rendering is applied to:
  - Bulk importer preview,
  - Test Builder selected-question and question-bank previews plus test-only question preview,
  - Student live attempt options (student question prompts and result review already use MathContent),
  - Printed/PDF question prompts, options, answer text, choice answers and explanations.
- Added regression coverage for multiline `cases` display math and prose following the display delimiter.
- The importer checks all parsed explanations before starting the save loop. If any explanation exceeds the configured limit, it blocks the entire batch before any question is saved; this prevents partial imports from an overlong explanation.
- Preserve QuestionVisuals, SVG diagrams, linked images, existing custom import parsing and answer-key handling.

### Explanation maximum raised to 100,000 characters
- User requested an explanation limit of one lakh (100,000) characters.
- Frontend/service now use the shared `ASSESSMENT_EXPLANATION_MAX_LENGTH = 100000` constant in:
  - Bulk LaTeX importer preflight validation and error display,
  - Question Bank explanation textarea,
  - Test Builder test-only explanation textarea,
  - Question Bank save validation,
  - Test Builder save validation.
- Added a parser regression test with an exactly 100,000-character explanation.
- Development Supabase project: `wjsudutyvsssfhrdqvbr` (Statistics Lover Dev).
- Dev migration ledger already contains `20261228103251_increase_assessment_explanation_length_limit`.
- Live Dev constraint was freshly queried and confirmed:
  `assessment_questions_explanation_length CHECK (explanation IS NULL OR char_length(explanation) <= 100000)`.
- No new migration was required and no Supabase schema write was performed for the 100,000-character request. Production constraint was not inspected or changed as part of this work.
- Do not add another duplicate explanation-limit migration; the Dev DB already has the 100,000 check.

### Dev Question Bank data cleanup — completed and reverified
- The owner explicitly authorized deleting all 195 Question Bank questions from Dev.
- Deleted 195 rows from `public.assessment_questions`.
- Removed 82 linked `public.assessment_test_questions` placements referencing Question Bank records first, then deleted the question rows.
- Final fresh verification on Dev:
  - Question Bank questions: **0**
  - Question Bank linked placements: **0**
  - Test-only question placements: **0**
- Historical attempt snapshots were not deleted. Fresh verification shows:
  - `assessment_attempt_questions`: 263
  - `assessment_attempt_answers`: 239
  - `assessment_attempt_options`: 1,052
- Note: a prior intermediate aggregate query appeared to return the former 195 question rows, but a fresh final count immediately before this handoff reconfirmed zero questions and zero linked placements. Use the latest verified counts above as authoritative.

### Existing tests and attempt history — deletion explicitly deferred
- The user asked to delete all tests, then explicitly said to do that later. **No test, schedule or attempt history deletion was performed.**
- Current fresh Dev counts:
  - Assessment tests: **6**
  - Assessment schedules: **5** (count includes soft-deleted schedules)
  - Schedule-enrollment assignment rows: **0**
  - Student attempts: **22**
  - Historical attempt question snapshots: **263**
  - Historical attempt answers: **239**
  - Attempt option snapshots: **1,052**
- Foreign-key review showed test sections and schedules cascade from tests, but attempts reference schedules with RESTRICT. Therefore, deleting tests/schedules outright would require an explicit decision about associated attempts and their answer/snapshot history.
- Do not delete tests, schedules, attempts, answers or attempt snapshots until the owner returns to this cleanup and explicitly confirms the desired history treatment. The likely cleanup action needs a deliberate full-scope transaction and a pre-delete count/backup plan.
- Production database remains untouched.

### Owner's remaining manual testing checklist
Use the latest READY Preview URL above (application code is from validated HEAD `72e6d9d`; later commits in this checkpoint were documentation-only). The owner has said the prior Phase 2 version behaved well; the current test branch additionally includes the 100,000-character limit and is the one to verify now.

1. Bulk importer:
   - Import the existing Statistics Lover numbered format only.
   - Import the full 30-question paper, including the long explanation that previously failed.
   - Check parser output for fractions, matrices, summations, multiline `cases`, diagrams and linked images.
   - Confirm all questions pass preflight and save; reopen them from Question Bank.
2. 100,000-character boundary:
   - Verify a question with exactly 100,000 explanation characters can be saved and reopened.
   - Verify an explanation exceeding 100,000 is identified and blocks the entire batch before any save begins.
3. Question Bank:
   - Edit and reopen questions, verify long explanation content and math preview, image and SVG preservation.
4. Test Builder:
   - Add reusable questions and create test-only questions; verify previews, save/reopen and long test-only explanations.
5. Student runner and results:
   - Verify mathematical options, submission, released result view, expected answers and long explanations.
6. Print/PDF:
   - Generate question paper, answer key and solutions; check equations, spacing and long explanations.

- Do not delete the six existing tests or their 22 attempts as part of this testing. That cleanup is a separate deferred task.
- Do not mark Phase 2 complete or merge PR #96 until owner reports browser testing results.
- Production Vercel, Production Supabase, `main` and `develop` remain untouched by this Phase 2 branch work. The hardening changes merged into `develop` are retained as the base and must not be reverted or overwritten.

---

## FOLLOW-UP — TEST BUILDER MOBILE QUESTION CARDS OVERFLOW FIXED (2026-12-30)

### User-reported issue
- Owner supplied two mobile screenshots from Test Builder while creating a test.
- Both Question Bank preview cards and already-selected question cards extended past the right side of the phone viewport. Plain question text and inline/display math were cut off horizontally.
- Screenshot browser address showed a `workers.dev` host, not the current Vercel branch Preview. For testing this branch, use the Vercel Preview URL recorded below so the tested app source is known.

### Root cause and code fix
- Test Builder's CSS grid tracks and nested card contents retained intrinsic minimum widths. Long KaTeX/math content could force the card/grid wider than the mobile viewport.
- Updated `src/styles/test-builder.css` on `fix/phase-2-math-rendering-import` only:
  - Constrain Test Builder question layout and nested grids to `minmax(0, 1fr)` on narrow viewports.
  - Set selected-question and question-bank card widths/max-widths to 100%, with `min-width: 0` and border-box sizing.
  - Allow question text and card children to wrap within the viewport.
  - Contain long inline KaTeX formulas inside their own horizontal-scroll region instead of expanding the page/card.
  - Apply one-column mobile layout to selected-question cards and bank cards.
- No TypeScript/business logic, question data, Question Bank logic, hardening functionality, or Supabase schema was changed for this fix.

### Validation and exact test Preview
- Fix commit: `f50b8763b5e99653a72f015fa5059f3ae0af3b08`, followed by selected-question mobile grid refinement commit `e4d336c543a5461d405f4d42f98db40c11d0f81a`.
- GitHub Quality run `52690664262`, run 915, for `e4d336c` completed **success**:
  - migration version check, TypeScript, SVG/Vitest tests, lint and build all passed.
- Vercel Preview deployment `dpl_3wK9VSmFvWBmWiqJTJPVge8Lv2Ri` is **READY** and built from exact commit `e4d336c543a5461d405f4d42f98db40c11d0f81a`.
  - URL: https://statistics-lover-445jndy4h-statistics-lover.vercel.app
- Manual Android/mobile browser verification is still required. Have the owner test on the exact Vercel URL above (not the old workers.dev address) and confirm whether both bank and selected-question cards now fit. Check an equation-heavy prompt and a long plain-text prompt.
- PR #96 remains draft/open/unmerged. No change to `develop`, Production Vercel or Production Supabase.

---

## FOLLOW-UP — QUESTION PREVIEW READABILITY ON WIDE/DESKTOP LAYOUT (2026-12-30)

### Owner feedback after first mobile overflow fix
- Owner tested again and supplied a desktop-site screenshot plus a phone screenshot.
- The first CSS fix prevented the long AQI question from extending beyond the phone card, but the desktop-site screenshot showed the question builder still used two narrow side-by-side columns. The question bank's formula-heavy cards were compressed and inline formulas visually crowded/overlapped. The selected-question prompt shared a row with marks/negative/remove controls, making its content area too narrow.
- This is a Test Builder presentation issue, not a change to LaTeX import format or stored question text.

### Second UI refinement
- On `fix/phase-2-math-rendering-import`, `src/styles/test-builder.css` now:
  - Uses one full-width column for the selected-questions and question-bank sections on desktop as well as mobile.
  - Gives selected question prompt its own full-width row; marks, negative marks and remove controls are placed below the prompt instead of squeezing its content beside controls.
  - Increases question-bank card padding and readable prompt line spacing/font size.
  - Keeps long inline KaTeX formulas contained in their preview region.
- No changes to app logic, question text/data, import format, database, or Production. Existing hardening branch changes remain untouched.
- Fix commit: `f567a9a93fff6245fab5ef2bf47e873b833f8741`.
- Next: verify GitHub Quality and Vercel Preview for this exact commit; owner must retest both desktop-site and mobile views using the new Preview URL. Do not merge PR #96 until the owner confirms.

---

## FOLLOW-UP — REMOVE GREY INLINE-MATH SCROLLBAR ARTIFACTS (2026-12-30)

- Owner supplied another screenshot after the full-width Test Builder layout refinement. The selected question and question-bank cards were now fitting, but small grey horizontal lines appeared beneath individual inline math fragments (for example, subscripts and fractions).
- Root cause: the Test Builder override set `overflow-x: auto; overflow-y: hidden` on every `.math-content-inline`. Browser rendered a tiny horizontal scrollbar for each inline KaTeX fragment, which looked like a grey underline under mathematical symbols.
- Fixed on `fix/phase-2-math-rendering-import` in `src/styles/test-builder.css`:
  - Removed auto-scrollbar behavior from inline math elements.
  - Set `overflow: clip` for inline KaTeX previews, preventing scrollbar artifacts while retaining the constrained card layout.
  - Did not change display-math scrolling, Question Bank data, importer logic or assessment hardening.
- Fix commit: `2f48b0bc64ad2b15b63c2e55f15b64a761e8e6c6`.
- Latest preview is being generated from this exact commit: deployment `dpl_HuZWXZJWHV18vC7yqds6d1qS5BH2`; URL https://statistics-lover-3nld6iktg-statistics-lover.vercel.app. Verify it reaches READY before asking the owner to retest.
- GitHub Quality run `52701768867` (run 919) for CSS fix commit `2f48b0b` completed **success**: migration version check, TypeScript, SVG/Vitest tests, lint and build all passed.
- Owner should retest inline symbols/fractions on both mobile and desktop using the latest Preview. Also confirm long expressions remain readable; overflow clipping may clip a single inline formula if it is wider than the card.
- PR #96 remains draft/unmerged. No `develop`, Production Vercel, Production Supabase or shared database changes were made for this CSS-only fix.

---

## OWNER ACCEPTANCE — PHASE 2 PREVIEW TESTING CONFIRMED WORKING (2026-12-30)

- Owner tested the latest Phase 2 Vercel Preview on desktop/mobile after the Test Builder question-card layout and inline-math scrollbar fixes, and confirmed: "Now everything is working good."
- Treat the owner-reported manual acceptance for the issues addressed in PR #96 as **passed**:
  - Question text and mathematical expressions are no longer cut off in Test Builder question cards.
  - Selected-question and Question Bank previews use the improved full-width layout.
  - Grey scrollbar artifacts beneath inline mathematical symbols/fractions are gone.
  - The existing Statistics Lover LaTeX import flow and 100,000-character explanation limit remain in the tested branch.
- The latest code-validation commit for the grey-line fix is `2f48b0bc64ad2b15b63c2e55f15b64a761e8e6c6`; GitHub Quality run `52701768867` completed successfully, and Vercel Preview deployment `dpl_HuZWXZJWHV18vC7yqds6d1qS5BH2` was READY for that exact commit.
- Subsequent commits only updated `PROJECT_CONTEXT.md`; no application code changed after this validated fix.
- PR [#96](https://github.com/ashukla1707-beep/statistics-lover/pull/96) remains draft/open/unmerged. The user's confirmation is acceptance of the Preview behavior, **not an instruction to merge**.
- Next decision: ask/await the owner's explicit merge approval separately. Until then, keep `develop`, Production Vercel and Production Supabase untouched.
- Phase 2 manual Preview acceptance for the reported rendering, Test Builder layout, and explanation-limit issues is complete. Do not confuse this with full platform release readiness or mark unrelated roadmap phases complete.
- Deletion of the six Development tests and their 22 attempts remains deferred, as previously requested.

---

## FOLLOW-UP — SECTION-SPECIFIC QUESTION FILTERS AND TEST-WIDE QUESTION UNIQUENESS (2026-12-30)

### Owner request
- While building a multi-section test, question-bank filters were global to the whole test builder. Owner requested independent filters for Section 1, Section 2, etc.
- Owner also requested that once a Question Bank question is selected anywhere in the test, it must not be selectable/repeated in any other section.

### Implemented on Phase 2 branch
- Branch: `fix/phase-2-math-rendering-import`.
- Current code commit: `86d272d554711cc8b8cbfda832a306c6bca44b2b`.
- `SectionDraft` now owns its own UI-only filter state (not persisted as test data):
  - Question course,
  - Question batch,
  - Question library/subject,
  - Question module,
  - Question lecture,
  - Question type,
  - Question source (all/original/PYQ),
  - PYQ year when PYQ is selected.
- Removed the old single, global set of question filters from the top of the builder. The same filter controls now render inside each section.
- Filter options cascade independently within each section: course narrows batches, batch narrows subjects, subject narrows modules, module narrows lectures. Changing a parent filter resets dependent filters.
- PYQ test mode defaults the first section to PYQ-only; additional sections inherit that source mode. Each section can change its own source/year afterward.
- The section picker derives a set of all Question Bank IDs already selected in any section. These records are hidden from every section's Question Bank picker, including the section in which they are already selected.
- `addQuestion` contains an additional state-level duplicate guard in case a stale click races with a section update.
- `testBuilderService.validateTestInput` now tracks Question Bank IDs across the entire test, not just within a section, and rejects any duplicate across sections before the save RPC. Test-only questions remain separate entries and are not treated as Question Bank records.
- If filters return no available questions, the section picker explains that questions already selected in another section are hidden.
- Existing test sections loaded for editing receive default UI filters; filters are independent while editing, and are not persisted as part of the assessment data model.

### Validation and preview
- GitHub Quality run `52704777493`, run 926, completed **success**:
  - Supabase migration-version check,
  - TypeScript,
  - SVG/Vitest test suite,
  - ESLint,
  - Production build.
- READY Vercel Preview deployment: `dpl_CrLsSXWHNCcthPMZocoqPvQwSrdS`.
- Exact source commit: `86d272d554711cc8b8cbfda832a306c6bca44b2b`.
- Preview URL: https://statistics-lover-933rztlbz-statistics-lover.vercel.app.
- Manual verification still required: set one filter in Section 1 and a different filter in Section 2; verify they do not affect each other; add one question in Section 1 and confirm it disappears from the pickers in all other sections; remove it and confirm it becomes available again; try editing/saving a test with a duplicate and confirm save validation rejects it.

### Safety
- No Supabase or production database changes were made for this Test Builder feature.
- No Production Vercel deployment, `main` or `develop` update occurred.
- Existing assessment hardening code remains inherited unchanged from the stable base.
- PR #96 remains draft/open/unmerged pending owner testing and explicit merge approval.

---

## OWNER ACCEPTANCE — SECTION-SPECIFIC TEST BUILDER FILTERS VERIFIED (2026-12-30)

- Owner tested the latest Phase 2 Preview after the section-specific Question Bank filter and duplicate-prevention changes and confirmed: "Everything is working great."
- Treat the following Test Builder behavior as owner-accepted in the Preview:
  - Every section owns independent Question Bank filters for course, batch, question library/subject, module, lecture, question type, source and PYQ year.
  - Changing one section's filters does not alter another section's filter selection.
  - Selecting a Question Bank question in any section hides that question from every section's available picker.
  - Removing a selected question makes it available in the pickers again.
  - Save validation rejects duplicate Question Bank question IDs across different sections in the same test.
  - Test-only questions remain supported separately.
- Application code validated by GitHub Quality run `52704777493` (run 926), conclusion success: typecheck, tests, lint and build passed.
- Code-validation commit: `86d272d554711cc8b8cbfda832a306c6bca44b2b`.
- READY Preview for that application commit: https://statistics-lover-933rztlbz-statistics-lover.vercel.app.
- Current branch later received documentation-only commits; no application code changed after the validated/accepted commit.
- PR #96 remains draft/open/unmerged. Owner acceptance of the Preview is not merge approval; wait for a separate explicit instruction before merging.
- No change to `develop`, Production Vercel, Production Supabase, or Development database contents for this feature.
- Previously deferred deletion of six Development tests and associated 22 student attempts remains deferred.

---

## FOLLOW-UP — SAFE TEST DELETE / ARCHIVE FLOW AND RETENTION FINDINGS (2026-12-30)

### Owner request and UI behavior
- Owner reported that clicking Delete on tests with student attempts returned a foreign-key error for `assessment_attempts.schedule_id` referencing `assessment_test_schedules`.
- Owner approved an improved Delete flow that explains why permanent deletion is blocked and offers Archive instead.
- Implemented on `fix/phase-2-math-rendering-import`:
  - `getManagedTestAttemptCount(testId)` loads that test's schedule IDs and counts all attempts across them, regardless of attempt status/type.
  - If attempts exist and the test is not archived, Delete now asks the owner whether to archive instead; accepting sets `assessment_tests.status='archived'`, refreshes the test list and reports that attempt history remains preserved.
  - If the test is already archived and still has attempts, Delete explains that the test is already archived and that student history remains retained.
  - If there are no attempts, Delete asks for confirmation before permanently removing the test and its linked schedules/sections.
  - If a new attempt appears between the preflight count and deletion, the database FK error is caught and the Archive fallback is offered.
  - Archive does not delete schedules, attempts, answer rows or historical question snapshots. Existing schedules no longer surface as available student tests because the student schedule discovery query requires the test status to be published.
- Code commits: `919729f3692ef0c3dd1952812a95bca53c9dbf92` (attempt-count/archive service) and `cc80949b9e3d16afca6af49ab21f7d00ed1d5bef` (Delete UI); lint correction: `b6cdcc63eeaf95a9e2ee6849c8370c4e696a65b9`.
- Current implementation branch head at handoff: `b6cdcc63eeaf95a9e2ee6849c8370c4e696a65b9`.
- Vercel Preview deployment for that code: `dpl_HRPjbprv1eWCk7qo7bVQWAjKZuwY`, **READY**, URL https://statistics-lover-c9lprkrmk-statistics-lover.vercel.app.
- Latest GitHub Quality run `52710533145` (run 931) completed **success** after the regex lint correction: migration check, TypeScript, test suite, ESLint and build all passed. First run `52710316579` caught one unnecessary escape in the new error matcher; the matcher was corrected and run 931 is the authoritative result.
- PR #96 remains draft/open/unmerged; no merge approval has been given.

### Current Development database evidence
- Project: `wjsudutyvsssfhrdqvbr` (Statistics Lover Dev), queried 2026-12-30:
  - 7 assessment tests,
  - 6 schedules,
  - 24 attempts total (11 practice attempts, 13 scheduled/original attempts).
- Existing Development test `Pr` is already archived and still has 6 attempts. This demonstrates that archive status preserves student history rather than deleting it.
- Foreign-key behavior verified from the live catalog:
  - `assessment_tests` -> `assessment_test_schedules`: schedule `test_id` cascades on test deletion.
  - `assessment_test_schedules` -> `assessment_attempts`: attempt `schedule_id` is `ON DELETE RESTRICT`; a schedule cannot be deleted while any attempt references it.
  - Schedule enrollment links cascade from schedule deletion.
  - Attempt question snapshots cascade from attempt deletion, so deleting attempts would also erase dependent snapshots/answers.
- Supabase database search found no `cron.job` table/`pg_cron` installation and no assessment/test/schedule/course-completion cleanup function. No application cleanup/scheduled-job file was present in the current repository tree.

### Existing retention behavior — important distinction
- **Course completion does not automatically delete tests, schedules or ordinary scheduled attempts.** There is no current post-course-completion purge or fixed retention countdown. Archived tests remain stored until a separately authorised/manual cleanup occurs.
- Closed/past schedules also remain stored; their close time governs availability, not record deletion.
- Existing practice-attempt policy is a narrow exception:
  - Trigger `assessment_attempts_keep_latest_two_practice` runs only on insertion of a new `is_practice=true` attempt and retains the two newest practice attempts for each student/schedule.
  - It does not remove `is_practice=false` scheduled/original attempts.
  - Migration `0046_prune_old_practice_attempts.sql` was a one-time cleanup of older practice attempts; it is not a course-completion cleanup job.
- Do not configure automatic removal merely from course completion without an explicit retention interval and data-retention approval. Any future policy should also exclude in-progress attempts and preserve results/history for the agreed period.
- No Supabase schema/data update was made for this UI change. Production Supabase and Production Vercel remain untouched.

---

## OWNER-DEFINED BATCH LIFECYCLE POLICY — AUTO-ARCHIVE ON END DATE; ADMIN-CONTROLLED PURGE (2026-12-30)

### Owner's explicit requirement
1. When a batch reaches the end of its configured duration, it must automatically move to **Archived**.
2. Archiving is a preservation/visibility state, not deletion. The admin decides what to do with an archived batch: keep it archived, restore/reopen it where permitted, or permanently delete it.
3. When an admin permanently deletes a batch, all data owned by that batch must be deleted, including its tests/schedules and dependent student attempt/answer/snapshot records, enrollments, batch teaching content, assignments/submissions, attendance, announcements, learning resources, teacher assignments, offers and other batch-scoped records.
4. **Reusable Question Bank questions are independent of batches and must never be deleted, cascaded away, or otherwise lost** because a batch expires, is archived, or is deleted. Their prompts, explanations, options, protected answer keys, visuals/images and question records must remain. Any link to a deleted batch's subject/module/lecture may be detached; the question itself remains available in the reusable bank.
5. Deleting a batch must not delete the parent course or student profile/accounts. Only the batch-specific enrollment and activity records are in scope.

### Intended lifecycle
- Use the existing `batches.ends_on` date as the duration boundary.
- After the end date has fully elapsed, automatically set `batches.status='archived'` (business-date interpretation: at the start of the following day in `Asia/Kolkata`, so the batch remains active through its stated end date).
- An archived batch and all its batch-scoped learning/test/delivery content must disappear from active student discovery and must reject new access, enrollment, schedule starts and new assessment attempts. Admins retain access to review the archived records and decide the next action.
- Archiving must preserve student attempt history, answer records, snapshots, assignment submissions, attendance and batch payment/order history. It is not a retention timer and must not silently purge data.
- Permanent deletion is a separate, explicitly confirmed admin action. The confirmation must clearly enumerate the dependent records that will be irreversibly removed, especially student attempts/answers/snapshots and commerce/payment/receipt history.
- Any purge must be transactional/atomic and dependency ordered; if any unexpected reference prevents deletion, roll back the entire purge rather than leave partial cleanup.
- Question Bank independence is a hard invariant and should be protected by database constraints/RPC logic and regression tests—not merely by UI behavior.

### Verified current implementation gaps (Development checked 2026-12-30)
- `batches` already has `starts_on`, `ends_on` and statuses `draft, scheduled, active, completed, archived`.
- `AcademicManagementPage.tsx` allows manual status selection and currently calls a direct `deleteManagedBatch`; its confirmation says deletion only works when no enrollment depends on the batch.
- `academicAdminService.deleteManagedBatch` directly deletes the batch row; there is no dependency-aware batch purge workflow yet.
- No automatic batch-end archive is currently configured:
  - no `pg_cron` extension / `cron.job` table was found in Development,
  - no current batch/test/course-completion cleanup function or database trigger was found,
  - `vercel.json` has no cron job,
  - no scheduled Edge Function invocation for batch lifecycle was found in the repository tree.
- Current student access helper `private.has_batch_access` validates account/enrollment/access window but does not itself reject an archived batch. The student schedule discovery query also needs an explicit archived-batch gate. Therefore, simply changing the batch status to archived is not sufficient; all student-facing discovery and server-side access/attempt-start paths must enforce the archived state.
- Current batch FK behavior:
  - announcements, assessment tests, assignments, batch offers, learning resources and teacher assignments cascade from batch deletion;
  - `subjects.batch_id` is `ON DELETE SET NULL`;
  - enrollments and commerce orders are `ON DELETE RESTRICT`.
- Current dependent-history FK behavior:
  - assessments tests own schedules/sections via cascade;
  - `assessment_attempts.schedule_id` is `ON DELETE RESTRICT`;
  - `assessment_attempts.enrollment_id` is `ON DELETE RESTRICT`;
  - deleting attempt rows cascades to their attempt-question snapshots and dependent answer/option records according to their child FKs;
  - commerce payments and receipts restrict deletion of their referenced orders.
- Current Question Bank protection:
  - Live Development foreign keys for `assessment_questions.subject_id`, `module_id` and `lecture_id` are `ON DELETE SET NULL` (module/lecture links can be detached while preserving the question row).
  - A protective `prevent_subject_delete_with_questions` trigger rejects deleting any subject that still owns reusable Question Bank questions.
  - Batch deletion currently sets `subjects.batch_id` to null rather than deleting subject rows. Preserve this principle (or use an equally safe reclassification) so reusable questions and their subject taxonomy survive.
  - Never apply a broad cascade from batch/subject/module/lecture deletion to `assessment_questions`, `assessment_question_options`, `assessment_question_keys` or question visual storage.
- Commerce is a destructive edge that needs explicit handling: current Dev has batch-linked commerce orders, and payments/receipts reference orders with RESTRICT. Owner's "everything related to the batch" policy includes batch-linked orders, payment and receipt rows for purge, but preserve this as a clearly itemized irreversible warning in the Admin confirmation. Do not accidentally delete student profiles or the parent course.
- Development was only inspected for this policy; no batch/test/enrollment/order/question data was changed as part of this policy definition.

### Implementation plan — pending, not yet implemented
1. Add a trusted scheduled lifecycle worker (choose and document a supported scheduler; current Vercel and Dev Supabase have no configured cron). It should archive batches whose `ends_on` is before the current Asia/Kolkata business date, idempotently.
2. Centralize batch archive gating in database authorization/helpers and all student-facing list/start/submit/content paths; stop new access after archive while keeping admin read access to the retained data.
3. Replace direct batch deletion with an admin-only, server-side transactional purge RPC. Preflight/report per-batch dependency counts, then delete in dependency order (attempts/history, schedule links/schedules, tests, enrollment activity/enrollments, submissions/attendance, teaching content, commerce orders/payments/receipts, remaining batch-owned rows). Preserve independent Question Bank rows and parent course/profile records; detach or retain subject taxonomy needed by questions.
4. Add integration/regression tests proving: batch expiry auto-archives; archived batch is inaccessible to students but visible to admins; archived data remains stored; purge removes all batch-owned records atomically; Question Bank questions/options/keys/visuals survive; unrelated batches, course, and profiles remain.
5. Test all behavior in a fresh Development Preview scenario first. No Production schema/data or deployment changes without a separate explicit release approval.

### Current state
- This section records the owner's lifecycle requirement and verified gaps only. No automatic archive job, batch cascade/purge RPC, migration, or database change has been implemented yet.
- Keep Phase 2 PR #96 open as-is for the Test Builder work; batch lifecycle is a separate follow-up feature and should be implemented in a focused branch/PR after Phase 2 is merged or explicitly scoped.

---

## LATEST HANDOFF — PHASE 2 MERGED INTO DEVELOP; BATCH LIFECYCLE NEXT (2026-12-30)

### PR #96 successfully merged
- Owner explicitly approved merging PR #96 after manually accepting all Preview behavior.
- PR: https://github.com/ashukla1707-beep/statistics-lover/pull/96
- Merge commit: `4d3d8648ada440edc651f41c75ce4a5d73e4dac2`.
- Current `develop` head at merge verification: `4d3d8648ada440edc651f41c75ce4a5d73e4dac2`.
- PR #96 is closed/merged (not draft).
- Merge method: GitHub merge commit; parent commits are pre-merge `develop` `c6e0d35006cf2610dd640459aa6c0cb016089395` and feature head `1c06479c20da71b2c24d7aaa74a78b6b5a0bb142`.
- Post-merge GitHub Quality run: `52712681651` (run 935) was triggered for merge commit and in progress at handoff. Check its final conclusion before starting another code change.
- The merged code includes Phase 2 math rendering, 100,000-character explanation validation (Development DB already had the check constraint; no migration was added), Test Builder mobile/desktop layout and inline scrollbar fix, per-section Question Bank filters, test-wide duplicate prevention, and safe test Delete/Archive fallback.
- Standard exam-class import remains intentionally unsupported. Keep the existing Statistics Lover numbered format only.
- Owner manually confirmed Phase 2 rendering/layout/filters/duplicate behavior worked in the Preview. The test Delete/Archive fallback was not separately browser-tested yet; it should be checked after deployment.
- No Supabase schema/data mutation was part of PR #96 merge.

### Production and deployment boundary
- This was a `develop` merge only.
- `main`, Production Vercel and Production Supabase were not changed by the merge operation.
- Do not treat Vercel automatic Preview deployment as a Production deployment. Verify exact deployment branch/target before describing deployment status.

### Next feature — Batch Lifecycle Management (policy agreed, implementation pending)
Owner's explicit desired lifecycle:
1. Batch reaches configured `ends_on` date; at the start of the following Asia/Kolkata business date it must automatically become `archived`. Keep it active through the full end date.
2. Archived batch stops student access/discovery and new enrollment/test attempts; admins can still review it and decide whether to keep/restore/delete it.
3. Permanent batch deletion removes all records owned by that batch, including tests/schedules/attempts/answer snapshots, enrollments, assignments/submissions, attendance, announcements, teaching content, offers and batch-linked commerce/payment/receipt history. This is a deliberate irreversible Admin action with dependency counts and a transactional all-or-nothing purge.
4. **Reusable Question Bank is independent of batches and must never be deleted** when a batch auto-archives, is archived, or is permanently deleted. Preserve question text, explanations, choices/options, answer keys, diagrams/images and reusable question records. Detach batch-linked subject/module/lecture associations as safe; preserve taxonomy where needed.
5. Do not delete parent courses or student profiles/accounts as part of batch deletion.
- Development catalog checks on 2026-12-30 confirmed `batches.ends_on` exists and statuses already include `draft, scheduled, active, completed, archived`.
- Current FK issues/behavior are detailed in the preceding “OWNER-DEFINED BATCH LIFECYCLE POLICY” section. Especially important:
  - `commerce_orders.batch_id` and `enrollments.batch_id` are RESTRICT references.
  - `assessment_attempts.schedule_id` and `assessment_attempts.enrollment_id` are RESTRICT.
  - Batch tests/sections/schedules cascade, but attempts must be removed before their schedule/enrollment dependencies as part of an explicitly approved batch purge.
  - `assessment_questions.subject_id/module_id/lecture_id` use SET NULL for the latter taxonomy references; the subject-delete protection trigger currently blocks deleting a subject containing reusable bank questions.
- No auto-archive scheduler or batch purge RPC currently exists; Development has no pg_cron. Current student access helpers need explicit archived-batch checks.
- First audit whole ownership graph and choose a reliable scheduled worker supported by current deployment. Implement in a dedicated branch/PR based on the newly updated `develop`. Test in Development with synthetic batch data and prove the reusable Question Bank survives archive and purge.
- The owner has not specified a delay for retaining archived batches before manual deletion; do not create auto-purge. Auto-archive is required; permanent deletion remains Admin-driven.
- Do not touch Production Supabase or deploy Production without separate release approval.


### Teaching checkpoint — integrated live classroom (2026-12-30)

- New architecture decision: live classes are hosted inside Statistics Lover with LiveKit; Google Meet and Apps Script are not dependencies for this classroom flow.
- Database migration `supabase/migrations/20261230233000_integrated_live_classroom_attendance.sql` creates server-only session, participant and webhook-event tables; sessions are derived automatically from scheduled live/hybrid lectures.
- Supabase Cron runs `private.refresh_live_classroom_sessions()` every minute. Join opens 15 minutes before lecture start; scheduled end finalizes attendance.
- Attendance rules: at least 50% of scheduled class duration = Present; same threshold with first join more than five minutes late = Late; otherwise Absent. Reconnect intervals accumulate. Manual source records are protected from automatic overwrite.
- LiveKit Edge Functions are deployed in Supabase Development. `livekit-token` has gateway `verify_jwt=false` and performs its own mandatory bearer-token validation through Supabase Auth `/auth/v1/user`, then checks enrollment/staff access server-side. `livekit-webhook` has gateway `verify_jwt=false` and manually validates the signed LiveKit webhook JWT/checksum.
- Student route: `/learn/:batchId/live/:lectureId`; it is linked from scheduled live/hybrid lectures in the learning space.
- Current feature branch: `feature/integrated-live-classroom-attendance`, based on `develop`. Do not merge or deploy to Production without explicit approval.
- LiveKit Cloud setup has since been completed in Development; see the 2026-12-31 latest handoff section below for project, secrets, webhook and real connection evidence.
- The previous Google Meet attendance importer has not been removed, but the in-app classroom path does not depend on it.


---

## LATEST HANDOFF — LIVE CLASSROOM CONNECTED; AUTOMATIC ATTENDANCE TEST DEFERRED (2026-12-31)

### Scope, branch and release boundary
- Active feature branch: `feature/integrated-live-classroom-attendance`.
- Recording-feature implementation baseline: `dd3ccb0b288639fb4d93ec154ac7e875e35cf25a` (includes the migration idempotency fix). Later commits update documentation/handoff only; check the live PR head for the current branch SHA.
- PR #99: https://github.com/ashukla1707-beep/statistics-lover/pull/99
  - Title: `feat: integrated live classroom with scheduled automatic attendance`.
  - Base: `develop`; head: `feature/integrated-live-classroom-attendance`.
  - State: **open, draft, not merged**.
  - Keep draft/open until end-to-end attendance acceptance and quality checks are complete. Do not merge or deploy Production without explicit user approval.
- Production Vercel, Production Supabase and `main` have not been changed by this work.
- PR #99 description was updated on 2026-12-31 to document Egress recording, required S3 secrets and remaining acceptance. It remains draft/open.

### Frontend implementation
- `src/features/courses/LiveClassroomPage.tsx` provides the authenticated in-app classroom at `/learn/:batchId/live/:lectureId`, with LiveKit room connection, participant tiles, camera/microphone controls, polling for scheduled state, and disconnect at scheduled end.
- `src/features/courses/LearningPage.tsx` exposes the internal classroom route for live/hybrid lectures with a schedule and duration. It suppresses the legacy external `join` delivery action when an internal classroom is available.
- `src/features/admin/DeliveryManagementPage.tsx` was changed in commit `7aa302d4e1c90ecef690af0f84a34c457fe86d23`:
  - When a Live/Hybrid lecture has scheduled time and duration of at least 10 minutes, the admin page identifies Statistics Lover Live Classroom as enabled.
  - Google Meet/external URL fields are not required for that lecture.
  - Admin can remove a previously saved external join URL without deleting the classroom.
  - Recording adapter remains a separate feature.
- The initial confusion where the student action opened Google Meet was resolved: the test lecture's live adapter was an external Google Meet source. The internal route is now selected for eligible live lectures.

### Frontend authentication correction
- The original classroom request received 401 errors because the browser's stored Supabase access token referred to a stale/deleted Auth session.
- Supabase Edge Function SDK-based verification attempts were not sufficient. The verified working backend approach is described below.
- `src/features/courses/liveClassroomService.ts` was changed in commit `c550adcad40675bbb9f3c4424e0532e86c8d9e76` to:
  - call `supabase.auth.refreshSession()` before schedule checks and join-token requests;
  - explicitly pass the refreshed bearer access token to `functions.invoke('livekit-token')`;
  - surface the returned function error rather than hiding useful response details.
- Vercel Preview deployment for this frontend commit:
  - Deployment ID: `dpl_DRSbeEj9AsHZioKoCxio9oXvUuEm`.
  - URL: https://statistics-lover-ljnn36cek-statistics-lover.vercel.app
  - State: **READY**.
  - Source commit: `c550adcad40675bbb9f3c4424e0532e86c8d9e76`.
  - The above READY deployment is an older baseline and does **not** contain the new recording UI, screen-share controls or recording player. New Vercel Preview creation is blocked by the team's daily free deployment limit; do not claim the latest code is deployed.
- An alias also reported by Vercel: `statistics-lover-git-feature-integrated-4c4e1c-statistics-lover.vercel.app`. Verify the URL being tested when diagnosing a stale frontend.

### Supabase Development backend and permissions
- Supabase Development project: `wjsudutyvsssfhrdqvbr`.
- Applied repository migrations:
  1. `supabase/migrations/20261230233000_integrated_live_classroom_attendance.sql`
  2. `supabase/migrations/20261230234000_livekit_webhook_rpc.sql`
- The Development database has `pg_cron` installed and active. Cron job `statistics-lover-live-classroom-lifecycle` runs every minute and calls `private.refresh_live_classroom_sessions()` to open join windows and finalize sessions. This supersedes earlier batch-lifecycle audit notes that reported no `pg_cron` installation at that earlier point; there is a live-classroom cron job now, but no batch auto-archive job has been implemented.
- The session trigger automatically creates/updates `live_classroom_sessions` for eligible scheduled live/hybrid lectures.
- Backend auth/debug sequence and fixes:
  - `livekit-token` v3/v4 initially returned 401. Logs showed `Auth session missing!`.
  - Direct call to Supabase Auth `/auth/v1/user` using the request's bearer token was added. Version 7 is the active Development deployment.
  - Once user authentication passed, service-role DB queries exposed missing table grants. Development had denied SELECT on `public.user_roles` and then `public.profiles`.
  - Both grants were applied and verified in Development:
    - `GRANT SELECT ON TABLE public.user_roles TO service_role;`
    - `GRANT SELECT ON TABLE public.profiles TO service_role;`
  - These grants were also added to `supabase/migrations/20261230233000_integrated_live_classroom_attendance.sql`; corresponding branch commits are `3e1d771c63d4b572f9b4ffa0377bf64becd5c77` and `638469ed3afaa705eea338f01d577f1c99b0a495`.
  - Verified Development service-role SELECT privileges are present for `user_roles`, `profiles`, `enrollments`, `teacher_assignments`, `live_classroom_sessions`, `lectures`, `modules` and `subjects`.
- Active Edge Function versions at the end of this handoff:
  - `livekit-token`: **version 9**, `verify_jwt=false`; function itself requires a Bearer token, validates it with Supabase Auth `/auth/v1/user`, checks lecture/session scope and enrollment or assigned staff access, and issues a scoped LiveKit token.
  - `livekit-webhook`: **version 8**, `verify_jwt=false`; function itself validates the LiveKit-signed JWT/checksum, supports the raw Authorization JWT format sent by LiveKit (and optional Bearer prefix), and persists webhook events using the service-role RPC.
- Never disable the function's own bearer validation or weaken enrollment/teacher/admin authorization. The gateway is bypassed only because the function performs its own validation.
- Error status history is diagnostic: if the classroom fails again, inspect current `function_edge_logs` and `function_logs` before changing code. The last resolved backend blocker was service-role SELECT on `profiles`.

### LiveKit Cloud setup — completed in Development
- LiveKit Cloud project: **Statistics Lover Development**.
- Region selected in the LiveKit project setup: European Union (Frankfurt); Agent observability disabled.
- Service account API key created: `Statistics Lover Development Server`; key and secret were saved securely by the owner and must never be pasted into chat or committed.
- Supabase Development Edge Function secrets are configured:
  - `LIVEKIT_URL`
  - `LIVEKIT_API_KEY`
  - `LIVEKIT_API_SECRET`
- LiveKit webhook created:
  - Name: `Statistics Lover Automatic Attendance`.
  - URL: `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/livekit-webhook`.
  - Signing key: `Statistics Lover Development Server`.
- Signed test webhook previously returned HTTP 200 and persisted an event in `live_classroom_webhook_events`. The initial synthetic test had `session_id=null`, which was expected because its room did not match a real scheduled classroom.

### Verified end-to-end media/webhook connection
- The real Development test lecture is titled **Attendance test**.
- Current test lecture ID: `58719fb3-af48-47e2-afc6-3089f7e12807`.
- Test batch ID: `e85b1c01-db59-42d0-9c1e-aa3ed2d2f2ec`.
- Current classroom session ID: `a4729bfc-8c3b-4bce-9430-7f7df29c11e3`.
- LiveKit room name: `sl-58719fb3af4847e2afc63089f7e12807`.
- Verified browser flow:
  - Student reaches Statistics Lover's internal Live Classroom rather than Google Meet.
  - Browser requested camera permission; owner allowed it.
  - Classroom rendered a Live state and one participant.
  - The local camera track was published.
- Database/webhook evidence for the real room:
  - `room_started`
  - `participant_joined`
  - `track_published` (camera/microphone publications)
  - `track_unpublished`
  - `participant_left`
  - `room_finished`
  - Participant is linked to an enrollment.
  - A completed connection interval accumulated **87 seconds** and the participant is disconnected.
- This proves token issuance, LiveKit connection/media publication and real room webhook persistence. It does **not** yet prove automatic attendance finalization or the Present/Late/Absent calculation.

### Current attendance test state — deliberately deferred
- Owner initially configured the test lecture as a 20-minute Live lecture. The first actual connection happened at `2026-12-30 18:55:15 UTC` and ended; recorded duration was 87 seconds.
- To create a clean threshold test, the Development lecture was changed to a 10-minute duration and rescheduled to:
  - Scheduled start: `2026-12-30 19:13:04.280712+00 UTC` = **2026-12-31 00:43:04.280712 Asia/Kolkata**.
  - Join window opens: `2026-12-30 18:58:04.280712+00 UTC` = **2026-12-31 00:28:04.280712 Asia/Kolkata**.
  - Scheduled end: `2026-12-30 19:23:04.280712+00 UTC` = **2026-12-31 00:53:04.280712 Asia/Kolkata**.
  - Session row was synchronized to those values after updating the lecture.
- The authenticated test account is an active student enrollment in the test batch.
- Last database check (UTC `2026-12-30 19:08:51.52195`, Asia/Kolkata `2026-12-31 00:38:51.52195`):
  - Session status: `open`; it had not yet reached the scheduled start.
  - Participant total connected seconds: 87; disconnected.
  - Enrollment link: present.
  - `lecture_attendance` rows for the test lecture: **0**.
  - `finalized_at`: null.
- The owner's message “Done” after the 6-minute instruction was checked against the database. It still showed only the earlier 87-second connection, which predated the new 00:43 scheduled start; therefore do not count that interval toward the new test.
- Owner explicitly chose to do the attendance threshold test later. **Do not keep polling or ask the owner to reconnect now.**
- When the owner resumes:
  1. Verify the current lecture/session timestamps and status before asking for a join.
  2. Join as the active enrolled student after the scheduled start (not only during the early join window).
  3. Stay connected for at least **6 minutes** of the 10-minute scheduled duration; the attendance threshold is 50% (5 minutes), so 6 minutes gives a margin.
  4. Leave after the 6-minute connection, then allow the scheduled session to end and the cron finalizer to run. Do not manually mark attendance or force-finalize during the acceptance test.
  5. Verify participant `total_connected_seconds`, session `finalized_at`, and the `lecture_attendance` row for the lecture/enrollment. Expected result: `present`, `attendance_source` indicates automatic live-classroom marking, and `auto_marked_at` is populated.
  6. Separately verify reconnect intervals accumulate and manual attendance marks are not overwritten.
- Do not claim automatic attendance is complete until this is verified. Current accepted milestone is successful real LiveKit join + media publication + webhook interval accounting only.

### Teacher screen sharing + automatic class recordings — implementation added; E2E pending (2026-12-31)

#### Frontend and staff workflow
- `src/features/courses/LiveClassroomPage.tsx` adds a staff-only **Share screen / Stop sharing screen** button using LiveKit `setScreenShareEnabled`. The share track is displayed as a separate large tile; screen-share audio is attached when the browser publishes it.
- When an assigned teacher/admin joins the room, the page schedules recording start for the lecture's scheduled start. If the teacher joins after the scheduled start, recording starts immediately.
- At the scheduled end, the teacher's page calls the stop endpoint before disconnecting. Other participants are disconnected at the scheduled end too; LiveKit room-composite Egress is tied to room lifecycle and also ends when the room ends.
- A recording-state notice is returned by `livekit-token` and periodically refreshed so all classroom participants can see when recording is active. The teacher/admin sees that the output is still a private draft.
- `src/features/admin/DeliveryManagementPage.tsx` adds **Private class recordings → Review & publish** for a selected live/hybrid lecture. It lists status/duration/segment count/errors, lets assigned staff preview Ready recordings, publish them to enrolled students, or unpublish them later.
- `src/features/courses/RecordingPlayerPage.tsx` adds authenticated HLS playback at `/recording/:recordingId`, using `hls.js` 1.7.5 where required and native HLS where supported.
- `src/features/courses/LearningPage.tsx` shows **Watch class recording** only when the database discovery function returns the latest Ready + Published recording for that lecture.
- All recordings begin with `visibility='draft'`. No recording is auto-published.

#### Backend, private storage and finalization
- Repository migration: `supabase/migrations/20261231200000_live_classroom_recordings.sql`.
- Supabase Development migration was successfully applied and registered as `20261230193224 / live_classroom_recordings` (the migration tool assigned the database version timestamp).
- Migration creates:
  - private Storage bucket `lecture-recordings` (public=false; 45 MiB per-object limit; HLS segments are separate objects);
  - `public.live_classroom_recordings` with egress ID, lecture/session scope, HLS paths, lifecycle status, visibility, duration/size/segment metrics and publish metadata;
  - staff-only RLS read policy using `private.can_manage_lecture_video`;
  - student-safe discovery RPC returning only latest ready/published recordings for active batch access and published/released live/hybrid content;
  - service-role-only egress webhook RPC that stores events idempotently and transitions Egress completion to `processing`.
- Recording format is room-composite HLS using LiveKit Egress `StartEgress`, default `grid` template, six-second segments and Supabase Storage S3-compatible output. The default LiveKit composite template includes camera and screen-share tracks.
- The `livekit-recording` Edge Function authenticates the user's Supabase bearer token itself, enforces admin/owner/assigned-teacher authorization, starts/stops Egress and handles publish/unpublish. Only Ready recordings may be published.
- The `livekit-webhook` Edge Function (participant webhook path preserved) now processes `egress_started`, `egress_updated`, `egress_ended`. On successful Egress end it downloads the HLS playlist and at least one media segment through service-role Storage; the recording becomes `ready` only if both exist. Otherwise it becomes `failed` with a recorded diagnostic. Numeric and symbolic Egress completion values are accepted.
- The `lecture-recording-playback` Edge Function authenticates users, permits staff preview of drafts, enforces published lecture + enrollment/access window + non-archived batch for student playback, and returns an HLS playlist whose media URIs are rewritten to short-lived signed URLs. Raw object paths are never public.
- The bucket remains private. The service-role key and S3 keys never enter browser code. Supabase Storage S3 access keys bypass Storage RLS and have broad bucket access; keep them only in server-side Edge Function Secrets.

#### Development rollout status
- New migration table/bucket/policy/RPC were verified in Supabase Development. Bucket `lecture-recordings` is confirmed private, file_size_limit 47,185,920 bytes, and the service-role webhook RPC grant is present.
- Edge Functions deployed in Supabase Development:
  - `livekit-token` **v9** (self-validates Supabase JWT; exposes `canManageRecording` and active recording state).
  - `livekit-webhook` **v8** (signed participant + Egress lifecycle events).
  - `livekit-recording` **v1** (start/stop/publish/unpublish).
  - `lecture-recording-playback` **v1** (private staff/student HLS playback).
  - All four use gateway `verify_jwt=false` only because they validate the bearer token themselves, or for the signed LiveKit webhook; authorization logic remains in the function.
- **Outstanding external requirement:** Supabase Storage S3 credentials have not yet been generated/added. Add four Development Edge Function Secrets:
  - `SUPABASE_S3_ACCESS_KEY_ID`
  - `SUPABASE_S3_SECRET_ACCESS_KEY`
  - `SUPABASE_S3_ENDPOINT` (copy exact endpoint from Supabase Storage → S3 Configuration)
  - `SUPABASE_S3_REGION` (copy exact region from that same dashboard panel)
- The current Supabase Development project region is `ap-northeast-2`, but prefer the exact S3 region shown in the dashboard. Endpoint generally follows `https://<project-ref>.storage.supabase.co/storage/v1/s3`; copy the project's exact displayed value.
- Existing LiveKit webhook destination is `https://wjsudutyvsssfhrdqvbr.supabase.co/functions/v1/livekit-webhook`. Ensure its LiveKit event subscription includes `egress_started`, `egress_updated`, `egress_ended` as well as participant/room events.
- Until those S3 secrets are present, `livekit-recording` deliberately returns HTTP 503 with setup guidance and does not create an Egress recording. No real Egress upload, playlist verification, staff preview, student playback or publication has yet been E2E tested.
- Vercel Preview creation for these latest frontend changes is blocked by the team's daily Free-plan API deployment limit (`api-deployments-free-per-day`, retryAfter 86400 seconds). The last READY Preview remains deployment `dpl_DRSbeEj9AsHZioKoCxio9oXvUuEm` at https://statistics-lover-ljnn36cek-statistics-lover.vercel.app, source commit `c550adcad40675bbb9f3c4424e0532e86c8d9e76`; it does **not** contain the new recording UI. Do not claim the latest recording UI is deployed.
- GitHub Quality run `52823437183` for the early recording implementation failed only at lint due synchronous setState in `RecordingPlayerPage`. That issue was fixed. Quality run `52824264872` for the later code/migration change was in progress at the time of the last check; verify its final result and run again if needed.
- PR #99 remains open/draft/unmerged. Its original PR body has stale setup text; update it with the recording feature and S3 credential prerequisite before review. Do not mark ready or merge without explicit user approval.

### Current next actions
1. Ask the owner to generate Supabase Storage S3 keys in **Development** and add the four `SUPABASE_S3_*` Edge Function Secrets. Never ask them to paste the raw values into chat.
2. Verify LiveKit webhook subscription includes all three Egress event types.
3. Wait for/check GitHub Quality on latest branch head; fix any remaining failure. Vercel Preview build cannot currently be created due the free daily deployment quota.
4. Once S3 secrets and a Preview are available, test a scheduled live lecture: assigned teacher joins, screen share, automatic Egress start, private HLS upload, Egress stop/end webhook, playlist+segment verification, Ready draft, staff preview, manual publish, enrolled-student playback, and unpublish denial.
5. Resume the separately deferred automatic attendance threshold/reconnect/manual-override acceptance only when owner returns to it; do not conflate successful Egress with attendance verification.
6. Keep PR #99 draft/open and Production untouched until the owner explicitly approves release.

---

## LATEST HANDOFF — RECORDING START RETRY FIX; END-TO-END TEST DEFERRED (2026-12-31 02:44 IST)

This is the newest status and supersedes earlier recording notes above wherever they conflict.

### Branch, PR and safety boundary
- Repository: `ashukla1707-beep/statistics-lover`.
- Active branch: `feature/integrated-live-classroom-attendance`.
- PR #99 remains **open, draft and unmerged**: https://github.com/ashukla1707-beep/statistics-lover/pull/99
- Production Vercel, Production Supabase and `main` have not been changed. Do not merge, mark ready or deploy Production without explicit owner approval.
- Latest code/documentation commits:
  - `6b2cb60bdaa4263fd829f5b3f95519128de260d8` — first recording-start retry implementation.
  - `70a7d6b7e9e31faa38066c8ccf3747bb5306237c` — removes unused retry variable that failed lint.
  - `3fa314c838c696a1d92182e329ebb62ef8d4313e` — documents retry behavior and test procedure.
- `PROJECT_CONTEXT.md` is being updated in this handoff. Verify branch head before any future edits.

### Root-cause finding and fix
- The recording start path in `src/features/courses/LiveClassroomPage.tsx` originally scheduled one browser timer and made one call to `startLiveClassroomRecording(lectureId)` at the scheduled lecture time.
- The backend intentionally responds with state `waiting` if the start request reaches it before the scheduled timestamp. The frontend previously treated that response as a terminal state and did not retry. This can leave a live lecture unrecorded when browser timer precision, tab scheduling or clock differences cause the request to arrive a little early.
- The frontend now:
  - schedules the first request slightly after the scheduled start;
  - rechecks the scheduled timestamp before invoking the backend;
  - retries when the backend returns `waiting`;
  - retries while the authorized staff member remains connected and before the scheduled end;
  - stops scheduling retries after room disconnect or lecture end;
  - displays waiting/starting/recording/failed state and an explanatory message.
- The unused variable introduced in the first patch was removed in commit `70a7d6b` after CI lint identified it.
- Documentation in `docs/INTEGRATED_LIVE_CLASSROOM.md` was updated to describe the retry behavior and the expected test.
- This is a client-side resilience fix. It does **not** prove automatic recording end-to-end, and it does not make recording start server-side if no authorized staff member remains connected. Do not describe the recording feature as fully fixed/verified until a new scheduled meeting confirms all backend and storage events.

### Quality verification
- GitHub Quality run **1055** (run ID `52840696937`) was for commit `6b2cb60`; it failed at lint because `attemptCount` was assigned but unused. Migration check, TypeScript and all 33 unit tests passed in that run; build was skipped after lint failure.
- GitHub Quality run **1057** (run ID `52840733988`) is for corrected commit `70a7d6b`. At last check:
  - migration check: passed;
  - TypeScript: passed;
  - SVG unit tests: passed (33 tests);
  - lint: passed;
  - build: in progress.
- GitHub Quality run **1059** (run ID `52840751001`) is for documentation commit `3fa314c`; it was in progress at last check.
- On resumption, check the final conclusions for runs 1057 and 1059. Do not infer a successful CI run while the build is pending.

### Vercel Preview quota
- Preview deployment for commit `6b2cb60` completed successfully:
  - Deployment ID: `dpl_CbVvGjC1rHzo6gj3ay5ZJwTRizt5`
  - State: **READY**
  - URL: https://statistics-lover-9hcrsnjcy-statistics-lover.vercel.app
  - Branch alias: https://statistics-lover-git-feature-integrated-4c4e1c-statistics-lover.vercel.app
  - Source commit: `6b2cb60bdaa4263fd829f5b3f95519128de260d8`.
- This deployment includes the initial retry implementation but **not** the follow-up unused-variable cleanup in `70a7d6b` or the documentation-only commit `3fa314c`.
- A manual deployment request for the corrected commit was rejected by Vercel with HTTP 402: `api-deployments-free-per-day`; Vercel reported the team's daily API deployment quota had been exceeded and a 24-hour retry period. No Vercel setting or billing plan was changed.
- Do not claim the final corrected code is deployed. When resuming, check whether Git integration has created a deployment for the later commit; otherwise wait until quota resets or ask the owner to resolve the Vercel quota requirement. Production remains untouched.

### Recording workflow — accepted design and prerequisites
- The current approved target is **one MP4 per live class**, created by LiveKit Egress and stored temporarily in private Cloudflare R2.
- Staff download the MP4, upload it manually to Google Drive, paste the Drive file URL into the existing lecture Watch recording field, and only then may staff delete the temporary R2 copy.
- No Google OAuth, Gmail integration or automatic Google Drive upload is wanted.
- Supabase Development R2 secrets were previously confirmed by the owner as configured: `R2_ENDPOINT`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`. Never request or expose secret values. Verify their presence indirectly through a controlled function invocation/logs if necessary.
- The private R2 bucket is `statistics-lover-recordings-temp`; public access is disabled. S3 region is `auto`.
- The current implementation described in the latest branch includes:
  - `livekit-recording`: authorized start/stop, signed staff download and guarded temporary deletion after a matching saved Google Drive Watch link;
  - `livekit-webhook`: signed webhook validation and Egress lifecycle handling; successful completion checks that the MP4 object exists and is non-empty before marking Ready;
  - staff MP4 download/delete controls in `DeliveryManagementPage.tsx`;
  - existing protected student Drive-link delivery path.
- The repository migrations for this design are:
  - `20261231200000_live_classroom_recordings.sql`
  - `20261231213000_live_classroom_recordings_r2_mp4.sql`
  - `20261231220000_allow_live_lecture_recording_links.sql`
- Previous legacy HLS implementation notes elsewhere in this file are historical and are not the target format for the current R2 MP4 workflow.
- Do not reapply migrations blindly. Inspect Development migration history and current schema before any database changes.

### Previous recording test — negative result
- Previous test lecture: `R2 MP4 Recording E2E Test`.
- Lecture ID: `3a49ef55-b3df-48ee-89ca-e4269254be4c`.
- Batch ID: `e85b1c01-db59-42d0-9c1e-aa3ed2d2f2ec`.
- Session ID: `185b7886-3eb1-4848-bf3c-b5274bdcf6e2`.
- Scheduled at `2026-12-30 20:55:00 UTC`; ended/finalized at `2026-12-30 21:05:00.209035 UTC`.
- Database check found no `live_classroom_recordings` row for the lecture and no matching `live_classroom_webhook_events` Egress events for the session.
- Therefore automatic recording was **not** evidenced in that test. Do not claim an MP4 was created or stored.
- Important diagnostic nuance: the frontend recording timer is initiated only after an authorized staff member joins. If the staff member leaves before scheduled start, cleanup cancels the timer. If staff joined early and stayed, the original single request could also have been answered `waiting` and then not retried; the latest code addresses the latter case.
- Earlier LiveKit media and participant webhook verification for the separate `Attendance test` remains valid but does not prove recording Egress.

### Second test lecture — created, now expired
- Title: `Live Classroom UI Test 2`.
- Lecture ID: `be4a92d2-f219-497c-bb26-d244ab8f12a9`.
- Batch ID: `e85b1c01-db59-42d0-9c1e-aa3ed2d2f2ec`.
- Session ID: `100a9e91-b857-42ab-9117-22667c12610b`.
- Room: `sl-be4a92d2f219497cbb26d244ab8f12a9`.
- Scheduled time was `2026-12-30 21:04:05.187654 UTC` (2026-12-31 02:34:05.187654 IST); the 10-minute lecture/session has since passed. Do not reuse this meeting for a new live test. Check current DB status before creating another test lecture.
- The earlier direct test URL was:
  `https://statistics-lover-git-feature-integrated-4c4e1c-statistics-lover.vercel.app/learn/e85b1c01-db59-42d0-9c1e-aa3ed2d2f2ec/live/be4a92d2-f219-497c-bb26-d244ab8f12a9`
  It points to a now-expired schedule and may also serve an older Preview commit.

### Screen sharing implementation
- Owner/Admin and assigned teacher screen-sharing controls and selectable/featured shared-screen presentation were added to `LiveClassroomPage.tsx` and its CSS in commits:
  - `771af186beedc08d3d0890a2d9c70c429e7d2de1`
  - `966073558a393f655dc2cb540879f0351ba26dc5`.
- Vercel deployment `dpl_FHtY3oGAp2teE7Dqs9hvR6rpLtyS` for `9660735` is READY. It includes the screen-share layout changes but not later recording retry changes.
- User previously confirmed Vercel media connectivity worked after the CSP/Permissions-Policy fix in commit `a5373223d9db4052a4a7a56f3605994ad0811e7d`. Keep that fix.
- Owner/Admin authorization path was inspected: `livekit-token` checks `admin`/ `owner` roles for staffAllowed and returns `canManageRecording`. The Owner role exists in Development. The Owner's actual visible share/record controls still require an authenticated UI test.

### Deferred work — resume later only when owner asks
1. Check Quality runs 1057 and 1059 to completion.
2. Check latest Preview deployment for commit `70a7d6b` or later. If missing, respect the Vercel daily deployment API quota; no Production deploy.
3. Inspect Supabase Development Edge Function logs for `livekit-recording` and `livekit-webhook` around the previous failed test to establish whether the start request was absent, rejected, or failed before Egress.
4. Confirm the current Development Edge Function versions and current source for `livekit-recording`, `livekit-webhook` and `livekit-token`; earlier handoff sections contain older version numbers and should not be treated as current without checking.
5. Create a fresh 10-minute Development test lecture only when ready to run a real test. Join as Owner/Admin and remain connected through scheduled start; keep an enrolled Student in the room to verify screen-share viewing. Confirm:
   - staff sees screen-share controls and can start/stop sharing;
   - student sees the share and can feature it alongside teacher video;
   - recording start request is accepted after scheduled start;
   - recording row and Egress ID exist;
   - `egress_started`, `egress_ended` (and any update) webhooks are persisted;
   - MP4 exists and is non-empty in private R2;
   - recording transitions to Ready and staff can obtain a signed download;
   - Drive link save is protected and R2 deletion remains blocked until the Drive link is saved.
6. Keep attendance acceptance separate. Owner explicitly deferred the 6-minute student threshold test; do not poll or ask them to reconnect until they resume it.
7. Update this file after verified outcomes, not assumptions.

## 2026-12-31 — premium classroom UI and playback controls

User requested a premium meeting-style UI before resuming Live Classroom acceptance testing. The user then asked for video quality, forward/backward controls and a playback timeline. Changes below are on the feature branch only; PR #99 remains draft/unmerged and Production must remain untouched.

### Live Classroom UI
- src/features/courses/LiveClassroomPage.tsx and src/styles/live-classroom.css were redesigned with a premium dark meeting stage, refined schedule card, responsive control dock and improved shared-screen selection.
- Existing working controls retained: microphone, camera, staff screen share start/stop, feature shared screen/show everyone, leave classroom.
- Added a local connection-quality indicator based on LiveKit participant connection quality and RoomEvent.ConnectionQualityChanged. This is a status indicator, not a manual live camera bitrate selector.
- Screen sharing remains staff-only under the existing canManageRecording permission gate.
- UI commits:
  - 8249c1d06d187bd00c633a596d27cdd98bc3adad — Live Classroom structure/control polish.
  - b84c8e7ca22b16d34aae6419611244d5e4c0d8f8 — premium Live Classroom CSS redesign.
  - 6b2f4a52d6fcafc6040702e6dfaf009b486bc25c — live connection-quality indicator.
  - b6b36dd1ae9b304001117ea9b341b7989487aedb — connection-quality styling.

### Private recording playback UI
- src/features/courses/RecordingPlayerPage.tsx now uses a custom player control surface while retaining the existing authenticated lecture-recording-playback HLS manifest request and private signed segment delivery.
- Implemented:
  - timeline seek/scrub with elapsed and total time;
  - 10-second backward and forward actions;
  - play/pause;
  - playback speed choices from 0.5× to 2×;
  - HLS quality selector with Auto and available manifest levels (for browsers using hls.js; native HLS browsers may expose Auto only);
  - local resume position saved per recording on the current device, with Resume or Start over choice;
  - fullscreen and Picture-in-Picture where browser APIs support them.
- No public playback URL or access policy was changed. Native video download controls are suppressed with controlsList="nodownload" as before.
- The saved recording schema/service currently does not supply chapter/bookmark metadata. Chapter markers and teacher-created bookmarks are NOT implemented; do not render fake chapters or claim they work.
- The playback quality selector controls HLS playback rendition only. The live classroom currently shows connection quality but does not expose a manual live camera resolution selector.
- Playback UI commits:
  - ed69d95184e424bd8e49948ddc1ac0c6bfa90bcb — advanced recording player controls.
  - c7d6b3de7dcbe21f1a577be05e94dff03ffe99df — playback control styling.
  - 82b809b9140c97745f8f60d8c5965f69598bbc82 — keep Auto quality selection state stable.

### Validation still required
- GitHub Quality workflow must complete on the latest branch head. Do not call this code tested until migration check, TypeScript, tests, lint and build pass.
- Verify the new Preview deployment corresponds to the latest commit before asking the user to review it.
- Browser test on HLS.js and native HLS paths: quality selector, seeking, ±10s, speed, resume, fullscreen and PiP.
- Test responsive control layout on desktop/mobile.
- Existing live screen share, MP4/R2 recording, Drive handoff and attendance acceptance tests remain pending. User has not yet resumed the real classroom tests.


### Follow-up validation note — 2026-12-31
- Vercel build for 6b2f4a5 initially failed because RecordingPlayerPage stage ref was typed as HTMLElement while the rendered element was a div. Fixed in a3df86919b010dcc9dd50c943ae7e709b0dcfae1; Vercel Preview deployment dpl_D2h9XEqLmJ7eaG5i4zTAQfoQTZxE is READY for that code.
- GitHub Quality run 1079 typecheck and 33 tests passed, but ESLint flagged synchronous resume-state initialization inside an effect. Fixed by reading the saved position in lazy useState initializers in 2a4135b795ec4736d2ccf2096aad9b4cc3c2aa5c.
- Quality run 1082 is pending/running for 2a4135b. The latest Preview deployment dpl_B2XZBAz6rgUxwpK3AVvhfofbKQRw is BUILDING for the same commit. Do not treat it as passed until complete.
- The READY preview at a3df869 includes the main playback features but predates the small lint cleanup commit 2a4135b. The next deployment should supersede it.


## LATEST HANDOFF — TEACHER-ONLY HIGH-QUALITY CLASS RECORDING (2026-12-31)

### Owner requirement
- The owner does not want a meeting-grid recording containing student tiles. The recording should show only the teacher teaching and the screen the teacher shares.
- The recording layout should use the shared screen as the dominant full-canvas content and the teacher camera as a small inset. When no screen is shared, the teacher camera fills the video.
- Capture the selected teacher's microphone and, only when the teacher explicitly approves it, the microphone of the student asking a question. Student cameras and all other student tracks must remain excluded from the recording.
- Screen text, formulae and diagrams must remain readable; do not stretch or upscale a low-resolution source.

### Implemented on PR #99 feature branch (not yet end-to-end retested)
- Added `src/features/courses/RecordingTemplatePage.tsx` and `src/styles/recording-template.css`, exposed at the public `/recording-template` route for LiveKit Egress custom RoomComposite rendering.
- The token endpoint now signs trusted participant metadata: `recordingRole=teacher` for authorized staff (assigned teachers/admin/owner/content manager) and `recordingRole=student` for enrolled students. This role is server-derived, not user-editable metadata.
- The template connects with `autoSubscribe: false`; it subscribes only to camera, microphone and screen-share tracks from the selected teacher/presenter, plus microphone tracks for students whose trusted `microphoneAllowed` metadata is true. It never subscribes to student cameras or screen-share tracks. Its audio output attaches the selected teacher's microphone and each explicitly approved student microphone.
- The template composes teacher screen share as the main image (contain/no crop) and teacher camera as a small lower-right inset. If the teacher is not sharing, the camera fills the recording stage.
- The classroom publisher requests 1920×1080/30fps screen capture, `contentHint: detail`, no screen-share audio and 8 Mbps screen-share encoding.
- Egress now uses custom template URL from the current trusted Statistics Lover Vercel origin, `teacher-lecture` layout, 1920×1080/30fps output, 8 Mbps video and 192 kbps audio. Only the known Statistics Lover Vercel app/deployment hosts are accepted for the template URL.
- The older two successful MP4s in Development predate this template and were created using the old grid layout. Do not imply those files were retroactively changed.

### Required acceptance test in a fresh Development class
1. Start a fresh Development live lecture with one assigned teacher and at least two students.
2. Join all participants, verify the classroom still shows normal student tiles during the live meeting, and start teacher screen sharing.
3. Confirm the resulting MP4 includes the teacher's shared screen as the main canvas, teacher camera as inset, and teacher microphone audio only. Confirm no student video or student audio is present.
4. Inspect actual MP4 metadata/dimensions and visually check readable text, formulas and diagrams at 1080p. Compare source screen quality with the resulting MP4; do not claim 4K or source-quality passthrough because this is a composed 1080p output.
5. Re-test a lecture with no screen sharing to confirm the teacher camera fills the recording.
6. Verify R2 ready/download, manual Drive upload/link save and guarded temporary deletion as before.

### Safety and rollout boundary
- PR #99 stays open, draft and unmerged. Do not change Production or merge without explicit owner approval.
- The branch changes have not yet completed GitHub Quality or a fresh custom-template Egress acceptance test. Existing old-layout MP4 rows only prove the previous MP4/R2 flow.
- LiveKit documents custom RoomComposite templates as the supported way to filter tracks/participants and gives a 1080p/30, 4500 kbps preset as standard. Our current branch uses custom 8 Mbps/30 encoding with 1080p output; actual perceived quality still depends on source capture and network. See LiveKit custom-template and Egress encoding docs.


## 2026-12-31 — focused student classroom view and teacher media controls

Owner requested these UI changes before the next real classroom test. They are implemented on PR #99 feature branch only:

- Student view renders the student's own camera tile plus teacher camera and teacher shared screen; other students' camera tiles are hidden from the student layout. Teacher view continues to show room participants.
- Student camera and microphone publishing are denied by default in the signed LiveKit token. Teacher/admin can grant or revoke camera and microphone independently for each connected, enrolled student. Student-side request controls send camera/microphone requests to the teacher. Approved student microphone audio remains eligible for the teacher-focused recording; student cameras remain excluded from recording.
- Revoke action mutes an already-published camera or microphone track and removes that source from the student's server-side LiveKit permission.
- Full-screen action is available in the meeting controls to students and staff.
- Teacher/admin gets a separate confirmed End class action. The server authorizes the assigned teacher/admin, stops active Egress, ends or cancels the session, deletes the LiveKit room to disconnect participants and prevent further joins. The existing scheduled finalizer completes attendance using the actual end time; attendance is not calculated client-side.
- New actions on the existing livekit-recording Edge Function: setStudentMedia and endSession. The former setStudentMicrophone action remains backward compatible.
- UI, server functions and docs are committed to feature/integrated-live-classroom-attendance. Head at the time of the first completed quality run: 53e27f4a67252a3335841a6a241eb79144fb0fb3; additional documentation commits followed.
- GitHub Quality run #1128 for that implementation head completed successfully: migration version check, TypeScript, unit tests, ESLint and build all passed.
- Matching Vercel Preview is READY for current PR head `5dcecdf24c37ef52a0e86f05099b9525bda5b5cc`: `https://statistics-lover-j8bsvzehh-statistics-lover.vercel.app` (deployment `dpl_AxzmbKWKHPbAsD4FJCfoLXPd4yid`).
- Supabase Development project `wjsudutyvsssfhrdqvbr` now has `livekit-recording` v6, `livekit-token` v12 and unchanged `livekit-webhook` v10. Both updated functions are ACTIVE and were read back to confirm `endSession`, `setStudentMedia`, and the default student camera/microphone publishing lock are in the deployed code.
- GitHub Quality #1140 passed for current branch head `5dcecdf24c37ef52a0e86f05099b9525bda5b5cc`: migration version check, TypeScript, SVG unit tests, ESLint and build all succeeded. The matching Vercel Preview is READY.
- No fresh live-class end-to-end test has been run with this deployment. Create a new Development test lecture when the owner is ready; the earlier 10-minute test lecture is expired. Because the existing test batch has other enrolled students, avoid finalizing a test session with non-participating students unless the owner accepts the resulting absent records.
- PR #99 remains draft and unmerged. Production is untouched.
- Follow-up hardening: student clients explicitly unsubscribe from other students' camera and screen-share publications while retaining approved student microphone subscriptions. An audio-only element plays approved student microphone audio without adding peer video tiles.
- The documented multi-participant acceptance checklist includes checking no peer camera/screen-share subscriptions, approved audio playback, full screen on mobile/desktop and teacher class termination.
- Quality #1128 completed successfully on the implementation before the final subscription optimization. A new quality run for the last subscription/CSS/documentation commits has not yet appeared in the Actions lookup; do not claim those final commits are already covered by #1128.

## 2026-12-31 — follow-up Live Classroom playback and mobile controls

- Owner supplied a 22.7-second Android portrait screen recording. It shows the teacher camera tile and teacher screen-share tile present in the layout but rendering initials/placeholders instead of media frames. The mobile control dock is visually oversized relative to the available viewport. This recording is diagnostic evidence of the symptoms; it does not prove which client/browser condition caused the media tracks not to render.
- Updated `src/features/courses/LiveClassroomPage.tsx` on `feature/integrated-live-classroom-attendance`:
  - Remote audio elements are explicitly unmuted, attached, and asked to play; a rejected play attempt sets the audio-recovery state.
  - Added an explicit, user-gesture-triggered **Enable audio & video** action that calls LiveKit `room.startAudio()` and `room.startVideo()`, and tracks audio/video playback-blocked events. This supplies a mobile browser recovery path for autoplay restrictions.
  - Room microphone capture defaults explicitly request WebRTC echo cancellation, noise suppression and automatic gain control. These are best-effort browser constraints; actual echo suppression remains device/browser dependent, and speaker-to-microphone feedback may still require headphones.
- Updated `src/styles/live-classroom.css`:
  - Removed `display:none` from the remote-audio element rule so attached audio remains in the media tree.
  - Reduced mobile control buttons from 42px minimum height / 0.73rem text to 35px / 0.67rem, with tighter padding and gaps.
- Implementation commits: `d52328b22797adf3be440e1c7b9b650147d033e5` (media playback/audio capture) and `d8898f0a3c7869f90f51661839aae7813923cd94` (mobile styling).
- GitHub Quality run #1172 (run ID `53009417953`) completed successfully: migration-version check, TypeScript, SVG unit tests, ESLint and production build all passed.
- Vercel has not produced a Preview for commit `d8898f0a3c7869f90f51661839aae7813923cd94`; the status check reports the deployment-rate-limit/upgrade gate. Do not reuse an older Preview URL to test these commits. No fresh end-to-end mobile classroom test has been performed with this code yet.
- These changes remain in PR #99, which is still draft and unmerged. Development backend functions remain as previously deployed; no Production code, configuration, database or deployment was changed.
## 2027-01-01 — Recording reliability investigation and follow-up (handoff-critical)

This is the latest active task. A new chat should read this section before making changes and continue from the exact branch/commit below.

### Scope and diagnosis
- Owner asked to fix recording. Investigated the Development recording lifecycle across src/features/courses/RecordingTemplatePage.tsx, supabase/functions/livekit-token/index.ts, supabase/functions/livekit-recording/index.ts, and livekit-webhook.
- The failed Development test session was observed ending in LiveKit Egress status EGRESS_ABORTED. Its scheduled lecture had two room-start/finish cycles, and LiveKit room lifecycle was a credible failure contributor.
- The token function did not explicitly create/configure the LiveKit room. LiveKit's default empty-room/departure timeout is 20 seconds; Egress does not itself keep an otherwise-empty room alive. The room could therefore close between participants or during recording/template lifecycle.
- The custom recording page previously waited for a teacher track subscription or delayed fallback before logging START_RECORDING. This could delay Egress readiness if no eligible teacher track was subscribed promptly. A custom LiveKit template must signal readiness/start using the expected START_RECORDING log marker.
- These are code-level mitigations based on the observed aborted Egress and lifecycle behaviour. A successful end-to-end MP4 has NOT yet been demonstrated after these changes. Do not describe recording as fully resolved until a new live test verifies it.

### Changes committed
Branch: feature/integrated-live-classroom-attendance
PR: #99, target develop, remains OPEN, DRAFT, UNMERGED.
Latest branch head at handoff: cc9536f8a6a25b856e7571c057b766c21d2acc9e.

1. supabase/functions/livekit-token/index.ts
   - Added ensureClassroomRoom(...), using the existing LiveKit API key/secret to call LiveKit RoomService CreateRoom.
   - Explicitly sets empty_timeout and departure_timeout to the remaining scheduled lecture duration plus 300 seconds, with a 300-second minimum.
   - Handles an already-existing room (HTTP 409 / already-exists) as non-fatal; other failures abort token issuance with a clear error.
   - Invoked before generating/returning the participant token.
   - Intended to keep the room available across short participant disconnect/reconnect gaps and the recording window.

2. src/features/courses/RecordingTemplatePage.tsx
   - Sends START_RECORDING immediately after the recording template successfully connects and reconciles subscriptions; the waiting-for-teacher layout is itself recordable.
   - Adds an 8-second readiness fallback for a slow room connection.
   - Cancels the fallback if the connection fails, and surfaces the connection error rather than falsely signalling readiness.
   - Keeps track subscription handling so eligible teacher tracks and approved student microphone tracks can be added when available.
   - Watchdog declaration order and lint were corrected in follow-up commits; latest file at branch head is authoritative.

### Commits and CI
- 526343d6ec14ef9a4f520f3b41f96735825f8f2e — fix: keep live classrooms alive through recording sessions (room retention + first template readiness change).
- d870d228366b333571da03962016b12fe622c014 — initial recording-template watchdog lint correction; Quality run #1185 failed.
- 4e3e4e486c7160598c79fb1c2e2796430919916c — follow-up lint correction; Quality run #1186 failed (the next declaration-order correction superseded it).
- ded9f931076042fedc09fd13aac1e2fbcda13393 — initialize watchdog after readiness callback; Quality run #1187 was still running when superseded.
- cc9536f8a6a25b856e7571c057b766c21d2acc9e — cancel watchdog on connection failure; latest branch head.
- GitHub Quality run #1188 (run ID 53024675648) for latest head cc9536f... completed SUCCESS. Confirmed steps: migration-version check, TypeScript, SVG unit tests (33 tests), ESLint, production build.

### Supabase Development state
Project ID: wjsudutyvsssfhrdqvbr.
- livekit-token v14 — ACTIVE; deployed after adding room retention.
- livekit-recording v10 — ACTIVE.
- livekit-webhook v10 — ACTIVE.
- Only Development was changed. Do not deploy to Production without explicit owner approval.
- Existing R2 private bucket/secrets and MP4 storage configuration are described earlier in this file and in docs/INTEGRATED_LIVE_CLASSROOM.md; do not expose secrets or change bucket policy casually.

### Vercel Preview blocker — important
- Existing available Preview https://statistics-lover-hvpgse0gt-statistics-lover.vercel.app is READY for commit 526343d6ec14ef9a4f520f3b41f96735825f8f2e. It contains the room-retention change but DOES NOT include the latest RecordingTemplatePage.tsx changes from cc9536f.... Do not use it as a complete test of the latest recording fix.
- Attempt to create a fresh Preview for cc9536f... was rejected by Vercel with HTTP 402 api-deployments-free-per-day: more than 100 deployments in 24 hours; retry after 86400 seconds / capacity reset. Do not repeatedly retry or alter billing/team settings. Owner may need to wait for quota reset or resolve Vercel plan/quota. No Production deployment was attempted.
- Once Vercel quota allows, create a Preview for exact commit cc9536f8a6a25b856e7571c057b766c21d2acc9e (or later latest branch head), verify READY and exact SHA before sharing URL.

### Exact next actions
1. Re-read latest branch files and PR #99 before editing; current head may have advanced.
2. When Vercel Preview capacity is restored, deploy/verify the latest branch head (at handoff cc9536f...) and share only the exact READY Preview URL with matching SHA.
3. Run a fresh Development test lecture/session with teacher and student on separate devices/browser contexts. Avoid reusing the old aborted session.
4. Verify:
   - Recording Egress starts once (not duplicate start attempts) and webhook receives egress_started.
   - Teacher camera + teacher screen-share are captured as intended; student camera remains excluded.
   - Student microphone is absent until teacher approval and student explicitly unmutes; approved audio is captured; revoke stops it.
   - Short participant disconnect/rejoin does not abort or prematurely end the room/recording.
   - At scheduled end or teacher End class, Egress stops cleanly and webhook receives egress_ended.
   - R2 HeadObject confirms a non-empty MP4; recording row transitions to ready; download/playback succeeds.
   - No duplicate Egress jobs, stale recording rows, or EGRESS_ABORTED status.
5. If it still fails, inspect Supabase Development Edge Function logs and LiveKit Egress events for the exact new session and correlate egress_started, egress_updated, egress_ended, room events, and R2 upload result. Do not guess from the previous session.
6. Update both PROJECT_CONTEXT.md and docs/INTEGRATED_LIVE_CLASSROOM.md after acceptance. Keep PR #99 draft/unmerged and Production untouched unless owner explicitly says otherwise.

### Handoff boundary
- Recording code changes are committed; CI passed; Development token function v14 is active.
- Fresh Preview for latest code is blocked by Vercel API deployment quota.
- Fresh end-to-end recording acceptance is pending. This is the next task, not a completed feature.
- Separate Live Classroom audio permission/playback acceptance described above also remains pending where noted in earlier sections.


## 2027-01-01 — Live classroom join button duration mismatch

- User reported that the student learning page showed **Join live classroom** for lecture `ad test 1`, but the classroom page returned `This lecture has no scheduled live classroom.`
- Development root cause was confirmed in the database: lecture `ac6daaf2-c537-427e-82e8-af3e67fc6048` was `live`/ `published`, scheduled for 2027-01-01 01:10 Asia/Kolkata, but had duration 5 minutes. The live-classroom migration intentionally allows session durations only from 10 to 360 minutes; the lecture-level constraint allows 1 to 1440 minutes. The `lectures_sync_live_classroom_session` trigger correctly skipped creating a session because 5 minutes is below its minimum. Meanwhile `LearningPage.tsx` displayed the built-in Join action for any positive duration, unlike `DeliveryManagementPage.tsx`, which already required at least 10 minutes.
- Immediate Development-only repair: updated this test lecture duration from 5 to 10 minutes, preserving its 01:10 start. Verified a `live_classroom_sessions` row was created with room `sl-ac6daaf2c537427e82e8af3e67fc6048`, join window already open, end time 01:20 Asia/Kolkata, status `open`. No Production data changed.
- Application fix: `src/features/courses/LearningPage.tsx` now shows its internal LiveKit Join action only when the lecture has a schedule and duration >= 10 minutes, matching the DB/session and Delivery Management rules. This commit is intended to prevent false built-in Join buttons for invalid short sessions. Keep PR #99 draft/unmerged; do not deploy Production.
- User should refresh the Development Preview and try **Join live classroom** for the repaired test lecture. Existing Vercel daily deployment quota blocker may still prevent a new Preview from latest branch head; do not share a Preview unless its READY deployment matches the latest commit.
- Further check: inspect the lecture editor's duration input/validation so administrators are warned before saving a live/hybrid lecture shorter than 10 minutes. Keep the minimum aligned with the DB rule unless product requirements explicitly change it.


---

## LATEST HANDOFF — BATCH LIFECYCLE IMPLEMENTED IN DEVELOPMENT; PR #97 DRAFT (2026-12-30)

This section supersedes the older "implementation pending" status above. Earlier owner policy remains authoritative.

### Branch and review
- Feature branch: `feature/batch-lifecycle-management`.
- Latest implementation commit at this handoff: `f01275b104fde4e7c2ffd032df17fdb1cb3eb4a1`.
- Draft PR #97 to `develop`: https://github.com/ashukla1707-beep/statistics-lover/pull/97
- PR is open, draft, mergeable, and **not merged**.
- Base `develop` at PR creation: `6eed36b2f4f7be96adb94fc4c716a78a74fd72ff`.
- GitHub Quality run #941 / run ID `52731062641` passed on the latest implementation commit: migration-version check, TypeScript typecheck, all 33 tests, ESLint, and Vite build.
- Earlier Quality run(s) failed only on an unused local `pending` counter in `academicAdminService.ts`; that was removed and latest run is green.

### Development database changes
Only Development Supabase project `wjsudutyvsssfhrdqvbr` has been changed. Production Supabase has not been modified.

Applied migrations in this work:
- `20261230100900_batch_lifecycle_archiving.sql`
- `20261230101500_batch_deletion_preview_and_atomic_purge.sql`
- `20261230102000_batch_delete_storage_and_inbox_cleanup.sql`
- `20261230102500_batch_delete_preserve_question_origins.sql`
- `20261230103000_batch_delete_detach_question_taxonomy_first.sql`
- `20261230104000_batch_delete_guard_cross_enrollment_refs.sql`
- `20261230105000_batch_delete_assignment_attachments.sql`
- `20261230106000_batch_delete_assignment_attachment_scope.sql`

Development archive scheduler is active:
- Cron job: `statistics-lover-archive-expired-batches`.
- Schedule: `30 18 * * *` GMT/UTC, equal to 00:00 Asia/Kolkata.
- Archive predicate: `ends_on < (now() at time zone 'Asia/Kolkata')::date`; batches stay active through their full stated end date.
- Student batch/subject access and teacher access reject archived batches; assignment and attendance RPCs use central batch access checks; a database trigger prevents inserting new attempts for archived batches. Archived batches are hidden from the student course list.
- The cron is active; current Dev checks had zero overdue batches pending.

### Permanent Admin deletion
- Added Admin/Owner-gated public RPCs `get_managed_batch_delete_preview` and `delete_managed_batch`, backed by private SECURITY DEFINER functions with explicit role checks.
- Admin UI shows dependency counts, blocker counts and an irreversible confirmation; it requires typing the exact batch title. Direct table deletion is no longer used.
- Transactional purge locks the batch, recomputes preview, blocks cross-batch enrollment/test/assignment/attendance/taxonomy and external-offer references, and deletes dependencies in order: attempts, commerce payment/receipt/order rows, tests, enrollments, assignments, announcements, learning resources, teacher assignments, offers, batch, then lecture/module/subject taxonomy.
- Announcement deletion removes its source-linked in-app notifications; notification outbox cascades through announcements.
- Private lecture-video objects and assignment-submission attachments are queued before metadata cascades. Admin/Owner storage cleanup removes queued objects and marks queue entries completed/failed for retry.
- Preview counts include sandbox orders and assignment attachments.
- Question Bank invariants: never delete question rows, options, answer keys, explanations, visuals or visual storage. All five origin labels are snapshotted, then only subject/module/lecture taxonomy IDs are detached **before** deleting the batch. Parent course and student profiles/accounts remain.
- Any unexpected references or blockers fail the transaction rather than partially deleting unrelated-batch data.
- No automatic purge/retention timer was added.

### Verification performed in Development
- Preview RPC was called against the existing `[SANDBOX] Razorpay ₹1 Payment Test` batch. It reported 1 test, 1 enrollment, 5 orders, 5 payments, 5 receipts, 5 sandbox-order rows and 30 reusable Question Bank questions. The batch was not deleted.
- Comprehensive synthetic end-to-end test called the same public deletion RPC as the Admin UI inside BEGIN/ROLLBACK. It checked batch content removal, Question Bank question/options/key/explanation and all five origin labels preserved, in-app notification removal, and queued assignment attachment + lecture-video paths. The transaction was rolled back; no synthetic rows persisted.
- A simulated non-admin student was denied the deletion preview.
- A simpler earlier rollback test also verified taxonomy removal and Question Bank preservation.
- Existing Razorpay sandbox batch and its live Development data remain intact.
- Supabase security advisor still reports existing unrelated findings on public commerce-config / Razorpay sandbox RPC exposure and Auth leaked-password protection; no new security finding was reported for the private batch deletion functions.

### Preview/deployment caveats
- Vercel manual deployment API returned HTTP 402 `api-deployments-free-per-day` (daily limit, retry after 24 hours). The newest Vercel Preview currently available for this branch is older commit `4455f4e88636b039e4fb3c34fec43fd2aa0b52d3`, so it does not contain the latest deletion UI and should not be used for final browser acceptance.
- GitHub's external Cloudflare Workers check on an earlier PR commit completed successfully and its detail URL identified the feature-branch preview path `production/previews/feature-batch-lifecycle-management`. This is a branch preview build, not an intentionally triggered Production release.
- Do not merge PR #97 or make a Production deployment until the owner separately approves. Next task: generate/obtain a current Preview once Vercel deployment limits permit, test the Admin deletion preview UI without deleting the existing real sandbox batch, then seek review/release approval.


### Development checkout test — free batch + no-gateway enrollment (2026-12-30)

- Razorpay's warning email confirms the feature-branch \`workers.dev\` domain is not registered for this merchant account. Do not try another paid transaction from that preview domain until the merchant registers the appropriate domain in Razorpay.
- The CORS allowlist for the Development Supabase \`razorpay-checkout\` Edge Function was updated and is active on version 24. JWT verification remains enabled. It permits the project's generated Vercel Preview hostnames and the project's \`*.hiddenlovewithstatistics.workers.dev\` hostnames; unknown origins receive no \`Access-Control-Allow-Origin\` response.
- Added \`20261230161856_free_batch_order_auto_enrollment.sql\`: zero-total commerce orders are finalized server-side as manual/no-payment-required orders, with a zero-value verified ledger record, receipt and enrollment created atomically.
- Updated the Store page to show **Enroll for free** and skip Razorpay for a zero-priced offer, even while paid checkout remains enabled. Student order history now labels the result as **Free enrollment**.
- Development-only test batch \`Batch Deletion 1\` (batch ID \`e9db0855-3859-4836-91f0-4d8ab38a302f\`) has list price ₹1.00 and sale price ₹0.00. Razorpay's global Development gate remains enabled for other paid offers.
- Two stale pending ₹1 Razorpay orders created during the failed browser attempts were cancelled; no corresponding \`commerce_payments\` rows existed. The synthetic DB test verified free-order fulfilment and then removed its test order, zero-value payment/receipt and enrollment. The student currently has no active enrollment for this batch, so the UI click-through test can be performed cleanly.
- Latest Vercel Preview is READY for feature branch commit \`cc2effb4b36a13ebeb9a947ab0cf9b30efe09a80\`: https://statistics-lover-6prwep631-statistics-lover.vercel.app
- The Quality workflow for the latest commit was still queued at handoff; do not call the latest CI green until that run completes.
- \`Batch Deletion 1\` ends on 2026-12-30 and will auto-archive after the end of that date (00:00 Asia/Kolkata on 2026-12-31). Test before that cutoff.
- PR #97 remains draft and unmerged. Production Supabase and Production deployment were not changed.


### Pre-archive free-enrollment browser acceptance — 2026-12-30 (latest handoff)

- The owner reports completing the student-side browser flow on the latest Vercel Preview: opened the test batch as a student, enrolled for free, uploaded the batch content, and opened the enrolled batch/content. Archive behavior is intentionally left for the midnight check.
- Independently verified in Development Supabase:
  - Test batch: **Batch Deletion 1**, ID \`e9db0855-3859-4836-91f0-4d8ab38a302f\`.
  - Batch remains \`active\` as of the latest pre-midnight query; \`ends_on = 2026-12-30\`.
  - Offer retains \`list_price_minor = 100\` (₹1.00) and has \`sale_price_minor = 0\` (₹0.00); offer remains active until batch archive.
  - Student free order \`SL-202612-0000053\` is \`paid\` at \`total_minor = 0\`, provider \`manual\` (no gateway).
  - Zero-value ledger entry is \`verified\`, event \`free-enrollment:<order-id>\`, amount ₹0.
  - Zero-value receipt \`SLR-202612-0000013\` exists, total ₹0.
  - Active enrollment exists for the student in this batch. The owner reports content was uploaded and opened successfully.
- Two earlier pending ₹1 Razorpay orders created during the failed paid-checkout attempts are cancelled. No corresponding captured Razorpay payment rows exist; do not retry paid checkout from the unregistered Preview origin.
- Razorpay's warning email explicitly says the feature-branch Cloudflare \`workers.dev\` domain is not registered with this merchant account. The CORS correction (Development Edge Function \`razorpay-checkout\` v24) remains in place, but that only fixes browser-origin handling; it does **not** register the merchant domain with Razorpay. Paid checkout from Preview remains blocked until the appropriate domain is registered/configured in Razorpay.
- Zero-value order support is in Development: migration \`20261230161856_free_batch_order_auto_enrollment\` makes zero-total orders finalize server-side in one transaction, creating the verified zero-value ledger row, receipt and enrollment; Store page shows **Enroll for free** and never launches Razorpay for a zero-priced offer. Student order history labels it **Free enrollment**.
- Current Vercel Preview for the current branch head \`8305fb436523f4add5ce6d90fe5e4c4dc6190631\` is READY:
  \`https://statistics-lover-5rn9e1duo-statistics-lover.vercel.app\`.
  The free-enrollment UI code is included; the deploy has been fetched and the StorePage JavaScript bundle was confirmed to contain **Enroll for free**, **Free enrollment**, and **No payment required**.
- GitHub Quality run \`52790929974\` for branch head \`8305fb4...\` was still queued at the time of this handoff. Do not mark the latest branch CI green until a completed successful run is confirmed. Earlier lifecycle implementation CI run \`52731485925\` passed on commit \`41db72a...\`.
- PR #97 remains **draft/open/unmerged**. Current head at handoff: \`8305fb436523f4add5ce6d90fe5e4c4dc6190631\`. Do not merge or deploy to Production without separate explicit approval.
- Production Supabase and Production deployment remain untouched.

#### Midnight archive acceptance — next task (not yet performed)

- Batch \`Batch Deletion 1\` is active through the full date \`2026-12-30\`. Automatic archive should run at **00:00 Asia/Kolkata on 2026-12-31** (cron \`30 18 * * *\` UTC) because the predicate is \`ends_on < (now() at time zone 'Asia/Kolkata')::date\`.
- After midnight, verify in Development:
  1. Cron job \`statistics-lover-archive-expired-batches\` ran successfully and batch status is archived.
  2. Batch disappears from student discovery/store/course lists.
  3. Student access to batch pages, uploaded content, lectures/resources and tests is denied, including direct links and new test/practice attempt creation.
  4. Admin can still see the archived batch and its historical records/content.
  5. The student's free enrollment/order/receipt/history remains stored as history, but archived-batch authorization blocks learning access.
  6. Reusable Question Bank questions, options, answer keys, explanations, visuals and origin metadata remain unaffected.
- Do not delete the batch during this check. Do not alter Production.
- Timing note to verify: the student's enrollment \`access_ends_at\` was stored as \`2026-12-31 00:00:00+00\` (05:30 IST), later than the 00:00 IST archive run. The archived-batch access guard must take precedence from midnight; explicitly test this. If any endpoint still grants student access between midnight and 05:30 IST, fix the timestamp calculation/authorization before closing the lifecycle feature.
- Once archive acceptance is complete, record the results here and then move to the next feature. Do not mark archive behavior accepted before the checks above pass.


### Batch auto-archive acceptance — verified 2026-12-31

- Owner reports the student can no longer access **Batch Deletion 1** after the scheduled archive.
- Development Supabase independently confirms:
  - Batch ID \`e9db0855-3859-4836-91f0-4d8ab38a302f\` status is now \`archived\`; \`ends_on = 2026-12-30\`.
  - Cron \`statistics-lover-archive-expired-batches\` remains active on \`30 18 * * *\` UTC (00:00 Asia/Kolkata).
  - Cron run on \`2026-12-30 18:30:00 UTC\` / **2026-12-31 00:00 IST** completed with status \`succeeded\`; run record shows one row updated. Batch \`updated_at\` matches that archive execution.
  - Simulated authenticated student check: \`private.has_batch_access(batch_id) = false\`; \`public.get_batch_learning_resources(batch_id)\` returns zero student-deliverable resources. Archived batch is excluded from the public/active student batch selection policy.
  - The existing enrollment/order/receipt history was not deleted. At archive time, enrollment \`access_ends_at\` was \`2026-12-31 00:00:00+00\` (05:30 IST), so the archived status guard—not merely an expired enrollment timestamp—blocks student access from 00:00 IST.
  - The batch, course, free order, verified ₹0 ledger row, ₹0 receipt and enrollment history remain stored.
  - Uploaded batch-level study material row \`BD1\` remains published in \`learning_resources\`, and its \`learning_resource_sources\` row retains the original Google Drive provider/reference. This is an external Drive source; there are no Supabase Storage objects tied to this batch. Student delivery RPC correctly hides it while archived.
  - Admin/Owner authorization remains available: simulating the active Owner identity and calling \`get_managed_batch_delete_preview(batch_id)\` returned the archived batch and dependency counts, including 1 learning resource, 1 learning-resource source, 1 enrollment, 3 orders, 1 payment-ledger row and 1 receipt; \`coursePreserved=true\`, \`questionBankPreserved=true\`, \`studentProfilesPreserved=true\`. No delete operation was performed.
- This test batch has no subjects, modules, lectures, assessment tests, assignments or announcements; the single uploaded batch-level resource is the \`BD1\` Google Drive study material.
- The automatic archive acceptance checks passed for the tested student, resource-delivery and Admin preview paths. No restoration or deletion was performed.
- Latest Quality workflow \`52793025546\` completed successfully for branch commit \`65e7ed4f3b6e8fd03695cf7a2509f4ddb32d1132\`.
- Latest Vercel Preview \`dpl_EH6BnTZSY2jPQtju7RvdC6aRnhSm\` is READY for the same commit: https://statistics-lover-rf65knzus-statistics-lover.vercel.app
- PR #97 remains draft, open and unmerged. Production Supabase and Production deployment remain untouched.

#### Batch Lifecycle Management next status

- Automatic end-of-day archival: **verified in Development**.
- Student access blocked after archive: **verified via user report and server-side access/resource RPC checks**.
- Admin preview access to archived batch: **verified**.
- Data retention for the test batch and uploaded Drive resource metadata: **verified**.
- Permanent deletion flow: previously synthetic-tested only; still requires separate UI acceptance with a disposable test batch before merge/release.
- Do not delete \`Batch Deletion 1\` during the archive acceptance; it is retained as the archived test record.


---

### Permanent deletion browser acceptance — Razorpay sandbox batch (2026-12-31)

- Owner completed the Admin UI permanent-deletion flow for **[SANDBOX] Razorpay ₹1 Payment Test** (batch ID `ad5d1c9f-d089-4808-b6be-fd65ca9ecdcf`) in Development and reported that it worked successfully.
- Pre-deletion Development verification:
  - Parent course: **[SANDBOX] Razorpay Payment Verification**.
  - Subject: **Shubhu 2**.
  - 30 reusable Question Bank questions were linked to the subject and all 30 already had the correct five-field origin snapshot for course/batch/subject (module/lecture were not populated).
  - 120 options; no separate answer-key rows for this question set (correct choices are represented on the options).
  - The batch had 1 assessment test, 1 enrollment, 5 orders, 5 payments, 5 receipts and 1 offer.
- Post-deletion verification in Development:
  - Batch row: 0; subjects: 0; tests: 0; enrollments: 0; assignments: 0; announcements: 0; learning resources: 0; offers: 0; orders: 0; associated payments: 0; associated receipts: 0.
  - All 30 Question Bank questions remain.
  - All 120 Question Bank options remain.
  - All 30 questions retain the original labels: course **[SANDBOX] Razorpay Payment Verification**, batch **[SANDBOX] Razorpay ₹1 Payment Test**, subject **Shubhu 2**.
  - All 30 questions have subject/module/lecture taxonomy links detached (NULL); no origin-label failures.
  - Parent course still exists (1 row). No question rows/options were deleted.
- This is successful end-to-end Admin UI deletion acceptance against a real Development sandbox batch, beyond the earlier synthetic transaction/rollback tests. The owner confirmed the UI flow completed successfully.
- Current feature branch commit at this handoff: `fac1129b098c64c04ca164533d81f72ee8089167`.
- GitHub Quality run `52913192677` completed successfully on `fac1129...`.
- Latest Vercel Preview for the same branch commit is READY: `https://statistics-lover-hygz1axn4-statistics-lover.vercel.app` (deployment `dpl_HkGQr9vRwYzPLTPweHYentM2GN6F`).
- Cloudflare Workers branch preview deployed commit `fac1129...`: `https://19ac854d-statistics-lover.hiddenlovewithstatistics.workers.dev`.
- PR #97 was merged into `develop` on 2026-12-31 (merge commit `6584eb360b94764ebc295451fec9f3fa859358d0`). Production Supabase and Production deployment have not been changed. Do not deploy to Production without separate explicit owner approval.
- Batch Lifecycle Management acceptance status: automatic archive verified; student access restriction verified; Admin permanent deletion UI verified; reusable Question Bank preservation and origin metadata verified. PR #97 is merged into `develop`; only a separately approved Production release remains.


---

### PR #97 merged into develop — 2026-12-31

- Owner explicitly requested merge after successful real-batch deletion acceptance.
- PR #97 was marked ready for review and merged into `develop` using a merge commit.
- Merge commit: `6584eb360b94764ebc295451fec9f3fa859358d0`.
- PR state: closed; merged: true. The `develop` branch head was verified at the merge commit immediately after merge.
- Quality workflow passed on PR head `8041c7e8be3b2d7b00c72b8337a8ddfc1a4f4ea8`; Vercel Preview for that head was READY.
- Development Supabase contains the applied migrations and verified automatic archive/permanent-delete acceptance. Production Supabase was not modified.
- No Production deployment was initiated by this assistant. Check any automatic `develop` deployment separately before proceeding.
- Next step: inspect post-merge `develop` build/deployment status and plan a Production release only after separate explicit approval.


---

## LATEST PROJECT REVIEW — POST-PR #97 / NEXT PRIORITY (2026-12-31)

This review supersedes earlier handoff statements that PR #97 was draft/unmerged or that post-merge deployment status still needed checking.

### Current verified repository state
- Canonical ongoing-development branch: `develop`.
- `develop` head at this review: `8499287e3b3d1ed5aabbd3aae5586c11268f9645` (documentation-only project-context commit after PR #97 merge).
- Production branch `main` head: `a432fb11eb5aa7145dc7cb3fc64defa8843ef667`.
- PR #97 (Batch Lifecycle Management) is closed and merged. Merge commit: `6584eb360b94764ebc295451fec9f3fa859358d0`.
- GitHub Quality completed successfully on both the PR merge commit (`52914774895`) and the latest `develop` documentation commit (`52914809635`).
- Vercel Preview for exact PR #97 merge commit is READY: `https://statistics-lover-gt5mytp2o-statistics-lover.vercel.app` (deployment `dpl_23kuy6nmkRq1CxeEEACdLL18qrTw`).
- Latest Vercel `develop` Preview is READY for `8499287...`: `https://statistics-lover-avd3qc1cu-statistics-lover.vercel.app` (deployment `dpl_9GgAYeiWHSn9CjGK7wCgoAou3XZa`).
- These are Preview deployments (`target=null`), not Production releases.

### Current main/develop divergence — freshly checked 2026-12-31
- GitHub compare `main...develop`: `develop` is 842 commits ahead; `main` is 51 commits ahead of `develop`; compare reports 222 changed paths.
- The inverse compare `develop...main` enumerates the 51 main-only commits. They span legacy/release-era web, Android startup/player behavior, logo/assets, student result/solution and topic-insight behavior, plus other cleanup. Do not blindly merge all 51 commits; group and inspect their actual diffs against current `develop`, since many may be superseded by newer implementations.
- Vercel latest deployment record with Production target and the aliases `statistics-lover.vercel.app` / `statistics-lover-statistics-lover.vercel.app` is deployment `dpl_BM1uqe8QyYVzZwUJ9s6Ncnr3wMAg`, source branch `feature/exam-platform-expansion`, commit `00a42910e7c8884ffa346e5c35a1c8c7307e231c`, state READY.
- A separate READY Production-target deployment for the current `main` head `a432fb1...` exists (`dpl_CkgXgdYc5imicppCZsqwEDhSwKXU`) but its alias is `statistics-lover-git-main-statistics-lover.vercel.app`, not the canonical `statistics-lover.vercel.app` alias.
- This production alias/source-branch arrangement must be explicitly reconciled during release review. Do not change aliases, deploy, or assume a `main` merge will automatically make the intended build live.
- No Production deployment or Production Supabase change was performed during this review.

### Next approved work — release-readiness reconciliation (audit first; no release authorization)
The owner-approved next task from the earlier release milestone remains the highest priority:
1. Inventory and review all 51 main-only commits against current `develop`. Group commits by behavior and inspect affected files; preserve required production-only fixes and Android/web behavior without reintroducing superseded implementations.
2. Reconcile the migration source-of-truth gap before creating any release PR:
   - Identify the actual migration runner and ordering rules for legacy `database/migrations` versus active `supabase/migrations`.
   - Compare source files to Development and Production migration ledgers separately.
   - Resolve historical duplicate prefixes only after mapping exact applied versions; never blindly rename/replay already-applied migrations.
   - Restore/locate authoritative SQL source for live student topic-insight functionality (earlier audit identified `0033_student_topic_insights_and_private_test_rank.sql`, `0034_student_assessment_section_topic_fallback.sql`, and a third live aggregation migration missing from the reviewed source trees).
   - Produce a canonical ordered migration manifest and validate a clean Development bootstrap path.
3. Review the candidate release's Supabase schema, RLS/Storage policies, functions, secrets/configuration and data compatibility.
4. Only after the reconciliation is complete, prepare a focused `develop` → `main` release PR, exact-head CI/Preview checks, release notes, migration plan and rollback plan.
5. Present the release candidate and blockers to the owner. **Do not merge the release PR, deploy to Production, modify Production Supabase, change Vercel aliases, or publish an APK without separate explicit approval.**

### Other open items — not the immediate next task
- Android Razorpay UPI end-to-end handoff remains unverified on the production domain and a physical Android device; use only an approved sandbox/test flow.
- Private lecture-video delivery in the `lecture-videos` bucket still needs real-video and physical-device acceptance; current Free-plan per-file guardrail is 45 MiB.
- A distinct full Study Material module (theory/notes/formulas/diagrams/solved examples with its own persistence, staff editor and student access) is still listed as a product gap; the existence of batch learning resources/Google Drive links is not proof this separate module is complete. Re-audit current `develop` code before scoping it.
- Deletion of the six Development tests and their 22 attempts remains explicitly deferred. Do not remove them or their answer/snapshot history without the owner's renewed scope and confirmation.
- Cloudflare Worker/Stream archive/upload branches remain deferred/reverted; Vercel is the active frontend host.


---

### Owner clarification — Production feature parity with develop (2026-12-31)

- Owner confirms that **all features currently present in Production are also represented in `develop`**.
- Treat `develop` as the canonical, more complete feature line; the 51 commits shown as main-only in GitHub's ancestry comparison are **not a list of missing Production features**. Commit ancestry divergence does not establish feature divergence.
- Do not bulk-merge `main` into `develop`, cherry-pick all 51 main-only commits, or reintroduce older implementations simply because those commits are absent from `develop` history.
- The purpose of any remaining `main` comparison is narrow release assurance only: check whether a main-only change contains a production configuration, schema/migration source, asset, Android/native integration, hotfix or behavior that is genuinely absent from current `develop`. If its behavior is already present or superseded by a newer implementation in `develop`, record it as covered/superseded and do not port the old commit.
- Preserve the established release workflow: prepare a reviewed `develop` → `main` release PR only after backend/migration source-of-truth checks. No Production deployment, Production Supabase mutation, alias change or APK publication without the owner's separate explicit approval.
- Highest-priority release-readiness work remains migration provenance/ordering and clean Development bootstrap validation, plus verifying the Vercel Production alias/deployment mapping. This is not permission to import the main-only commit list.
---

## LATEST PROJECT UPDATE — nested page scrolling fix merged (2027-01-01)

### Scroll issue — root cause and correction
- Owner reported that while scrolling the website, the page could intermittently appear stuck and require scrolling from the side.
- Code review located the likely cause in nested scroll containers using overscroll-behavior: contain. That setting prevents the browser from chaining a scroll gesture from an inner list to the document when the inner list reaches its scroll boundary.
- Corrected the scroll chaining in:
  - src/styles/responsive.css: shared record collections, test schedule list and analytics question table.
  - src/styles/content.css: Subject/Module item lists and Lecture list.
- These containers now use overscroll-behavior: auto, allowing normal page scrolling to resume at the inner list's top/bottom edge.
- Preserved each list's own overflow scrolling, defined max heights, compact three-row Subject/Module/Lecture presentation, scrollbar styling and touch scrolling. Menu/dialog scroll containment was not changed.
- This was a CSS-only fix; no page logic, data, database migrations or business behavior changed.

### Merge record
- PR #100: https://github.com/ashukla1707-beep/statistics-lover/pull/100
- Title: fix(scroll): restore page scroll chaining at nested list edges.
- Owner explicitly requested the merge on 2027-01-01.
- PR #100 was squash-merged into develop.
- Merge commit / verified develop HEAD: b4fa4c1b0ba76ffa59a19b961c2a8e2900f4a11b.
- PR head before squash: 28586e44f84ddd7dbdd3556f740ded81c7154964.
- Exactly two files changed: src/styles/responsive.css and src/styles/content.css (5 additions, 5 deletions in the PR).
- Verified main remains at a432fb11eb5aa7145dc7cb3fc64defa8843ef667; no Production branch update or release was performed.

### CI and deployment status for the merge commit
- GitHub Quality run 53119441502 completed with failure:
  - Supabase migration version check: PASS.
  - TypeScript typecheck: PASS.
  - SVG unit tests: PASS — 5 test files, 33 tests.
  - Lint: FAIL due to src/components/ui/AdminDialog.tsx line 24 (react-hooks/refs: onCloseRef.current = onClose accesses/updates a ref during render).
  - Build: skipped because the lint step failed.
- The lint failure is outside PR #100's two-file CSS diff. Do not describe Quality as green until the lint issue is corrected and a fresh full Quality run passes.
- GitHub's Cloudflare Workers Builds check for the merge commit completed successfully for a previews/develop build. This check does not change the approved hosting/release decision: Vercel remains the active frontend host; do not treat this as authorization to switch hosting or release to Production.
- Vercel's PR preview deployment was rejected by the daily deployment quota (api-deployments-free-per-day, more than 100 deployments; retry after the quota window). The Vercel status on the merge commit reports deployment rate-limited, not a source compilation failure.
- Latest verified READY Vercel develop deployment remains dpl_6LAWjZArWHZPMXQ5Zje1HAFQ2giq, built from the prior commit 983aa68ff727895e2c002d6c243f3ea1ba58568e. It does not contain the scroll fix. Do not claim the new behavior has been visually/browser-verified yet.

### Next verification steps
1. Correct the separate AdminDialog.tsx ref-during-render lint error in a focused change; rerun Quality and confirm typecheck, tests, lint and build all pass.
2. After Vercel's daily deployment quota permits a new Preview, verify page scrolling with pointer/wheel and touchpad gestures over both ordinary page areas and nested lists, including reaching each list's top and bottom edges.
3. Keep Production/main untouched unless the owner separately approves a release.


---

## PR #99 conflict resolution and merge — January 1, 2027

- Owner asked to resolve the divergence/conflicts preventing PR #99 from merging into `develop`.
- PR #99's feature branch was `feature/integrated-live-classroom-attendance`; before synchronization its head was `7d4ff7cc49e0a9a6cd4e099272ef261e45844869`.
- The common ancestor was `6eed36b2f4f7be96adb94fc4c716a78a74fd72ff`; `develop` had advanced to `0bb4d856e52ccd539138c86ff530069dfcae5989`.
- Only four paths had changed on both sides: `PROJECT_CONTEXT.md`, `src/App.tsx`, `src/features/admin/ContentManagementPage.tsx`, and `src/features/admin/ResourceManagementPage.tsx`.
- Resolved the source-file changes using a three-way comparison against the common ancestor:
  - `App.tsx` preserves the newer develop route/application changes and the integrated classroom + protected resource viewer routes.
  - `ContentManagementPage.tsx` preserves the develop AdminDialog/editor changes and the feature's new-lecture Hybrid / 60-minute defaults.
  - `ResourceManagementPage.tsx` preserves the develop AdminDialog/editor changes and the feature's opt-in Google Drive download checkbox.
  - `PROJECT_CONTEXT.md` preserves feature handoff notes and develop-side scroll/admin handoff updates.
- Synchronized feature branch commit: `ceaede0b55852976937b40ba4eda52e807fda434`. GitHub recalculated PR #99 as mergeable.
- Pre-merge Quality #1456 (run ID `53181842886`) PASSED migration-version validation, TypeScript, 33 tests, ESLint and production build.
- PR #99 was merged to `develop` on January 1, 2027. PR URL: https://github.com/ashukla1707-beep/statistics-lover/pull/99
- Verified merge commit and `develop` HEAD: `6da416eaacc5c88b8a7121e5f442f04db50d8c53`.
- Post-merge Quality #1458 (run ID `53182149825`) PASSED migration-version validation, TypeScript, 33 tests, ESLint and production build.
- Production branch, Production Supabase, and Production hosting were not changed by this merge. Development Edge Functions/migration deployments already recorded above remain Development-only.

### Phase 1 research update — Oracle Cloud Always Free streaming-proxy candidate (2027-01-02)

- User asked to investigate Oracle Cloud as an alternative to Cloudflare Workers for relaying private Google Drive lecture videos without additional monthly cost.
- Official Oracle Always Free documentation currently lists:
  - VM.Standard.A1.Flex: 1,500 OCPU-hours and 9,000 GB-hours per month, equivalent to 2 OCPUs and 12 GB RAM; available only in the tenancy home region.
  - Up to two VM.Standard.E2.1.Micro instances, each with 1/8 OCPU, 1 GB RAM and up to 50 Mbps internet bandwidth.
  - 200 GB total Block Volume in the home region.
  - 10 TB/month outbound data transfer included in Always Free.
  - Ampere A1 networking scales at 1 Gbps per OCPU (2 Gbps at the full 2-OCPU allowance).
  - India OCI commercial regions include Mumbai (ap-mumbai-1) and Hyderabad (ap-hyderabad-1); each listed with one availability domain. Since Always Free compute is home-region-only, the account's home region must be checked before design/provisioning.
  - Official references: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm ; https://docs.oracle.com/en-us/iaas/Content/Compute/References/computeshapes.htm ; https://docs.oracle.com/en-us/iaas/Content/General/Concepts/regions.htm ; https://www.oracle.com/in/cloud/public-cloud-regions/
- At the Jan 1 displayed Functions egress of about 5.435 GB, a simple 30-day extrapolation is about 163 GB/month. This is a rough scale estimate, not a forecast, and the existing service total is not all necessarily lecture-video traffic. The actual user-delivered bytes and peak concurrency remain unmeasured.
- Important reliability risk: Oracle may reclaim an Always Free compute instance if, over a 7-day period, all specified idle conditions apply: CPU 95th percentile <20%, network utilization <20%, and for Ampere A1, memory utilization <20%. A low-utilization streaming relay may be vulnerable; actual peaks and OCI's measured metrics need evaluation. Do not artificially burn CPU, network or memory just to avoid reclamation.
- Oracle Free Tier does not include an SLA; Always Free-only accounts are not eligible for Oracle Support after the trial-credit support period. Oracle documents possible temporary out-of-host-capacity errors for Always Free shapes. These limitations make a single free VM unsuitable as the only production playback path.
- Proposed Oracle architecture (investigation only; no resources created):
  1. Keep Google Drive as the only lecture-video storage and Supabase as the private source-link store and authorization authority.
  2. Browser continues requesting the existing same-origin Service Worker path using only the lecture UUID and student's normal access token.
  3. Service Worker forwards the request, including Range/If-Range, to a dedicated Oracle VM HTTPS endpoint. Browser never receives the Drive URL or file ID.
  4. Oracle backend calls a narrowly scoped server-to-server Supabase authorizer, which validates the user/session and invokes the existing get_authorized_drive_source logic, then returns the source identifier only to Oracle. Prefer a dedicated internal secret for this authorizer over storing the Supabase service-role key on the VM. Never expose internal secrets to browser code.
  5. Oracle fetches Google Drive bytes and streams them directly to the student with backpressure, forwarding 200/206/416, Range/If-Range and Content-Range semantics. Do not persist or cache video bytes on Oracle.
  6. Keep the existing Supabase proxy as a feature-flagged fallback until playback, authorization, revocation and egress tests pass. Keep classroom temporary-recording/R2 workflow untouched.
- Risks and required checks before any provisioning or production switch:
  - Confirm whether the owner already has an OCI tenancy and inspect its home region, tenancy limits and A1/E2 capacity; never ask for or accept OCI passwords, API keys or private SSH keys in chat.
  - Select only console resources explicitly marked Always Free; never upgrade to Pay As You Go if a strict zero-bill requirement is mandatory. Check the OCI cost estimator and console before creating public IP, compute, load balancer, storage or network resources.
  - Verify account registration/payment-card verification requirements, public IP treatment, region availability and free-tier restrictions for the actual tenancy.
  - Measure peak student concurrency, bitrate, 95th-percentile CPU/network/memory utilization, and expected outbound transfer. Test 50-Mbps E2.1.Micro viability versus A1 throughput and reclamation risk.
  - Use an HTTPS endpoint, least-privilege firewall rules (only 443 public; SSH restricted), server-side secrets, request rate/concurrency limits, bounded logging (never log auth tokens, Drive links/file IDs), no-store response headers and timely OS/runtime security updates.
  - Validate ARM64 runtime dependencies if using A1; Node.js/Deno service must use a supported ARM64 image. Use Caddy/Let's Encrypt or another no-cost TLS path only after checking its prerequisites.
  - Validate Google's Drive sharing/download/range behavior from the Oracle region. Handle upstream throttling/errors and abort upstream requests when students cancel/seek.
  - Run controlled tests: authorized/unauthorized playback, expired/revoked session, enrollment/content-release denial, browser/Android playback, Range/If-Range/206/416, pause/resume/seek, cancellation, multi-user concurrency, VM restart/recovery, Oracle metering and Supabase Functions egress.
- Current decision: Oracle Always Free is a plausible low-cost proof-of-concept candidate because its published 10-TB/month egress allowance is far above the rough Jan 1 workload estimate. It is NOT yet approved as production architecture because idle-instance reclamation, single-VM availability, missing SLA/support and actual throughput/concurrency have not been validated.
- No Oracle account, tenancy, compute instance, network, public IP, DNS record, secret, or deployment was created or modified during this research. No application code or Supabase function changed for this investigation.

### Oracle storage-capacity clarification — 2027-01-02

- Correct distinction: Oracle's **20 GB Always Free Object Storage allowance is storage capacity, not an inbound-transfer allowance**. Oracle's current pricing marks inbound internet data transfer as free. Oracle's Always Free networking allocation includes up to 10 TB/month outbound data transfer. Official sources: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm and https://www.oracle.com/cloud/price-list/ .
- If the existing 100 GB video library remains stored in Google Drive and Oracle only fetches it on demand as a proxy, the 100 GB does not consume Oracle Object Storage capacity. Google Drive -> Oracle is inbound transfer (free under OCI's network transfer pricing); Oracle -> students consumes outbound transfer (within the 10 TB/month Always Free allowance while under quota). The browser must never receive the Drive source URL.
- If 100 GB of videos is copied into Oracle Object Storage, that exceeds the 20 GB combined Always Free Object/Archive Storage quota after the free trial. Do not claim it is free.
- A different Always Free storage allowance exists: 200 GB total Block Volume storage, combined across boot volumes and attached block volumes, in the tenancy home region. A default VM boot volume consumes 50 GB, leaving up to 150 GB for an attached block volume. Official documentation explicitly permits one instance with a default 50 GB boot volume plus a 150 GB attached block volume. This could technically hold a 100 GB video library on a Linux filesystem, but it is **Block Volume mounted to a VM, not managed Object Storage**. The application would need to manage file storage, upload/download, permissions, backups and streaming itself. The 200 GB allowance includes boot volume capacity; do not count it as a separate 200 GB for media. Sources: same Always Free guide, Block Volume section.
- Thus two distinct Oracle options remain under consideration:
  A. Drive stays the source of truth; Oracle VM is a streaming relay only (zero media storage consumption, simplest migration, outbound transfer metered).
  B. Copy 100 GB into an Oracle-attached 150 GB Block Volume (possible within published total free block allowance for one default-size VM, but leaves limited headroom and introduces custom file-serving/storage administration; Object Storage is still limited to 20 GB).
- Do not choose between A/B or upload/copy any real lecture videos without the owner's explicit decision. Preserve the existing Drive-only decision until a separate storage migration is explicitly approved. Preserve current Supabase fallback and do not change the separate classroom R2 workflow.

### Phase 1 security clarification — Drive access must be private at the Google layer (2027-01-02)

- User raised whether Drive + Oracle streaming proxy could compromise security. Security must be evaluated at two separate layers: Statistics Lover student authorization and Google Drive file authorization.
- Code inspection finding: current `supabase/functions/lecture-recording-playback/index.ts` constructs unauthenticated Google Drive download requests to `drive.usercontent.google.com/download?id=...` and `drive.google.com/uc?export=download&id=...`; these fetches do not attach a Google OAuth Authorization header. This means the current route relies on Google Drive accepting the direct link download without a Google end-user session. If videos are shared as "Anyone with the link", hiding the URL in the app does not make the underlying Drive file private to the app; possession of a leaked link/file ID may be sufficient to access it.
- Mandatory security decision before an Oracle production cutover: verify the Drive sharing setting of the actual lecture files. Do not claim end-to-end Drive privacy while relying on public-link downloads.
- Preferred stronger Drive integration: Oracle fetches binary video content using the Google Drive API with a server-side Google OAuth credential or a dedicated Google service identity with access only to the designated recordings folder. The Google credential stays only in Oracle's server-side secret store; it is never returned to the browser or Supabase client. Use the least-privilege Google Drive scope compatible with the chosen authorization model, and assess Google OAuth verification/security-assessment requirements where applicable. Drive API supports files.get with alt=media for blob downloads and HTTP Range partial downloads. Official docs: https://developers.google.com/workspace/drive/api/guides/manage-downloads ; https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- Alternative only if owner accepts its risk: retain "Anyone with the link" Drive permissions but keep the link/file ID strictly server-side and treat it as a bearer secret. This is weaker than restricted Drive permissions and must be described honestly.
- Mandatory Oracle/Supabase proxy controls:
  - Browser sees only the Statistics Lover/Oracle proxy endpoint, lecture UUID and its own Supabase user access token. The user's own session token is expected to be accessible in their browser; it must never be logged. No Drive URL, Drive file ID, Google OAuth token, Oracle internal secret or Supabase secret/service-role key is sent to the browser.
  - Oracle must not trust a user ID supplied in the URL/body. It must validate the Supabase JWT (issuer, signature, expiry and audience) and call a narrowly scoped Supabase authorization function for every new GET/HEAD/Range request. The Supabase function must authenticate the user, run existing authorized-source/enrollment/content-release checks, and return the Drive file ID only to Oracle over HTTPS with a separate server-to-server secret. Keep the Supabase service-role key inside Supabase only; never place it in browser code or expose it as an Oracle client credential.
  - The internal Supabase authorizer must reject calls without the server-to-server secret, verify the actual user JWT with Supabase Auth/platform validation, use the trusted user ID only after verification, and return only the minimal source identifier. It must not return the original Drive URL to the browser.
  - Build upstream Google URLs only from the authorized file ID on the server; never accept an arbitrary upstream URL from a client (prevent SSRF). Do not forward Google redirect Location headers or Google-specific cookies/tokens to the browser. Sanitize response headers.
  - Use HTTPS only; private/no-store cache headers; no shared caching; avoid logging JWTs, Drive IDs/URLs, Google credentials, or proxy secrets. Apply rate limits/concurrency limits and bounded operational logs.
  - Oracle VM hardening: least-privilege account; non-root app process; key-only SSH; disable password/root SSH; patch OS/runtime; use OCI Network Security Groups (allow public HTTPS only; restrict SSH to an administrator IP or temporary access); keep secrets outside source control and rotate them. Follow Oracle Compute security guidance: https://docs.oracle.com/en-us/iaas/Content/Security/Reference/compute_security.htm ; https://docs.oracle.com/en-us/iaas/Content/Network/Concepts/securityrules.htm
  - Supabase secret keys/service-role credentials bypass RLS and must stay server-side: https://supabase.com/docs/guides/functions/secrets
- Known limitations to disclose: any authorized browser viewer can still record the screen or capture media bytes from their device; this architecture protects the origin URL and access control but is not DRM. Revocation can deny subsequent requests immediately; an already-running response may continue until closed unless an active cancellation/termination strategy is implemented.
- Acceptance tests for Phase 1 must include: unauthenticated request denied; authenticated but un-enrolled user denied; enrolled unreleased student denied; released enrolled student allowed; wrong/expired/revoked JWT denied; missing/incorrect internal proxy secret denied; attempt to supply arbitrary upstream URL denied; Drive URL/file ID/Google OAuth token/Supabase secrets absent from frontend network responses and proxy logs; Google Drive file remains inaccessible directly without server credentials when restricted mode is configured; range/seek and Android/browser playback still work; rate limiting and active response cancellation tested.
- This security clarification is a blocker for any production cutover. The existing Supabase proxy remains the fallback until the restricted Drive authorization model and Oracle proxy pass the full security/playback suite. No change is made to the separate classroom-recording/R2 workflow.

### Phase 1 implementation update — Oracle Drive proxy foundation (2027-01-02)

- User approved beginning the Drive + Oracle proxy implementation. The implementation is isolated on `fix/supabase-egress-optimization`; Production, `develop`, Supabase deployed functions/secrets, Vercel environment variables and Oracle resources remain unchanged.
- Added Oracle Node 22 streaming service under `oracle/drive-proxy/`:
  - `src/server.mjs` accepts only GET/HEAD/OPTIONS at a lecture UUID route; uses the current student's Supabase JWT to request authorization from a dedicated Supabase Edge Function; uses Google Drive API `files.get?alt=media` with a dedicated server-side, read-only Google service identity; streams the response with Node backpressure; forwards Range/If-Range and HTTP 200/206/416; aborts the upstream fetch when the browser disconnects; sets private/no-store response headers; allows only exact configured browser origins; limits concurrent streams; listens only on loopback for Caddy TLS termination.
  - `src/security.mjs` validates Drive file ID shape, supported Drive link extraction, one numeric byte range and exact HTTPS CORS origins. `test/security.node.mjs` has four focused unit tests.
  - Added `.env.example`, Caddy reverse-proxy example, hardened systemd unit and `README.md` with Google service-account folder sharing, OCI firewall, environment/secret, Supabase Edge deployment and preview-only rollout instructions.
- Added `supabase/functions/oracle-drive-authorize/index.ts`:
  - POST-only authorizer; Supabase JWT gateway verification remains enabled by default; validates the user with `auth.getUser`; requires a constant-time checked server-to-server secret; calls the existing server-only `get_authorized_drive_source` RPC; returns only the parsed Drive file ID to Oracle. Supabase service-role key remains inside Supabase and is not added to Oracle or the frontend.
  - Function is not deployed and secret is not configured. Deploy with normal JWT verification, never `--no-verify-jwt`.
- Integrated the existing `public/sw.js` / `learningService.ts` path behind optional `VITE_ORACLE_PLAYBACK_URL`:
  - Empty/unset variable leaves current Supabase playback unchanged.
  - When configured, lecture-video requests go to Oracle with the opaque lecture UUID, student's JWT and Range/If-Range only. Oracle network/CORS failures fall back to the existing protected Supabase path; Oracle HTTP authorization/server errors are returned as-is (no fallback bypass). Request cancellation is forwarded.
  - PDF/learning-resource playback remains on the existing Supabase path. Existing LiveKit classroom recordings/R2 paths are untouched.
  - Service Worker version/ping protocol bumped to 3 and static cache version to v20.
- Added the optional Vite type and `.env.example` setting. No secret is added to any `VITE_*` variable.
- Updated `.github/workflows/quality.yml` to run `npm test --prefix oracle/drive-proxy` in the repository quality job.
- Local unit-test result: four security-helper tests passed (supported Drive URL parsing; invalid URL/ID rejection; single byte-range validation; HTTPS origin whitelist validation). The Node proxy integration against real Supabase and Google Drive is not yet possible because no OCI server, Google service identity/folder grant, Supabase secret/function deployment or test user/source have been configured. Full repository TypeScript/lint/build and CI remain pending.
- Security blocker before any production cutover: configure and test a dedicated Google service account with Viewer access only to the lecture recordings folder, then ensure actual video files are not "Anyone with the link". The Google Drive API service identity and its key stay on Oracle only. Verify direct Drive access is denied without that identity.
- Remaining setup and test gates:
  1. Owner confirms/creates OCI tenancy and its home region; provision only explicitly Always Free VM/network resources after checking the Console's estimated charges.
  2. Create Google Cloud project/enable Drive API and a dedicated read-only service account; share only the recordings folder with that service-account email; store its key only as a root-owned secret on Oracle.
  3. Set a random 256-bit-or-stronger `ORACLE_PROXY_SHARED_SECRET` in the Supabase Edge Function secret and Oracle environment; deploy `oracle-drive-authorize` with JWT verification enabled.
  4. Deploy Oracle VM service behind HTTPS Caddy, with port 8080 bound to loopback and SSH restricted to an administrator IP.
  5. Set `VITE_ORACLE_PLAYBACK_URL` only in Vercel Preview initially; verify unauthenticated, un-enrolled, unreleased and revoked-user denial; verify no Drive URL/file ID/Google token/service-role key is exposed; test GET/HEAD/Range/If-Range/206/416, Android/browser playback, seeking, cancellation and concurrent students.
  6. Compare real Oracle egress and Supabase Functions egress with equivalent workloads. Keep existing Supabase route as fallback. Do not switch Production, remove Drive link sharing, merge to develop, or deploy production until the owner approves and the full suite passes.
- Latest code work is a preparation/preview foundation only, not a verified live streaming service. No cloud resources have been created; no Google or Oracle credentials exist in the repository.

### Phase 1 cutover safeguards — private Drive folder and fail-closed behavior (2027-01-02)

- Added `VITE_ORACLE_SUPABASE_FALLBACK` as an explicit transition switch. It defaults to `true` while existing Drive link permissions still allow the legacy Supabase relay to work. Once the lecture-video files/folder are restricted to the Oracle service identity, set it to `false`. With fallback disabled, an Oracle network/CORS outage returns a controlled 502 and does not silently stream media bytes through Supabase. Unset `VITE_ORACLE_PLAYBACK_URL` still keeps the current Supabase route unchanged, independent of this flag.
- Google Drive service identity must be shared only with a dedicated folder containing lecture videos only (or individual lecture video files). Do not share a general study-material folder if it also contains PDFs/resources, and do not change those unrelated files' sharing permissions as part of this work. Resource/PDF delivery remains on the existing Supabase route.
- Updated the Oracle deployment guide and root `.env.example` with the private-folder and fail-closed cutover sequence.
- Added `node --check ../../public/sw.js` to the Oracle proxy test script so the browser Service Worker is syntax-checked in CI along with the Node proxy and four security helper tests.
- The draft PR's GitHub Actions run `53252393469` at commit `0d1bd24c8360747d81d786bc638dd40178fe5273` PASSED the Node proxy syntax/security tests, Deno typecheck for `oracle-drive-authorize`, migration check, root TypeScript, SVG tests, lint and build. The later run with the explicit fallback switch and Service Worker syntax test was still running at the latest status check; update this section with its final result before marking the code phase validated.

### OCI public IPv4 cost gate clarification — 2027-01-02

- Before provisioning a public Oracle playback endpoint, check the complete estimate in the actual tenancy Console. Oracle's current Always Free list explicitly states that the E2.1.Micro includes one public IP address, but does not make the same explicit public-IP inclusion statement for A1. It also says assigning a public IPv4 to compute is optional. Do not infer that an A1 public IPv4 is free merely because the A1 compute shape is Always Free.
- The owner requires a genuinely zero-additional-cost deployment. Create no OCI VM/network/IP/DNS resource until the full intended configuration is visibly marked Always Free / $0 in the tenancy Console. If A1 public IPv4 or any dependency is chargeable, stop and reassess instead of proceeding or upgrading the tenancy. E2.1.Micro explicitly includes a public IP but has only 1 GB RAM and up to 50 Mbps internet bandwidth; test it for concurrency before considering it.
- Official Oracle reference checked 2027-01-02: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
- The Oracle proxy README now includes this hard cost gate. No resources were created while researching this distinction.
- Latest complete GitHub quality workflow at commit `c1751458ad902cf6aa9df24fba7ea59eea4b6ccb` (run ID `53252769413`) PASSED: proxy + Service Worker syntax/security tests, Supabase authorizer Deno typecheck, migration check, root TypeScript, unit tests, lint and build.
- Latest subsequent README-only update adds the public IPv4 cost gate. Its CI may still be in progress; check the newest PR run before finalizing any further code validation.

### Oracle account onboarding blocker — 2027-01-02

- Owner confirmed no Oracle Cloud account/tenancy currently exists. Oracle VM deployment, Google-to-Oracle proxy integration tests and any OCI provisioning are blocked until the owner creates their own OCI Free Tier account.
- Recommended signup route: https://signup.oraclecloud.com (Oracle India Free Tier FAQ also links to signup). During signup, select India as country and use accurate owner-controlled contact details, verify email/phone, then choose a home region carefully. Current official OCI region list confirms India South (Hyderabad, `ap-hyderabad-1`) and India West (Mumbai, `ap-mumbai-1`) are live.
- Home region is immutable after tenancy creation and Always Free compute must be provisioned in the home region. Recommended first choice for the owner is Hyderabad; Mumbai is the alternative only if Hyderabad is unavailable/not offered or another owner constraint favors Mumbai. Do not complete the irreversible home-region selection without checking the displayed choices carefully.
- Oracle's India Free Tier FAQ says one Free Trial/Always Free account per person is permitted, accurate/valid details are required, and accounts idle for 30 days or more may be considered abandoned. Do not attempt multiple accounts or inaccurate signup details.
- Oracle requires a supported credit card or debit card that functions as a credit card (major card network, no PIN). PIN debit, prepaid and virtual/single-use cards are not accepted per the India FAQ. A temporary authorization hold may appear; Oracle says these holds are typically removed by the bank within 3–5 days and do not constitute an actual cloud-service charge.
- Free Tier has a time-limited US$300 / 30-day trial promotion for eligible accounts plus separate Always Free resources that do not expire. For the zero-cost project objective, do not intentionally create trial-credit/paid-tier resources and do not upgrade to Pay As You Go. After signup, provision nothing until the actual Console's complete estimated cost shows the VM and every required network/public-IP resource as Always Free / $0.
- Owner must create the account directly. Never request or store their Oracle password, OTP, full card details, private SSH key or API credentials in chat. Once signup is complete, only report the home region and optionally share a screenshot with sensitive data hidden; do not send credentials.
- Official sources checked 2027-01-02:
  - Signup steps and immutable home-region warning: https://docs.oracle.com/en-us/iaas/Content/GSG/Tasks/signingup_topic-Sign_Up_for_Free_Oracle_Cloud_Promotion.htm
  - India Free Tier eligibility, payment method and temporary hold FAQ: https://www.oracle.com/in/cloud/free/faq/
  - Always Free compute home-region requirement and resource limits: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm
  - Live India region list: https://www.oracle.com/in/cloud/public-cloud-regions/
- No OCI account, tenancy, VM, VCN, public IP, DNS, Google service account, Google Drive folder permission, Supabase Edge secret/function or Vercel environment configuration has been created/changed.


### Final Phase 1 architecture decision — Cloudflare Workers + Google Drive (2027-01-02)

**This is the current owner-approved architecture decision and supersedes the earlier Oracle VM proxy proposal and Oracle account-onboarding steps above.** The Oracle research remains historical context only; do not proceed with OCI signup or provisioning for this video-proxy work.

- **Google Drive remains the source of truth and storage for lecture videos.** No bulk video migration or copying to R2, Supabase Storage, Oracle storage, or another object store is planned.
- **Cloudflare Workers replaces the Oracle VM as the protected streaming proxy.** The Worker fetches private Google Drive video bytes and streams them to students. Cloudflare R2 is not required for this architecture.
- **Supabase remains the authorization authority and source-link database.** The Worker calls the dedicated `cloudflare-drive-authorize` Edge Function for each GET/HEAD playback request. The Edge Function verifies the student's Supabase session and invokes the existing service-role-only `get_authorized_drive_source` RPC. Only the opaque Drive file ID is returned to the Worker over HTTPS.
- The browser keeps using the existing same-origin Service Worker URL with an opaque lecture UUID. The browser receives no Drive URL/file ID, Google service-account private key, Google OAuth access token, Cloudflare/Supabase shared secret, or Supabase service-role key.
- Cloudflare Worker obtains a short-lived Google OAuth access token using a dedicated read-only service identity with the `drive.readonly` scope. The Worker relays byte ranges and media response headers and returns the Google response stream directly, without buffering the video.
- The intended cost objective is to start on Cloudflare Workers Free. Cloudflare does not charge Workers egress by GB, but the Free plan still has request and CPU quotas; Google Drive API quotas/rate limits also remain. Do not describe this as unlimited request volume or a guarantee of zero total operating cost without checking actual usage and Google account conditions.
- Keep PDFs and ordinary learning resources on their existing Supabase delivery path. Share the dedicated Cloudflare Google service identity only to a video-only Drive folder or individual video files; do not give it access to PDF/resource folders. The separate LiveKit classroom-recording/R2 workflow is not changed.
- Existing client code uses `VITE_CLOUDFLARE_PLAYBACK_URL` and `VITE_CLOUDFLARE_SUPABASE_FALLBACK`. Keep the Worker endpoint unset in Production until Preview checks pass. Keep fallback on only while the Drive video links still work with the existing Supabase route. Once Drive videos are restricted to the service identity, set fallback false so proxy failures fail closed; do not change PDF permissions.
- New Cloudflare implementation on `fix/supabase-egress-optimization`:
  - Worker source: `cloudflare/drive-proxy/src/index.mjs` and input/range/origin validation helpers in `src/security.mjs`.
  - Wrangler configuration template and deployment/security guide: `cloudflare/drive-proxy/wrangler.toml` and `README.md`.
  - New Supabase authorizer: `supabase/functions/cloudflare-drive-authorize/index.ts`; normal platform JWT verification must remain enabled at deployment.
  - Service Worker routes lecture video requests to Cloudflare when configured, upgrades its cache namespace/protocol, preserves Range/If-Range, and retains explicit fallback behavior. Learning resources continue on existing Supabase route.
  - CI was changed to test the Cloudflare Worker and type-check the Cloudflare authorizer. The earlier Oracle Node service, systemd/Caddy/VM instructions and Oracle authorizer were removed from this branch.
- Required setup remains pending: create/configure the Cloudflare account/Worker, Google Cloud project + Drive API + dedicated service identity, shared secret in Cloudflare and Supabase Edge Function secrets, and Vercel Preview endpoint. Never share the private key, shared secret, passwords, OTPs, or session tokens in chat.
- Required Preview acceptance tests: Worker origin allowlist and CORS; no token/secret/file-ID leakage; no-session/expired-session/non-enrolled/unreleased lecture denied; enrolled+released lecture allowed; private video-only Drive access works; HEAD, initial playback, Range/If-Range/206/416, forward/backward seek, pause/resume, cancellation, Android/browser playback, concurrent streams, upstream errors and Google rate limits verified. Validate CPU/request limits under realistic traffic.
- **Deployment state:** PR #108 remains a draft against `develop`; it is not merged. No Cloudflare account, Worker, route/domain, Cloudflare secret, Google service-account credential, Google Drive permission, Supabase Edge secret/deployment, Vercel environment variable, Production branch or Production service has been changed. Oracle signup was not completed and no OCI resources exist.
- Do not merge or enable the Production endpoint just because static/unit CI passes. First finish Preview deployment and the playback/security/concurrency checks, then request owner approval for the Production cutover.
