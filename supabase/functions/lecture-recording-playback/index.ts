import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { GetObjectCommand, S3Client } from "npm:@aws-sdk/client-s3@3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3";

const BUCKET = "lecture-recordings";
const SIGNED_URL_TTL_SECONDS = 7 * 60 * 60;
const corsHeaders = {
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info, range, if-range, x-statistics-lover-resource-viewer",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-origin": "*",
  "cache-control": "private, no-store",
  "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified",
};

function json(body: unknown, status = 200, origin?: string) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      ...(origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {}),
      "content-type": "application/json; charset=utf-8",
    },
  });
}
function getR2Config() {
  const endpoint = Deno.env.get("R2_ENDPOINT")?.trim().replace(/\/$/, "");
  const accessKeyId = Deno.env.get("R2_ACCESS_KEY_ID")?.trim();
  const secretAccessKey = Deno.env.get("R2_SECRET_ACCESS_KEY")?.trim();
  const bucket = Deno.env.get("R2_BUCKET_NAME")?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error("Temporary class recording playback is not configured.");
  }
  return {
    bucket,
    client: new S3Client({
      region: "auto",
      endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    }),
  };
}


async function authenticate(req: Request, supabaseUrl: string, publishableKey: string) {
  const authorization = req.headers.get("authorization")?.trim() ?? "";
  if (!/^Bearer\s+\S+$/i.test(authorization)) return null;
  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: publishableKey, Authorization: authorization, accept: "application/json" },
  });
  if (!response.ok) return null;
  const user = await response.json() as { id?: string };
  return user.id ? { id: user.id } : null;
}

async function canManageLecture(
  admin: ReturnType<typeof createClient>,
  userId: string,
  batchId: string,
  subjectId: string,
  scheduledAt: string,
) {
  const { data: roles, error: roleError } = await admin.from("user_roles").select("role").eq("user_id", userId);
  if (roleError) throw roleError;
  const roleNames = (roles ?? []).map((item) => item.role as string);
  if (roleNames.some((role) => ["content_manager", "admin", "owner"].includes(role))) return true;
  if (!roleNames.includes("teacher")) return false;

  const { data: assignments, error: assignmentError } = await admin
    .from("teacher_assignments")
    .select("id,subject_id,starts_at,ends_at")
    .eq("teacher_id", userId)
    .eq("batch_id", batchId)
    .eq("is_active", true);
  if (assignmentError) throw assignmentError;
  const scheduled = Date.parse(scheduledAt);
  return (assignments ?? []).some((item) =>
    (!item.subject_id || item.subject_id === subjectId)
    && (!item.starts_at || Date.parse(item.starts_at) <= scheduled)
    && (!item.ends_at || Date.parse(item.ends_at) > scheduled)
  );
}


