# Statistics Lover — Oracle Google Drive playback proxy

This service is an optional, server-side streaming proxy for **lecture videos only**. It does not store video files. Google Drive remains the source of truth, Supabase remains the authorization authority, and the existing Supabase playback route remains the fallback while this integration is validated.

## Request path

1. The student's video element requests the existing same-origin Service Worker route with an opaque lecture UUID.
2. When `VITE_ORACLE_PLAYBACK_URL` is configured, the Service Worker sends only the UUID, the student's normal Supabase access token, and any `Range` / `If-Range` headers to Oracle.
3. Oracle calls the Supabase Edge Function `oracle-drive-authorize` over HTTPS. It supplies the user token plus a separate 256-bit-or-stronger server-to-server secret.
4. The Edge Function verifies the user with Supabase Auth and calls the existing server-only `get_authorized_drive_source` RPC. It returns only a Drive file ID to Oracle.
5. Oracle authenticates to Google Drive using a dedicated read-only service identity, then streams `files.get?alt=media` to the browser. Drive source URLs, file IDs and Google credentials are never returned to the browser.
6. Range requests, 200/206/416 response statuses and relevant media headers are relayed. If the Oracle endpoint is unreachable at the network/CORS layer during rollout, the Service Worker keeps the existing Supabase route available. HTTP error responses from Oracle are not silently bypassed.

PDF/resource playback and the separate LiveKit classroom-recording/R2 workflow are not routed through this service.

## Required configuration

### 1. Google Drive identity and private folder

1. Create or use a Google Cloud project and enable the Google Drive API.
2. Create a dedicated service account used only by Statistics Lover lecture playback.
3. Use a **dedicated Google Drive folder containing lecture videos only**. Do not share a general study-material folder if it also contains PDFs or other learning resources, because those still use the existing Supabase resource route.
4. Share only that lecture-video folder (or only the specific lecture video files) with the service account's email address, granting Viewer access.
5. Keep the service account out of unrelated folders and files. Do not enable domain-wide delegation.
6. Verify that a test video in that folder can be downloaded through the Drive API by the service account.
7. Only after the Oracle preview route has passed the private-file tests, remove any "Anyone with the link" permission from the lecture-video folder/files so Google Drive itself enforces private access. Do not change sharing for unrelated PDFs or learning resources. The original file IDs and links stored in Supabase do not need to change. At the same cutover, set `VITE_ORACLE_SUPABASE_FALLBACK=false` in Preview (and later Production). The old Supabase downloader does not use Google OAuth, so it cannot fetch files after their Drive link permission is removed. With fallback disabled, an Oracle outage returns a safe 502 instead of sending the media request back through the legacy proxy.

The proxy uses the read-only scope `https://www.googleapis.com/auth/drive.readonly`. The service account can access only files Google Drive grants to that identity. Google Drive's API supports `files.get` with `alt=media` for binary files and a `Range` header for partial downloads.

Google recommends avoiding user-managed service-account keys where a supported federation mechanism is available. This Oracle VM setup currently supports a service-account JSON key as the simplest credential path; treat it like a password. Do not paste it into chat, commit it, put it in browser variables, or store it in the repository. Store it only in the root-owned Oracle environment file with restrictive permissions, rotate it if exposed, and consider Workload Identity Federation in a later hardening pass.

### 2. Supabase authorization function

Deploy `supabase/functions/oracle-drive-authorize/index.ts` with normal JWT verification enabled (the Supabase CLI default). Do **not** deploy this function with `--no-verify-jwt`.

Generate one random secret locally on a trusted terminal (do not paste it into chat or commit it):\n\n```sh\nopenssl rand -hex 32\n```\n\nConfigure the same value as `ORACLE_PROXY_SHARED_SECRET` in:
- Supabase Edge Function secrets.
- The Oracle proxy's server-side environment file.

The Supabase function also uses the existing `SUPABASE_URL`, `SUPABASE_ANON_KEY` (or publishable-key equivalent), and `SUPABASE_SERVICE_ROLE_KEY` function environment. The service-role key stays in Supabase; it is not configured on Oracle.

Example deployment commands (run in the project environment, not in browser code):

```sh
supabase secrets set ORACLE_PROXY_SHARED_SECRET='<same-long-random-secret>'
supabase functions deploy oracle-drive-authorize
```

Do not put the secret in a `VITE_*` variable.

### 3. Oracle VM

Before creating anything, confirm the tenancy home region, Always Free eligibility, A1 capacity, public IP/network costs, and the console's Always Free labels. Do not upgrade the tenancy or create a resource that is not explicitly Always Free for a strict zero-bill target.

