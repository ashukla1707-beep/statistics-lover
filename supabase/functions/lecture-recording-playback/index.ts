import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { GetObjectCommand, S3Client } from "npm:@aws-sdk/client-s3@3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3";

const BUCKET = "lecture-recordings";
const SIGNED_URL_TTL_SECONDS = 7 * 60 * 60;
const corsHeaders = {
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info, range, if-range",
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
  const now = Date.now();
  const { data: source, error: sourceError } = await admin
    .from("lecture_delivery_sources")
    .select("provider,action_kind,provider_reference,available_from,available_until")
    .eq("lecture_id", lectureId)
    .eq("action_kind", "watch")
    .maybeSingle();
  if (sourceError) throw sourceError;
  if (!source || source.provider !== "google_drive" || source.action_kind !== "watch") return null;
  if (source.available_from && Date.parse(source.available_from) > now) return null;
  if (source.available_until && Date.parse(source.available_until) <= now) return null;

  const fileId = googleDriveFileId(source.provider_reference);
  if (!fileId) return null;

  const { data: lecture, error: lectureError } = await admin
    .from("lectures")
    .select("id,module_id,status,delivery_mode,release_at")
    .eq("id", lectureId)
    .maybeSingle();
  if (lectureError) throw lectureError;
  if (!lecture || lecture.status !== "published" || !["recorded", "hybrid"].includes(lecture.delivery_mode)) return null;
  if (lecture.release_at && Date.parse(lecture.release_at) > now) return null;

  const { data: moduleRow, error: moduleError } = await admin
    .from("modules").select("id,subject_id,status").eq("id", lecture.module_id).maybeSingle();
  if (moduleError) throw moduleError;
  if (!moduleRow || moduleRow.status !== "published") return null;

  const { data: subject, error: subjectError } = await admin
    .from("subjects").select("id,batch_id,status").eq("id", moduleRow.subject_id).maybeSingle();
  if (subjectError) throw subjectError;
  if (!subject || !subject.batch_id || subject.status !== "published") return null;

  const { data: batch, error: batchError } = await admin
    .from("batches").select("status").eq("id", subject.batch_id).maybeSingle();
  if (batchError) throw batchError;
  if (!batch || batch.status === "archived") return null;

  const { data: enrollments, error: enrollmentError } = await admin
    .from("enrollments")
    .select("id,access_starts_at,access_ends_at")
    .eq("student_id", userId)
    .eq("batch_id", subject.batch_id)
    .in("status", ["active", "completed"]);
  if (enrollmentError) throw enrollmentError;
  const enrollment = (enrollments ?? []).find((item) =>
    (!item.access_starts_at || Date.parse(item.access_starts_at) <= now)
    && (!item.access_ends_at || Date.parse(item.access_ends_at) > now)
  );
  if (!enrollment) return null;

  return { fileId };
}

async function loadAuthorizedDriveResource(
  admin: ReturnType<typeof createClient>,
  userId: string,
  resourceId: string,
) {
  const now = Date.now();
  const { data: resource, error: resourceError } = await admin
    .from("learning_resources")
    .select("id,batch_id,status,release_at")
    .eq("id", resourceId)
    .maybeSingle();
  if (resourceError) throw resourceError;
  if (!resource || resource.status !== "published") return null;
  if (resource.release_at && Date.parse(resource.release_at) > now) return null;

  const { data: batch, error: batchError } = await admin
    .from("batches")
    .select("status")
    .eq("id", resource.batch_id)
    .maybeSingle();
  if (batchError) throw batchError;
  if (!batch || batch.status === "archived") return null;

  const { data: enrollments, error: enrollmentError } = await admin
    .from("enrollments")
    .select("id,access_starts_at,access_ends_at")
    .eq("student_id", userId)
    .eq("batch_id", resource.batch_id)
    .in("status", ["active", "completed"]);
  if (enrollmentError) throw enrollmentError;
  const enrollment = (enrollments ?? []).find((item) =>
    (!item.access_starts_at || Date.parse(item.access_starts_at) <= now)
    && (!item.access_ends_at || Date.parse(item.access_ends_at) > now)
  );
  if (!enrollment) return null;

  const { data: source, error: sourceError } = await admin
    .from("learning_resource_sources")
    .select("provider,provider_reference,file_name,mime_type")
    .eq("resource_id", resourceId)
    .maybeSingle();
  if (sourceError) throw sourceError;
  if (!source || source.provider !== "google_drive") return null;

  const fileId = googleDriveFileId(source.provider_reference);
  if (!fileId) return null;

  const mimeType = typeof source.mime_type === "string"
    && /^[a-z0-9][a-z0-9!#function driveCorsHeaders(origin: string) {^_.+-]*\/[a-z0-9][a-z0-9!#function driveCorsHeaders(origin: string) {^_.+-]*$/i.test(source.mime_type)
    ? source.mime_type
    : null;
  const fileName = typeof source.file_name === "string"
    ? source.file_name.replace(/[\\r\\n"\\\\]/g, "_").slice(0, 180)
    : null;
  return { fileId, mimeType, fileName };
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
  const resource = await loadAuthorizedDriveResource(admin, userId, resourceId);
  if (!resource) {
    return json({ error: "This Google Drive learning resource is not available for your account." }, 403, origin);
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

  let upstream: Response | null = null;
  for (const downloadUrl of downloadUrls) {
    const response = await fetch(downloadUrl, {
      method: req.method,
      headers: upstreamHeaders,
      redirect: "follow",
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if ((response.ok || response.status === 416) && !contentType.includes("text/html")) {
      upstream = response;
      break;
    }
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      upstream = response;
      break;
    }
  }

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

  const upstreamContentType = (upstream.headers.get("content-type") ?? "").toLowerCase();
  if (upstreamContentType.includes("text/html")) {
    await upstream.body?.cancel();
    return json({
      error: "Google Drive returned a preview/confirmation page, not the file bytes. Native Google Docs/Sheets/Slides and files requiring confirmation need Drive API authorization/export.",
    }, 502, origin);
  }

  const responseHeaders = new Headers(driveCorsHeaders(origin));
  const contentType = resource.mimeType ?? (
    upstreamContentType && !upstreamContentType.startsWith("text/")
      ? upstreamContentType
      : "application/octet-stream"
  );
  responseHeaders.set("content-type", contentType);
  const safeName = resource.fileName || "statistics-lover-resource";
  responseHeaders.set("content-disposition", 'inline; filename="' + safeName + '"');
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

  let upstream: Response | null = null;
  for (const downloadUrl of downloadUrls) {
    const response = await fetch(downloadUrl, {
      method: req.method,
      headers: upstreamHeaders,
      redirect: "follow",
    });
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    if ((response.ok || response.status === 416) && !contentType.includes("text/html")) {
      upstream = response;
      break;
    }
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403 || response.status === 404) {
      upstream = response;
      break;
    }
  }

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