function googleDriveFileId(reference: string) {
  try {
    const url = new URL(reference);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "drive.google.com") return null;
    const path = url.pathname.match(/^\/file\/d\/([^/?#]+)/);
    if (path && path[1]) return path[1];
    if (url.pathname === "/open" || url.pathname === "/uc") return url.searchParams.get("id");
    return null;
  } catch {
    return null;
  }
}

async function loadAuthorizedDriveSource(
  admin: ReturnType<typeof createClient>,
  userId: string,
  lectureId: string,
) {
  const { data, error } = await admin.rpc("get_authorized_drive_source", {
    target_user: userId,
    target_lecture: lectureId,
    target_resource: null,
  });
  if (error) throw error;
  const row = (Array.isArray(data) ? data[0] : data) as {
    provider_reference?: string;
  } | null;
  if (!row?.provider_reference) return null;
  const fileId = googleDriveFileId(row.provider_reference);
  return fileId ? { fileId } : null;
}

async function loadAuthorizedDriveResource(
  admin: ReturnType<typeof createClient>,
  userId: string,
  resourceId: string,
) {
  const { data, error } = await admin.rpc("get_authorized_drive_source", {
    target_user: userId,
    target_lecture: null,
    target_resource: resourceId,
  });
  if (error) throw error;
  const row = (Array.isArray(data) ? data[0] : data) as {
    provider_reference?: string;
    file_name?: string | null;
    mime_type?: string | null;
  } | null;
  if (!row?.provider_reference) return null;

  const fileId = googleDriveFileId(row.provider_reference);
  if (!fileId) return null;

  const mimeParts = typeof row.mime_type === "string" ? row.mime_type.split("/") : [];
  const mimeType = mimeParts.length === 2 && mimeParts.every((part) => /^[A-Za-z0-9.+-]+$/.test(part))
    ? row.mime_type
    : null;
  const fileName = typeof row.file_name === "string"
    ? row.file_name.replace(/[^A-Za-z0-9._ -]/g, "_").slice(0, 180)
    : null;

  return { fileId, mimeType, fileName };
}

async function fetchFirstPlayableDriveResponse(
  urls: string[],
  method: string,
  headers: Headers,
): Promise<Response | null> {
  const controllers = urls.map(() => new AbortController());

  const attempts = urls.map(async (url, index) => {
    const response = await fetch(url, {
      method,
      headers,
      redirect: "follow",
      signal: controllers[index].signal,
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if ((response.ok || response.status === 416) && !contentType.includes("text/html")) {
      return { index, response };
    }
    await response.body?.cancel();
    throw new Error("Google Drive endpoint did not return file bytes.");
  });

  try {
    const winner = await Promise.any(attempts);
    controllers.forEach((controller, index) => {
      if (index !== winner.index) controller.abort();
    });
    return winner.response;
  } catch {
    controllers.forEach((controller) => controller.abort());
    return null;
  }
}

function driveFilenameFromDisposition(value: string | null): string | null {
  if (!value) return null
  const encoded = value.match(/filename\*\s*=\s*UTF-8''([^;]+)/i)?.[1]?.trim()
  if (encoded) {
    try { return decodeURIComponent(encoded.replace(/^"|"$/g, '')) } catch { /* Fall through to filename=. */ }
  }
  const plain = value.match(/filename\s*=\s*(?:"([^"]+)"|([^;]+))/i)
  return (plain?.[1] ?? plain?.[2] ?? '').trim() || null
}

function safeDriveFilename(value: string | null, mimeType: string): string {
  const cleaned = Array.from(value ?? 'statistics-lover-resource')
    .filter((character) => {
      const code = character.charCodeAt(0)
      return code >= 32 && code !== 127
    })
    .join('')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160) || 'statistics-lover-resource'
  if (/\.[a-z0-9]{1,8}$/i.test(cleaned)) return cleaned
  const extensions: Record<string, string> = {
    'application/pdf': '.pdf',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'image/bmp': '.bmp',
    'audio/mpeg': '.mp3',
    'audio/ogg': '.ogg',
    'audio/wav': '.wav',
    'video/mp4': '.mp4',
    'text/plain': '.txt',
  }
  return cleaned + (extensions[mimeType] ?? '')
}

function sniffDriveMimeType(prefix: Uint8Array): string | null {
  const ascii = (start: number, length: number) =>
    Array.from(prefix.slice(start, start + length)).map((byte) => String.fromCharCode(byte)).join('')
  const starts = (signature: number[]) => signature.every((byte, index) => prefix[index] === byte)

  // PDF header may follow a short byte-order mark or whitespace prefix.
  const firstText = ascii(0, Math.min(prefix.length, 1024))
  if (firstText.includes('%PDF-')) return 'application/pdf'
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp'
  if (ascii(0, 4) === 'fLaC') return 'audio/flac'
  if (ascii(0, 4) === 'OggS') return 'audio/ogg'
  if (ascii(0, 3) === 'ID3' || starts([0xff, 0xfb]) || starts([0xff, 0xf3])) return 'audio/mpeg'
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return 'audio/wav'
  if (ascii(4, 4) === 'ftyp') return 'video/mp4'
  return null
}

async function peekDriveBody(response: Response): Promise<{
  body: ReadableStream<Uint8Array> | null
  prefix: Uint8Array
}> {
  if (!response.body) return { body: null, prefix: new Uint8Array() }
  const reader = response.body.getReader()
  const buffered: Uint8Array[] = []
  let total = 0
  let done = false

  while (total < 1024 && !done) {
    const result = await reader.read()
    done = result.done
    if (result.value?.byteLength) {
      buffered.push(result.value)
      total += result.value.byteLength
    }
  }

  const prefixLength = Math.min(total, 1024)
  const prefix = new Uint8Array(prefixLength)
  let offset = 0
  for (const chunk of buffered) {
    const take = Math.min(chunk.byteLength, prefixLength - offset)
    if (take <= 0) break
    prefix.set(chunk.subarray(0, take), offset)
    offset += take
  }

  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk)
      if (done) controller.close()
    },
    async pull(controller) {
      if (done) return
      try {
        const result = await reader.read()
        if (result.done) {
          done = true
          controller.close()
        } else if (result.value) {
          controller.enqueue(result.value)
        }
      } catch (error) {
        done = true
        controller.error(error)
      }
    },
    async cancel(reason) {
      done = true
      await reader.cancel(reason)
    },
  })

  return { body, prefix }
}