**Public IPv4 cost gate:** Oracle's current Always Free list explicitly says the E2.1.Micro includes one public IP, but it does not make the same explicit public-IP inclusion statement for A1. Oracle also says that public IPv4 assignment is optional for compute. Do not assume an A1 public IPv4 is free just because the A1 compute shape is Always Free. In the actual tenancy Console, review the estimated monthly cost for the complete configuration (A1 VM, boot volume, VCN/networking, public IPv4 and any other attached resource) before clicking Create. Proceed only if the Console shows the full required configuration as Always Free / $0. If A1 public IPv4 is chargeable, stop and reassess; E2.1.Micro explicitly includes a public IP but is limited to 50 Mbps and 1 GB RAM, so test performance before relying on it. Official reference: https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm.

Recommended initial shape: the available Always Free A1 allocation, but start small and measure actual streaming concurrency. Oracle can reclaim idle Always Free compute instances; this is a proof-of-concept/controlled rollout until uptime and reclamation risks are accepted.

1. Create a Linux VM in the tenancy home region.
2. Use an OCI Network Security Group: allow inbound TCP 443 from the internet; allow TCP 80 only if required for ACME HTTP validation; restrict SSH (TCP 22) to the administrator's current IP. Do not expose port 8080 publicly.
3. Point a dedicated HTTPS hostname at the VM's public IP.
4. Install a supported Node.js 22 runtime and Caddy.
5. Copy this folder to `/opt/statistics-lover/drive-proxy` and run `npm ci --omit=dev` after creating the lockfile on a trusted build machine, or `npm install --omit=dev` for the initial proof of concept.
6. Create a dedicated OS account named `statistics-lover`, not root.
7. Create `/etc/statistics-lover/drive-proxy.env` using `.env.example` as a template. Set file owner to root and permissions to `0600`.
8. Put the Base64-encoded service-account JSON in `GOOGLE_SERVICE_ACCOUNT_JSON_BASE64`. Example encoding command on a trusted machine: `base64 -w0 service-account.json`. Never commit or share the resulting value.
9. Set `ALLOWED_ORIGINS` to the exact Statistics Lover website origin(s), without paths or trailing slash.
10. Install `Caddyfile.example` as the Caddy site config after replacing the example hostname. Caddy terminates TLS and proxies privately to `127.0.0.1:8080`.
11. Install `statistics-lover-drive-proxy.service` as a systemd unit, then enable and start it. Keep logs in the system journal; do not log tokens, Drive IDs/URLs or secret values.

The server listens only on loopback. Do not publish port 8080 in OCI security lists or network security groups.

### 4. Enable Oracle for a preview build only

Set the Vercel **Preview** environment variable:

```text
VITE_ORACLE_PLAYBACK_URL=https://YOUR_ORACLE_PROXY_HOSTNAME
```

Keep the Production environment variable unset until every acceptance test passes. If the variable is empty, the application continues using the existing Supabase proxy. Changing this variable requires a new frontend build/deployment.

The Oracle hostname is public configuration, not a credential. No Oracle secret or Google credential belongs in any `VITE_*` variable. `VITE_ORACLE_SUPABASE_FALLBACK` defaults to true during the transition while the old Drive link permission still exists. Once the Drive folder/files are made private to the Oracle service identity, set it to `false` to fail closed if Oracle is unreachable.

## Local validation

From this directory:

```sh
npm install
npm test
```

Health endpoint:

```sh
curl --fail https://YOUR_ORACLE_PROXY_HOSTNAME/healthz
```

Expected response: `{"status":"ok"}`. This health endpoint does not expose configuration or credentials.

## Acceptance and security checks

- Anonymous request is rejected.
- A valid Supabase user who is not enrolled, has expired access, or is not yet allowed to view the released lecture is rejected by the existing authorization RPC.
- A valid enrolled/released student can play the video.
- A Drive file is private at Google Drive level and can be fetched only by the dedicated read-only service account.
- Drive URL, Drive file ID, Google OAuth token, service-account JSON, Oracle shared secret and Supabase service-role key never appear in browser network responses, browser storage, frontend build assets or application logs.
- No client-supplied URL or file ID is accepted as an upstream destination; the client sends only a validated lecture UUID.
- Single `Range` / `If-Range` requests work; 200/206/416 and `Content-Range` are preserved.
- Browser and Android playback support startup, pause, resume, forward/backward seek and cancellation.
- Revoked sessions are denied on the next Range/GET request. A response already being streamed may continue until the client connection closes.
- OCI firewall exposes HTTPS only (and SSH only to the admin IP); port 8080 is not public.
- Oracle egress, CPU, memory, concurrency and VM uptime are monitored. The free VM is not treated as a production SLA.
- Compare equivalent video workloads against Supabase Functions egress before switching any Production traffic.

## Current status

This folder and the Supabase authorizer are implementation scaffolding on the feature branch. No Oracle tenancy, VM, IP, DNS entry, service-account credential, Supabase secret, Edge Function deployment or Vercel environment variable has been created or changed. The optional frontend route is deliberately disabled unless `VITE_ORACLE_PLAYBACK_URL` is configured.