function isSafeInlineDriveMime(mimeType: string): boolean {
  return mimeType === 'application/pdf'
    || mimeType === 'text/plain'
    || mimeType.startsWith('image/')
    || mimeType.startsWith('audio/')
    || mimeType.startsWith('video/')
}

async function streamDriveResource(
  req: Request,
  admin: ReturnType<typeof createClient>,
  userId: string,
  resourceId: string,
) {
  if (!/^[0-9a-f-]{36}$/i.test(resourceId)) {
    return json({ error: "A valid learning resource ID is required." }, 400);
  }

  const origin = req.headers.get("origin") ?? "*";
  if (req.headers.get("x-statistics-lover-resource-viewer") !== "1") {
    return json({ error: "Open this resource from the Statistics Lover learning page." }, 404, origin);
  }

  const resource = await loadAuthorizedDriveResource(admin, userId, resourceId);
  if (!resource) {
    return json({ error: "This Google Drive learning resource is not available for your account." }, 403, origin);
  }

  const { data: permission, error: permissionError } = await admin
    .from("learning_resource_sources")
    .select("downloadable")
    .eq("resource_id", resourceId)
    .maybeSingle();
  if (permissionError) throw permissionError;
  const downloadable = permission?.downloadable === true;
  const downloadRequested = new URL(req.url).searchParams.get("download") === "1";
  if (downloadRequested && !downloadable) {
    return json({ error: "The instructor has not enabled downloads for this learning resource." }, 403, origin);
  }

  const upstreamHeaders = new Headers({
    accept: "*/*",
    "accept-encoding": "identity",
  });
  const range = req.headers.get("range");
  const ifRange = req.headers.get("if-range");
  if (range) upstreamHeaders.set("range", range);
  if (ifRange) upstreamHeaders.set("if-range", ifRange);

  const downloadUrls = [
    "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(resource.fileId) + "&export=download&confirm=t",
    "https://drive.google.com/uc?export=download&id=" + encodeURIComponent(resource.fileId) + "&confirm=t",
  ];

  const upstream = await fetchFirstPlayableDriveResponse(downloadUrls, req.method, upstreamHeaders);

  if (!upstream) {
    return json({ error: "Google Drive could not return this file. Confirm it is a downloadable file and that server-side download is permitted." }, 502, origin);
  }
  if (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416) {
    await upstream.body?.cancel();
    return json({
      error: upstream.status === 403
        ? "Google Drive denied the download. The file may require Google authorization."
        : "Google Drive could not provide this learning resource.",
    }, upstream.status === 401 ? 401 : upstream.status === 403 ? 403 : 502, origin);
  }

  const upstreamContentType = (upstream.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (upstreamContentType.includes("text/html")) {
    await upstream.body?.cancel();
    return json({
      error: "Google Drive returned a preview/confirmation page, not the file bytes. Native Google Docs/Sheets/Slides and files requiring confirmation need Drive API authorization/export.",
    }, 502, origin);
  }

  // Drive's public download endpoint often labels valid PDFs and other shared
  // documents as application/octet-stream. Android Chrome treats that as a
  // download even when Content-Disposition is inline. Peek only the first
  // 1 KiB of the already-authorized stream to identify common previewable
  // formats, then stream the buffered bytes and remaining body unchanged.
  const preview = req.method === "HEAD"
    ? { body: null, prefix: new Uint8Array() }
    : await peekDriveBody(upstream);
  const upstreamName = driveFilenameFromDisposition(upstream.headers.get("content-disposition"));
  const suppliedMime = resource.mimeType?.trim().toLowerCase() ?? "";
  const sniffedMime = sniffDriveMimeType(preview.prefix);
  const detectedMime = sniffedMime
    ?? (upstreamContentType && upstreamContentType !== "application/octet-stream" ? upstreamContentType : null)
    ?? (suppliedMime && suppliedMime !== "application/octet-stream" ? suppliedMime : null)
    ?? "application/octet-stream";
  const contentType = detectedMime;
  const safeName = safeDriveFilename(resource.fileName || upstreamName, contentType);

  // Persist detected metadata after the first authorized byte-range response.
  // PDF.js may request later ranges separately; keeping the MIME type on the
  // source record ensures every range response continues to be application/pdf.
  const metadataUpdate: Record<string, string> = {};
  if (!resource.mimeType && sniffedMime) metadataUpdate.mime_type = sniffedMime;
  if (!resource.fileName && upstreamName) metadataUpdate.file_name = safeName;
  if (Object.keys(metadataUpdate).length > 0) {
    const { error: metadataError } = await admin
      .from("learning_resource_sources")
      .update(metadataUpdate)
      .eq("resource_id", resourceId);
    if (metadataError) throw metadataError;
  }

  const responseHeaders = new Headers(driveCorsHeaders(origin));
  responseHeaders.set("content-type", contentType);
  if (!downloadRequested && !isSafeInlineDriveMime(contentType) && !downloadable) {
    return json({
      error: "This file type cannot be previewed in the in-page viewer. Ask the instructor to enable downloads if you need the original file.",
    }, 415, origin);
  }
  responseHeaders.set(
    "content-disposition",
    (downloadRequested ? "attachment" : "inline") + '; filename="' + safeName + '"',
  );
  responseHeaders.set("accept-ranges", upstream.headers.get("accept-ranges") ?? "bytes");
  for (const name of ["content-length", "content-range", "etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }

  return new Response(req.method === "HEAD" ? null : preview.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

function driveCorsHeaders(origin: string) {
  return {
    ...corsHeaders,
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, HEAD, OPTIONS",
    "vary": "Origin",
    "cross-origin-resource-policy": "cross-origin",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store, max-age=0",
  };
}

async function streamDrivePlayback(
  req: Request,
  admin: ReturnType<typeof createClient>,
  userId: string,
  lectureId: string,
) {
  if (!/^[0-9a-f-]{36}$/i.test(lectureId)) {
    return json({ error: "A valid lecture ID is required." }, 400);
  }

  const origin = req.headers.get("origin") ?? "*";
  const authorizedSource = await loadAuthorizedDriveSource(admin, userId, lectureId);
  if (!authorizedSource) {
    return json({ error: "This Google Drive recording is not available for your account." }, 403, origin);
  }

  const upstreamHeaders = new Headers({
    accept: "video/mp4, application/octet-stream;q=0.9, */*;q=0.5",
    "accept-encoding": "identity",
  });
  const range = req.headers.get("range");
  const ifRange = req.headers.get("if-range");
  if (range) upstreamHeaders.set("range", range);
  if (ifRange) upstreamHeaders.set("if-range", ifRange);

  const downloadUrls = [
    "https://drive.usercontent.google.com/download?id=" + encodeURIComponent(authorizedSource.fileId) + "&export=download&confirm=t",
    "https://drive.google.com/uc?export=download&id=" + encodeURIComponent(authorizedSource.fileId) + "&confirm=t",
  ];

  const upstream = await fetchFirstPlayableDriveResponse(downloadUrls, req.method, upstreamHeaders);

  if (!upstream) {
    return json({ error: "Google Drive did not return a playable video file. Check that the file is a direct video file and its sharing permits download." }, 502, origin);
  }
  if (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416) {
    await upstream.body?.cancel();
    return json({
      error: upstream.status === 403
        ? "Google Drive denied the download. Check the file's sharing permissions."
        : "Google Drive could not provide this recording.",
    }, upstream.status === 401 ? 401 : upstream.status === 403 ? 403 : 502, origin);
  }

  const contentType = (upstream.headers.get("content-type") ?? "video/mp4").toLowerCase();
  if (contentType.includes("text/html") || contentType.startsWith("text/")) {
    await upstream.body?.cancel();
    return json({
      error: "Google Drive returned a confirmation page instead of video data. This file may require Google Drive authorization.",
    }, 502, origin);
  }

  const responseHeaders = new Headers(driveCorsHeaders(origin));
  responseHeaders.set("content-type", contentType.includes("video/") ? contentType : "video/mp4");
  responseHeaders.set("content-disposition", "inline; filename=statistics-lover-recording.mp4");
  responseHeaders.set("accept-ranges", upstream.headers.get("accept-ranges") ?? "bytes");
  for (const name of ["content-length", "content-range", "etag", "last-modified"]) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }

  return new Response(req.method === "HEAD" ? null : upstream.body, {
    status: upstream.status,
    headers: responseHeaders,
  });
}

function objectPathFromPlaylistUri(uri: string, playlistPath: string, objectPrefix: string): string {
  const cleaned = uri.trim();
  if (!cleaned || cleaned.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(cleaned) || cleaned.startsWith("//")) {
    throw new Error("The HLS playlist contains an unsupported URI.");
  }
  const base = new URL(`https://recording.invalid/${playlistPath}`);
  const resolvedPath = cleaned.startsWith(`${objectPrefix}/`)
    ? cleaned
    : new URL(cleaned, base).pathname.replace(/^\//, "");
  const path = decodeURIComponent(resolvedPath);
  if (!path.startsWith(`${objectPrefix}/`) || path.includes("\\") || path.split("/").some((part) => part === "." || part === "..")) {
    throw new Error("The HLS playlist references an object outside its private recording folder.");
  }
  return path;
}

function extractUris(playlist: string, playlistPath: string, objectPrefix: string) {
  const paths = new Set<string>();
  const resolveAttribute = /URI="([^"]+)"/g;
  for (const match of playlist.matchAll(resolveAttribute)) {
    paths.add(objectPathFromPlaylistUri(match[1], playlistPath, objectPrefix));
  }
  for (const line of playlist.split(/\r?\n/)) {
    const value = line.trim();
    if (value && !value.startsWith("#")) paths.add(objectPathFromPlaylistUri(value, playlistPath, objectPrefix));
  }
  return [...paths];
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET" && req.method !== "HEAD") {
    return json({ error: "Method not allowed" }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const publishableKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    if (!supabaseUrl || !publishableKey || !serviceRoleKey) throw new Error("Supabase function environment is incomplete.");

    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const requestUrl = new URL(req.url);

    const user = await authenticate(req, supabaseUrl, publishableKey);
    if (!user) return json({ error: "Your login session could not be verified. Sign in again." }, 401);

    const driveLectureId = requestUrl.searchParams.get("driveLectureId");
    if (driveLectureId) return await streamDrivePlayback(req, admin, user.id, driveLectureId);

    const driveResourceId = requestUrl.searchParams.get("driveResourceId");
    if (driveResourceId) return await streamDriveResource(req, admin, user.id, driveResourceId);

    if (req.method !== "GET") return json({ error: "Method not allowed" }, 405);
    const recordingId = requestUrl.searchParams.get("recordingId");
    if (!recordingId || !/^[0-9a-f-]{36}$/i.test(recordingId)) return json({ error: "A valid recordingId is required." }, 400);

    const { data: recording, error: recordingError } = await admin
      .from("live_classroom_recordings")
      .select("id,lecture_id,session_id,bucket_id,object_prefix,playlist_path,file_path,temporary_deleted_at,status,visibility")
      .eq("id", recordingId)
      .maybeSingle();
    if (recordingError) throw recordingError;
    if (!recording) return json({ error: "Recording not found." }, 404);

    const { data: lecture, error: lectureError } = await admin
      .from("lectures")
      .select("id,module_id,title,status,delivery_mode,release_at")
      .eq("id", recording.lecture_id)
      .maybeSingle();
    if (lectureError) throw lectureError;
    if (!lecture) return json({ error: "The lecture for this recording no longer exists." }, 404);

    const { data: moduleRow, error: moduleError } = await admin
      .from("modules").select("id,subject_id,status").eq("id", lecture.module_id).maybeSingle();
    if (moduleError) throw moduleError;
    if (!moduleRow) return json({ error: "The lecture scope could not be verified." }, 403);

    const { data: subject, error: subjectError } = await admin
      .from("subjects").select("id,batch_id,status").eq("id", moduleRow.subject_id).maybeSingle();
    if (subjectError) throw subjectError;
    if (!subject?.batch_id) return json({ error: "The lecture batch could not be verified." }, 403);

    const { data: batch, error: batchError } = await admin
      .from("batches").select("status").eq("id", subject.batch_id).maybeSingle();
    if (batchError) throw batchError;
    if (!batch) return json({ error: "The lecture batch could not be verified." }, 403);

    const { data: session, error: sessionError } = await admin
      .from("live_classroom_sessions").select("scheduled_at,status,ends_at").eq("id", recording.session_id).maybeSingle();
    if (sessionError) throw sessionError;
    if (!session) return json({ error: "The classroom session could not be verified." }, 403);

    const staffAllowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
    if (recording.status !== "ready") return json({ error: "This recording is still processing or is unavailable." }, 409);
    const isTemporaryMp4 = Boolean(recording.file_path);
    if (!staffAllowed) {
      if (!isTemporaryMp4 && recording.visibility !== "published") {
        return json({ error: "This recording has not been published for students." }, 403);
      }
      const allowedLectureStatus = isTemporaryMp4
        ? ["scheduled", "live", "published"].includes(lecture.status)
        : lecture.status === "published";
      if (!allowedLectureStatus || !["live", "hybrid"].includes(lecture.delivery_mode)
        || moduleRow.status !== "published" || subject.status !== "published" || batch.status === "archived") {
        return json({ error: "This lecture is not available for student playback." }, 403);
      }
      if (lecture.release_at && Date.parse(lecture.release_at) > Date.now()) {
        return json({ error: "This recording has not been released yet." }, 403);
      }
      const now = Date.now();
      const { data: enrollments, error: enrollmentError } = await admin
        .from("enrollments")
        .select("id,access_starts_at,access_ends_at")
        .eq("student_id", user.id)
        .eq("batch_id", subject.batch_id)
        .in("status", ["active", "completed"]);
      if (enrollmentError) throw enrollmentError;
      const enrollment = (enrollments ?? []).find((item) =>
        (!item.access_starts_at || Date.parse(item.access_starts_at) <= now)
        && (!item.access_ends_at || Date.parse(item.access_ends_at) > now)
      );
      if (!enrollment) return json({ error: "You are not enrolled or your access to this batch has expired." }, 403);
    }

    if (isTemporaryMp4) {
      if (recording.temporary_deleted_at) {
        return json({ error: "The temporary class recording has been replaced by the saved recording link." }, 410);
      }
      if (!staffAllowed) {
        if (lecture.delivery_mode !== "hybrid") {
          return json({ error: "This lecture does not provide temporary class replay." }, 403);
        }
        if (session.status !== "ended" && Date.parse(session.ends_at) > Date.now()) {
          return json({ error: "The live class is still in progress." }, 409);
        }
        const { data: savedWatchSource, error: watchSourceError } = await admin
          .from("lecture_delivery_sources")
          .select("provider,provider_reference")
          .eq("lecture_id", recording.lecture_id)
          .eq("action_kind", "watch")
          .maybeSingle();
        if (watchSourceError) throw watchSourceError;
        if (savedWatchSource?.provider === "google_drive"
          && savedWatchSource.provider_reference.startsWith("https://drive.google.com/file/d/")) {
          return json({ error: "The saved Drive recording is now the active playback source." }, 409);
        }
      }

      const { bucket, client } = getR2Config();
      const playbackUrl = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: recording.file_path,
          ResponseContentType: "video/mp4",
          ResponseContentDisposition: `inline; filename="statistics-lover-class-${recording.id}.mp4"`,
        }),
        { expiresIn: SIGNED_URL_TTL_SECONDS },
      );
      return json({
        format: "mp4",
        playbackUrl,
        expiresInSeconds: SIGNED_URL_TTL_SECONDS,
      });
    }

    const { data: playlistBlob, error: downloadError } = await admin.storage
      .from(recording.bucket_id || BUCKET)
      .download(recording.playlist_path);
    if (downloadError || !playlistBlob) {
      console.error("lecture-recording-playback playlist download failed", downloadError?.message ?? "Playlist missing");
      return json({ error: "The recording playlist is not available yet." }, 404);
    }

    const playlist = await playlistBlob.text();
    if (!playlist.startsWith("#EXTM3U")) return json({ error: "The saved recording playlist is invalid." }, 500);
    const paths = extractUris(playlist, recording.playlist_path, recording.object_prefix);
    if (paths.length === 0) return json({ error: "The saved recording contains no playable segments." }, 500);

    const signedByPath = new Map<string, string>();
    for (let start = 0; start < paths.length; start += 100) {
      const batchPaths = paths.slice(start, start + 100);
      const { data: signed, error: signError } = await admin.storage
        .from(recording.bucket_id || BUCKET)
        .createSignedUrls(batchPaths, SIGNED_URL_TTL_SECONDS);
      if (signError || !signed) throw signError ?? new Error("Could not create private playback URLs.");
      for (const item of signed) {
        if (item.path && item.signedUrl && !item.error) signedByPath.set(item.path, item.signedUrl);
      }
    }
    if (signedByPath.size !== paths.length) {
      throw new Error("One or more private recording segments could not be signed.");
    }

    const rewriteUri = (uri: string) => {
      const objectPath = objectPathFromPlaylistUri(uri, recording.playlist_path, recording.object_prefix);
      const signedUrl = signedByPath.get(objectPath);
      if (!signedUrl) throw new Error("A private recording segment is missing.");
      return signedUrl;
    };

    const rewritten = playlist
      .replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${rewriteUri(uri)}"`)
      .split(/(\r?\n)/)
      .map((line) => {
        const value = line.trim();
        if (!value || value.startsWith("#")) return line;
        return rewriteUri(value);
      })
      .join("");

    return new Response(rewritten, {
      status: 200,
      headers: {
        ...corsHeaders,
        "content-type": "application/vnd.apple.mpegurl",
        "content-length": String(new TextEncoder().encode(rewritten).byteLength),
      },
    });
  } catch (error) {
    console.error("lecture-recording-playback failed", error instanceof Error ? error.message : error);
    return json({ error: error instanceof Error ? error.message : "The recording could not be loaded." }, 500);
  }
});
