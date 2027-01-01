import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from "npm:@aws-sdk/client-s3@3";
import { getSignedUrl } from "npm:@aws-sdk/s3-request-presigner@3";

const encoder = new TextEncoder();
const corsHeaders = {
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-origin": "*",
  "content-type": "application/json; charset=utf-8",
  "cache-control": "no-store",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

function base64Url(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function signServerToken(
  apiKey: string,
  apiSecret: string,
  videoGrants: Record<string, unknown> = { roomRecord: true },
) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const claims = {
    iss: apiKey,
    sub: "statistics-lover-recording-service",
    nbf: now - 5,
    exp: now + 5 * 60,
    video: videoGrants,
  };
  const payload = base64Url(encoder.encode(JSON.stringify(claims)));
  const input = `${header}.${payload}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(input)));
  return `${input}.${base64Url(signature)}`;
}

async function authenticate(req: Request, supabaseUrl: string, publishableKey: string) {
  const authorization = req.headers.get("authorization")?.trim() ?? "";
  if (!/^Bearer\s+\S+$/i.test(authorization)) return null;
  const response = await fetch(`${supabaseUrl}/auth/v1/user`, {
    headers: { apikey: publishableKey, Authorization: authorization, accept: "application/json" },
  });
  if (!response.ok) return null;
  const user = await response.json() as { id?: string };
  return user.id ? { id: user.id, authorization } : null;
}

function normalizeEgressStatus(value: string | number | undefined) {
  const status = String(value ?? "").toUpperCase();
  if (status === "0" || status === "EGRESS_STARTING") return "EGRESS_STARTING";
  if (status === "1" || status === "EGRESS_ACTIVE") return "EGRESS_ACTIVE";
  if (status === "2" || status === "EGRESS_ENDING") return "EGRESS_ENDING";
  if (status === "3" || status === "EGRESS_COMPLETE") return "EGRESS_COMPLETE";
  if (status === "4" || status === "EGRESS_FAILED") return "EGRESS_FAILED";
  if (status === "5" || status === "EGRESS_ABORTED") return "EGRESS_ABORTED";
  if (status === "6" || status === "EGRESS_LIMIT_REACHED") return "EGRESS_LIMIT_REACHED";
  return status || "UNKNOWN";
}

async function listRoomEgress(serverUrl: string, apiKey: string, apiSecret: string, roomName: string, egressId: string) {
  const token = await signServerToken(apiKey, apiSecret);
  const response = await fetch(serverUrl + "/twirp/livekit.Egress/ListEgress", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ room_name: roomName }),
  });
  const payload = await response.json().catch(() => null) as {
    items?: Array<{ egress_id?: string; status?: string | number; details?: string; error?: string; error_code?: number }>;
    msg?: string;
    error?: string;
  } | null;
  if (!response.ok || !payload) {
    throw new Error(payload?.msg || payload?.error || "LiveKit could not confirm the recording state.");
  }
  const info = (payload.items ?? []).find((item) => item.egress_id === egressId);
  return info ? { ...info, normalizedStatus: normalizeEgressStatus(info.status) } : null;
}

async function requestEgressStop(serverUrl: string, apiKey: string, apiSecret: string, egressId: string) {
  const token = await signServerToken(apiKey, apiSecret);
  const response = await fetch(serverUrl + "/twirp/livekit.Egress/StopEgress", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ egress_id: egressId }),
  });
  const payload = await response.json().catch(() => null) as { status?: string | number; msg?: string; error?: string } | null;
  if (!response.ok) {
    throw new Error(payload?.msg || payload?.error || "LiveKit Egress stop returned HTTP " + response.status + ".");
  }
  return payload;
}

async function loadLectureScope(admin: ReturnType<typeof createClient>, lectureId: string) {
  const { data: lecture, error: lectureError } = await admin
    .from("lectures")
    .select("id,module_id,title,status,delivery_mode")
    .eq("id", lectureId)
    .maybeSingle();
  if (lectureError) throw lectureError;
  if (!lecture) throw new Error("Lecture not found.");

  const { data: moduleRow, error: moduleError } = await admin
    .from("modules").select("id,subject_id").eq("id", lecture.module_id).maybeSingle();
  if (moduleError) throw moduleError;
  if (!moduleRow) throw new Error("Lecture scope could not be verified.");

  const { data: subject, error: subjectError } = await admin
    .from("subjects").select("id,batch_id").eq("id", moduleRow.subject_id).maybeSingle();
  if (subjectError) throw subjectError;
  if (!subject?.batch_id) throw new Error("Lecture batch could not be verified.");

  return { lecture, moduleRow, subject };
}

async function canManageLecture(
  admin: ReturnType<typeof createClient>,
  userId: string,
  batchId: string,
  subjectId: string,
  scheduledAt: string,
) {
  const { data: roles, error: roleError } = await admin
    .from("user_roles").select("role").eq("user_id", userId);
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

function getR2Config() {
  const endpoint = Deno.env.get("R2_ENDPOINT")?.trim().replace(/\/$/, "");
  const accessKeyId = Deno.env.get("R2_ACCESS_KEY_ID")?.trim();
  const secretAccessKey = Deno.env.get("R2_SECRET_ACCESS_KEY")?.trim();
  const bucket = Deno.env.get("R2_BUCKET_NAME")?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error("Temporary recording storage is not configured. Add the R2 endpoint, bucket and S3 credentials to Development Edge Function Secrets.");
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

function errorText(value: unknown) {
  if (value instanceof Error) return value.message;
  if (typeof value === "object" && value && "message" in value && typeof value.message === "string") return value.message;
  return "The recording request could not be completed.";
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const publishableKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    if (!supabaseUrl || !publishableKey || !serviceRoleKey) {
      throw new Error("Supabase function environment is incomplete.");
    }

    const user = await authenticate(req, supabaseUrl, publishableKey);
    if (!user) return json({ error: "Your login session could not be verified. Sign in again." }, 401);

    const body = await req.json().catch(() => null) as {
      action?: unknown;
      lectureId?: unknown;
      recordingId?: unknown;
      templateBaseUrl?: unknown;
    } | null;
    if (!body || !["start", "stop", "publish", "unpublish", "download", "deleteTemporary", "forceDeleteTemporary", "setStudentMicrophone", "setStudentMedia", "endSession", "setAllStudentMicrophones", "storageStats"].includes(String(body.action))) {
      return json({ error: "A valid recording action is required." }, 400);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    if (body.action === "storageStats") {
      const { data: roles, error: roleError } = await admin
        .from("user_roles")
        .select("role")
        .eq("user_id", user.id);
      if (roleError) throw roleError;
      const allowedRoles = (roles ?? []).map((item) => item.role as string);
      if (!allowedRoles.some((role) => ["content_manager", "admin", "owner"].includes(role))) {
        return json({ error: "Only administrators and content managers can view R2 bucket storage." }, 403);
      }

      const { bucket, client } = getR2Config();
      let continuationToken: string | undefined;
      let objectCount = 0;
      let totalBytes = 0;
      let pagesRead = 0;
      do {
        const response = await client.send(new ListObjectsV2Command({
          Bucket: bucket,
          MaxKeys: 1000,
          ...(continuationToken ? { ContinuationToken: continuationToken } : {}),
        }));
        const objects = response.Contents ?? [];
        objectCount += objects.length;
        totalBytes += objects.reduce((sum, object) => sum + Math.max(0, Number(object.Size ?? 0)), 0);
        continuationToken = response.IsTruncated ? response.NextContinuationToken : undefined;
        pagesRead += 1;
        if (pagesRead > 10000) {
          throw new Error("R2 bucket inventory exceeded the safe listing limit.");
        }
      } while (continuationToken);

      return json({
        bucketLabel: "Temporary class recordings",
        objectCount,
        totalBytes,
        checkedAt: new Date().toISOString(),
      });
    }

    if (body.action === "start") {
      if (typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)) {
        return json({ error: "A valid lectureId is required." }, 400);
      }

      const requestOrigin = req.headers.get("origin") ?? "";
      let templateUrl: URL;
      try {
        templateUrl = new URL(typeof body.templateBaseUrl === "string" ? body.templateBaseUrl : "");
      } catch {
        return json({ error: "The lecture recording template URL is invalid." }, 400);
      }
      let originUrl: URL;
      try {
        originUrl = new URL(requestOrigin);
      } catch {
        return json({ error: "The recording must be started from the Statistics Lover Preview or app." }, 400);
      }
      const isHashedCloudflarePreview = /^[a-f0-9]{8}-statistics-lover\\.hiddenlovewithstatistics\\.workers\\.dev$/i.test(originUrl.hostname);
      const isStatisticsLoverDeployment = originUrl.hostname === "statistics-lover.vercel.app"
        || /^statistics-lover-[a-z0-9-]+-statistics-lover\\.vercel\\.app$/i.test(originUrl.hostname)
        || originUrl.hostname === "feature-integrated-live-classroom-attendance-statistics-lover.hiddenlovewithstatistics.workers.dev"
        || isHashedCloudflarePreview
      if (
        originUrl.protocol !== "https:"
        || !isStatisticsLoverDeployment
        || templateUrl.origin !== originUrl.origin
        || templateUrl.pathname !== "/recording-template"
        || templateUrl.search
        || templateUrl.hash
      ) {
        return json({ error: "The recording template must be served by this Statistics Lover deployment." }, 400);
      }

      const { data: session, error: sessionError } = await admin
        .from("live_classroom_sessions")
        .select("id,lecture_id,room_name,scheduled_at,ends_at,status")
        .eq("lecture_id", body.lectureId)
        .maybeSingle();
      if (sessionError) throw sessionError;
      if (!session || session.status === "cancelled" || session.status === "ended") {
        return json({ error: "This classroom session is not available for recording." }, 409);
      }

      const { lecture, moduleRow, subject } = await loadLectureScope(admin, session.lecture_id);
      if (!["live", "hybrid"].includes(lecture.delivery_mode)) {
        return json({ error: "Only live and hybrid lectures can be recorded." }, 409);
      }
      const allowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
      if (!allowed) return json({ error: "Only the assigned teacher or an administrator can start a classroom recording." }, 403);

      const now = Date.now();
      const scheduledAt = Date.parse(session.scheduled_at);
      const endsAt = Date.parse(session.ends_at);
      if (now < scheduledAt) return json({ state: "waiting", message: "Recording starts automatically at the scheduled lecture time." });
      if (now >= endsAt) return json({ error: "The scheduled lecture has ended." }, 409);

      const { data: activeRecording, error: activeError } = await admin
        .from("live_classroom_recordings")
        .select("id,status,egress_id,started_at")
        .eq("session_id", session.id)
        .in("status", ["starting", "recording", "processing"])
        .maybeSingle();
      if (activeError) throw activeError;
      if (activeRecording) {
        return json({
          state: activeRecording.status,
          recordingId: activeRecording.id,
          egressId: activeRecording.egress_id,
          message: "The classroom recording is already active.",
        });
      }

      const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
      const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
      const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
      const r2AccessKey = Deno.env.get("R2_ACCESS_KEY_ID")?.trim();
      const r2Secret = Deno.env.get("R2_SECRET_ACCESS_KEY")?.trim();
      const r2Endpoint = Deno.env.get("R2_ENDPOINT")?.trim().replace(/\/$/, "");
      const r2Bucket = Deno.env.get("R2_BUCKET_NAME")?.trim();
      if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
        return json({ error: "LiveKit recording is not configured in this Development environment." }, 503);
      }
      if (!r2AccessKey || !r2Secret || !r2Endpoint || !r2Bucket) {
        return json({
          error: "Temporary R2 recording storage is not configured. Add R2_ENDPOINT, R2_BUCKET_NAME, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY to Development Edge Function Secrets.",
        }, 503);
      }

      const recordingId = crypto.randomUUID();
      const objectPrefix = `${session.lecture_id}/${session.id}/${recordingId}`;
      const filePath = `${objectPrefix}/class-recording.mp4`;
      const { data: created, error: createError } = await admin
        .from("live_classroom_recordings")
        .insert({
          id: recordingId,
          session_id: session.id,
          lecture_id: session.lecture_id,
          bucket_id: "lecture-recordings",
          object_prefix: objectPrefix,
          playlist_path: null,
          file_path: filePath,
          status: "starting",
          visibility: "draft",
          started_by: user.id,
        })
        .select("id")
        .single();

      if (createError) {
        if (createError.code === "23505") {
          const { data: existing } = await admin
            .from("live_classroom_recordings")
            .select("id,status,egress_id")
            .eq("session_id", session.id)
            .in("status", ["starting", "recording", "processing"])
            .maybeSingle();
          if (existing) return json({ state: existing.status, recordingId: existing.id, egressId: existing.egress_id });
        }
        throw createError;
      }

      const serverUrl = livekitUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
      const authToken = await signServerToken(livekitApiKey, livekitApiSecret);
      const egressResponse = await fetch(`${serverUrl}/twirp/livekit.Egress/StartEgress`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${authToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          room_name: session.room_name,
          template: { layout: "teacher-lecture", custom_base_url: templateUrl.toString() },
          advanced: {
            width: 1920,
            height: 1080,
            framerate: 30,
            video_bitrate: 8000,
            audio_bitrate: 192,
            audio_frequency: 48000,
            key_frame_interval: 2,
          },
          outputs: [{
            file: {
              file_type: "MP4",
              filepath: filePath,
              disable_manifest: true,
            },
          }],
          storage: {
            s3: {
              access_key: r2AccessKey,
              secret: r2Secret,
              endpoint: r2Endpoint,
              region: "auto",
              bucket: r2Bucket,
              force_path_style: true,
            },
          },
        }),
      });

      const egressData = await egressResponse.json().catch(() => null) as {
        egress_id?: string;
        egressId?: string;
        status?: string | number;
        error?: string;
        msg?: string;
        error_code?: number;
      } | null;
      const egressId = egressData?.egress_id ?? egressData?.egressId;
      if (!egressResponse.ok || !egressId) {
        const message = egressData?.msg || egressData?.error || `LiveKit Egress returned HTTP ${egressResponse.status}.`;
        await admin.from("live_classroom_recordings")
          .update({ status: "failed", provider_status: "EGRESS_START_FAILED", failure_reason: message.slice(0, 500), ended_at: new Date().toISOString(), updated_at: new Date().toISOString() })
          .eq("id", created.id);
        return json({ error: message }, 502);
      }

      const providerStatus = normalizeEgressStatus(egressData?.status);
      const { error: updateError } = await admin.from("live_classroom_recordings")
        .update({ egress_id: egressId, provider_status: providerStatus, updated_at: new Date().toISOString() })
        .eq("id", created.id)
        .in("status", ["starting", "recording"]);
      if (updateError) throw updateError;

      const isAlreadyActive = providerStatus === "EGRESS_ACTIVE";
      if (isAlreadyActive) {
        await admin.from("live_classroom_recordings")
          .update({ status: "recording" })
          .eq("id", created.id)
          .eq("status", "starting");
      }

      return json({
        state: isAlreadyActive ? "recording" : "starting",
        recordingId: created.id,
        egressId,
        message: isAlreadyActive
          ? "LiveKit confirms the recording pipeline is active."
          : "LiveKit accepted the recording request. The recording will be marked active after its startup event is confirmed.",
      });
    }

    if (body.action === "stop") {
      if (typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)) {
        return json({ error: "A valid lectureId is required." }, 400);
      }
      const { data: session, error: sessionError } = await admin
        .from("live_classroom_sessions")
        .select("id,lecture_id,room_name,scheduled_at")
        .eq("lecture_id", body.lectureId)
        .maybeSingle();
      if (sessionError) throw sessionError;
      if (!session) return json({ state: "ended", message: "No classroom session was found." });

      const { moduleRow, subject } = await loadLectureScope(admin, session.lecture_id);
      const allowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
      if (!allowed) return json({ error: "Only the assigned teacher or an administrator can stop the recording." }, 403);

      const { data: activeRecording, error: activeError } = await admin
        .from("live_classroom_recordings")
        .select("id,egress_id,status")
        .eq("session_id", session.id)
        .in("status", ["starting", "recording", "processing"])
        .maybeSingle();
      if (activeError) throw activeError;
      if (!activeRecording?.egress_id) {
        return json({
          state: activeRecording?.status ?? "ended",
          recordingId: activeRecording?.id,
          message: "No Egress ID is available yet. The server-side finalizer will reconcile this recording.",
        });
      }

      const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
      const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
      const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
      if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
        throw new Error("LiveKit recording is not configured in this Development environment.");
      }

      const serverUrl = livekitUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
      const egress = await listRoomEgress(serverUrl, livekitApiKey, livekitApiSecret, session.room_name, activeRecording.egress_id);
      if (!egress) {
        return json({
          state: "processing",
          recordingId: activeRecording.id,
          egressId: activeRecording.egress_id,
          message: "LiveKit no longer lists this Egress as active. Waiting for its completion webhook and MP4 verification.",
        });
      }

      if (egress.normalizedStatus === "EGRESS_STARTING") {
        return json({
          state: "starting",
          recordingId: activeRecording.id,
          egressId: activeRecording.egress_id,
          message: "The recording pipeline is still starting. The server will stop it after LiveKit confirms it is active.",
        });
      }

      if (egress.normalizedStatus === "EGRESS_ENDING") {
        return json({
          state: "processing",
          recordingId: activeRecording.id,
          egressId: activeRecording.egress_id,
          message: "LiveKit is already finalizing the recording. Waiting for the completion webhook.",
        });
      }

      if (egress.normalizedStatus !== "EGRESS_ACTIVE") {
        return json({
          state: "processing",
          recordingId: activeRecording.id,
          egressId: activeRecording.egress_id,
          message: "LiveKit reports " + egress.normalizedStatus + ". Waiting for the final recording event.",
        });
      }

      const stopResult = await requestEgressStop(serverUrl, livekitApiKey, livekitApiSecret, activeRecording.egress_id);
      const stopStatus = normalizeEgressStatus(stopResult?.status);
      const { error: statusUpdateError } = await admin.from("live_classroom_recordings")
        .update({
          provider_status: "EGRESS_STOP_REQUESTED",
          updated_at: new Date().toISOString(),
        })
        .eq("id", activeRecording.id)
        .in("status", ["starting", "recording", "processing"]);
      if (statusUpdateError) throw statusUpdateError;

      return json({
        state: "processing",
        recordingId: activeRecording.id,
        egressId: activeRecording.egress_id,
        providerStatus: stopStatus,
        message: "LiveKit accepted the stop request. The room will remain available until the Egress completion webhook confirms MP4 finalization.",
      });
    }

    if (body.action === "endSession") {
      if (typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)) {
        return json({ error: "A valid lectureId is required." }, 400);
      }

      const { data: session, error: sessionError } = await admin
        .from("live_classroom_sessions")
        .select("id,lecture_id,room_name,scheduled_at,ends_at,status")
        .eq("lecture_id", body.lectureId)
        .maybeSingle();
      if (sessionError) throw sessionError;
      if (!session) return json({ error: "No classroom session was found." }, 404);
      if (session.status === "ended" || session.status === "cancelled") {
        return json({ state: "ended", message: "This classroom has already ended." });
      }

      const { moduleRow, subject } = await loadLectureScope(admin, session.lecture_id);
      const allowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
      if (!allowed) return json({ error: "Only the assigned teacher or an administrator can end this class." }, 403);

      const scheduledAt = Date.parse(session.scheduled_at);
      const endedAt = Date.now();
      const sessionUpdate = endedAt < scheduledAt
        ? { status: "cancelled", finalized_at: new Date(endedAt).toISOString(), updated_at: new Date(endedAt).toISOString() }
        : { ends_at: new Date(Math.max(endedAt, scheduledAt + 1000)).toISOString(), updated_at: new Date(endedAt).toISOString() };
      const { error: sessionUpdateError } = await admin
        .from("live_classroom_sessions")
        .update(sessionUpdate)
        .eq("id", session.id);
      if (sessionUpdateError) throw sessionUpdateError;

      const { data: activeRecording, error: activeError } = await admin
        .from("live_classroom_recordings")
        .select("id,egress_id,status")
        .eq("session_id", session.id)
        .in("status", ["starting", "recording", "processing"])
        .maybeSingle();
      if (activeError) throw activeError;

      if (!activeRecording) {
        const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
        const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
        const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
        if (livekitUrl && livekitApiKey && livekitApiSecret) {
          const serverUrl = livekitUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
          const roomToken = await signServerToken(livekitApiKey, livekitApiSecret, {
            roomAdmin: true,
            roomCreate: true,
            room: session.room_name,
          });
          const deleteResponse = await fetch(serverUrl + "/twirp/livekit.RoomService/DeleteRoom", {
            method: "POST",
            headers: { Authorization: "Bearer " + roomToken, "Content-Type": "application/json" },
            body: JSON.stringify({ room: session.room_name }),
          });
          if (!deleteResponse.ok && deleteResponse.status !== 404) {
            const deleteData = await deleteResponse.json().catch(() => null) as { msg?: string; error?: string } | null;
            console.warn("livekit-recording could not close an unrecorded room", deleteData?.msg || deleteData?.error || deleteResponse.status);
          }
        }
        return json({
          state: "ended",
          message: "Class ended for everyone. Participants are being disconnected and attendance will be finalized automatically.",
        });
      }

      let egressMessage = "The recording will be reconciled by the server before the room is closed.";
      if (activeRecording.egress_id) {
        const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
        const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
        const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
        if (livekitUrl && livekitApiKey && livekitApiSecret) {
          const serverUrl = livekitUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
          try {
            const egress = await listRoomEgress(serverUrl, livekitApiKey, livekitApiSecret, session.room_name, activeRecording.egress_id);
            if (egress?.normalizedStatus === "EGRESS_ACTIVE") {
              await requestEgressStop(serverUrl, livekitApiKey, livekitApiSecret, activeRecording.egress_id);
              await admin.from("live_classroom_recordings")
                .update({
                  provider_status: "EGRESS_STOP_REQUESTED",
                  updated_at: new Date().toISOString(),
                })
                .eq("id", activeRecording.id)
                .in("status", ["starting", "recording", "processing"]);
              egressMessage = "LiveKit confirmed the recording was active and accepted the stop request. The room will close after the completion webhook.";
            } else if (egress?.normalizedStatus === "EGRESS_STARTING") {
              egressMessage = "The recording pipeline is still starting. The server will wait until LiveKit reports it active before stopping it.";
            } else if (egress?.normalizedStatus === "EGRESS_ENDING") {
              egressMessage = "LiveKit is already finalizing the recording. The room will close after the completion webhook.";
            } else if (!egress) {
              egressMessage = "LiveKit no longer lists the Egress as active. The server is waiting for the completion webhook and MP4 verification.";
            } else {
              egressMessage = "LiveKit reports " + egress.normalizedStatus + ". The server is waiting for the final recording event.";
            }
          } catch (cause) {
            egressMessage = cause instanceof Error
              ? "The class ended. The recording finalizer will retry: " + cause.message
              : egressMessage;
            console.warn("livekit-recording deferred end-session stop", egressMessage);
          }
        }
      }

      return json({
        state: "ended",
        recordingId: activeRecording.id,
        egressId: activeRecording.egress_id ?? undefined,
        message: "Class ended for everyone. " + egressMessage,
      });
    }

    if (body.action === "setAllStudentMicrophones") {
      if (typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)) {
        return json({ error: "A valid lectureId is required." }, 400);
      }
      const enableMicrophones = body.enabled !== false;

      const { data: session, error: sessionError } = await admin
        .from("live_classroom_sessions")
        .select("id,lecture_id,room_name,scheduled_at,ends_at,status")
        .eq("lecture_id", body.lectureId)
        .maybeSingle();
      if (sessionError) throw sessionError;
      if (!session || session.status === "cancelled" || session.status === "ended") {
        return json({ error: "This classroom session is no longer active." }, 409);
      }
      if (Date.now() >= Date.parse(session.ends_at)) {
        return json({ error: "The scheduled lecture has ended." }, 409);
      }

      const { moduleRow, subject } = await loadLectureScope(admin, session.lecture_id);
      const allowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
      if (!allowed) return json({ error: "Only the assigned teacher or an administrator can manage student media permissions." }, 403);

      const { data: enrollments, error: enrollmentError } = await admin
        .from("enrollments")
        .select("student_id,access_starts_at,access_ends_at")
        .eq("batch_id", subject.batch_id)
        .in("status", ["active", "completed"]);
      if (enrollmentError) throw enrollmentError;
      const scheduledAt = Date.parse(session.scheduled_at);
      const eligibleStudentIds = new Set((enrollments ?? [])
        .filter((item) =>
          (!item.access_starts_at || Date.parse(item.access_starts_at) <= scheduledAt)
          && (!item.access_ends_at || Date.parse(item.access_ends_at) > scheduledAt)
        )
        .map((item) => item.student_id));

      const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
      const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
      const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
      if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
        return json({ error: "LiveKit is not configured for student media permissions." }, 503);
      }

      const serverUrl = livekitUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
      const adminToken = await signServerToken(livekitApiKey, livekitApiSecret, {
        roomAdmin: true,
        room: session.room_name,
      });
      const roomHeaders = {
        Authorization: "Bearer " + adminToken,
        "Content-Type": "application/json",
      };
      const participantsResponse = await fetch(serverUrl + "/twirp/livekit.RoomService/ListParticipants", {
        method: "POST",
        headers: roomHeaders,
        body: JSON.stringify({ room: session.room_name }),
      });
      const participantsData = await participantsResponse.json().catch(() => null) as {
        participants?: Array<{ identity?: string; metadata?: string }>;
        msg?: string;
        error?: string;
      } | null;
      if (!participantsResponse.ok || !participantsData) {
        throw new Error(participantsData?.msg || participantsData?.error || "Connected classroom participants could not be listed.");
      }

      const studentIdentities: string[] = [];
      for (const participant of participantsData.participants ?? []) {
        const identity = participant.identity;
        if (typeof identity !== "string" || !eligibleStudentIds.has(identity)) continue;

        let metadata: Record<string, unknown>;
        try {
          metadata = JSON.parse(participant.metadata || "{}") as Record<string, unknown>;
        } catch {
          continue;
        }
        if (metadata.recordingRole !== "student") continue;

        if (enableMicrophones) {
          if (metadata.microphoneAllowed === true) continue;
          metadata.microphoneAllowed = true;
        } else {
          const detailResponse = await fetch(serverUrl + "/twirp/livekit.RoomService/GetParticipant", {
            method: "POST",
            headers: roomHeaders,
            body: JSON.stringify({ room: session.room_name, identity }),
          });
          const detail = await detailResponse.json().catch(() => null) as {
            metadata?: string;
            tracks?: Array<{ sid?: string; source?: string }>;
            msg?: string;
            error?: string;
          } | null;
          if (!detailResponse.ok || !detail) {
            throw new Error(detail?.msg || detail?.error || "A connected student's microphone state could not be checked.");
          }
          try {
            metadata = JSON.parse(detail.metadata || "{}") as Record<string, unknown>;
          } catch {
            continue;
          }
          if (metadata.recordingRole !== "student") continue;

          const microphoneTracks = (detail.tracks ?? []).filter((track) =>
            String(track.source).toUpperCase() === "MICROPHONE"
            && typeof track.sid === "string"
            && track.sid.length > 0
          );
          for (const track of microphoneTracks) {
            const muteResponse = await fetch(serverUrl + "/twirp/livekit.RoomService/MutePublishedTrack", {
              method: "POST",
              headers: roomHeaders,
              body: JSON.stringify({
                room: session.room_name,
                identity,
                track_sid: track.sid,
                muted: true,
              }),
            });
            if (!muteResponse.ok) {
              const muteData = await muteResponse.json().catch(() => null) as { msg?: string; error?: string } | null;
              throw new Error(muteData?.msg || muteData?.error || "A connected student's microphone could not be muted.");
            }
          }

          if (metadata.microphoneAllowed !== true && microphoneTracks.length === 0) continue;
          metadata.microphoneAllowed = false;
        }

        const cameraAllowed = metadata.cameraAllowed === true;
        const allowedSources = cameraAllowed ? ["CAMERA"] : [];
        const updateResponse = await fetch(serverUrl + "/twirp/livekit.RoomService/UpdateParticipant", {
          method: "POST",
          headers: roomHeaders,
          body: JSON.stringify({
            room: session.room_name,
            identity,
            metadata: JSON.stringify(metadata),
            permission: {
              can_publish: allowedSources.length > 0,
              can_publish_sources: allowedSources,
              can_subscribe: true,
              can_publish_data: true,
            },
          }),
        });
        const updateData = await updateResponse.json().catch(() => null) as { msg?: string; error?: string } | null;
        if (!updateResponse.ok) {
          const action = enableMicrophones ? "allow" : "mute";
          throw new Error(updateData?.msg || updateData?.error || "Could not " + action + " the microphone for student " + identity + ".");
        }
        studentIdentities.push(identity);
      }

      return json({
        state: "ready",
        studentIdentities,
        updatedCount: studentIdentities.length,
        message: enableMicrophones
          ? studentIdentities.length
            ? "Microphone access is now allowed for " + studentIdentities.length + " connected student(s). Each student must turn on their own microphone."
            : "There are no connected students who still need microphone access."
          : studentIdentities.length
            ? "Microphones were muted and microphone access revoked for " + studentIdentities.length + " connected student(s). Students can raise their hand to request access again."
            : "No connected student microphones needed to be muted.",
      });
    }

    if (body.action === "setStudentMicrophone" || body.action === "setStudentMedia") {
      const mediaType = body.action === "setStudentMicrophone" ? "microphone" : body.mediaType;
      if (
        typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)
        || typeof body.studentId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.studentId)
        || typeof body.enabled !== "boolean"
        || (mediaType !== "camera" && mediaType !== "microphone")
      ) {
        return json({ error: "A valid lecture, student and camera or microphone permission are required." }, 400);
      }

      const { data: session, error: sessionError } = await admin
        .from("live_classroom_sessions")
        .select("id,lecture_id,room_name,scheduled_at,ends_at,status")
        .eq("lecture_id", body.lectureId)
        .maybeSingle();
      if (sessionError) throw sessionError;
      if (!session || session.status === "cancelled" || session.status === "ended") {
        return json({ error: "This classroom session is no longer active." }, 409);
      }
      if (Date.now() >= Date.parse(session.ends_at)) {
        return json({ error: "The scheduled lecture has ended." }, 409);
      }

      const { moduleRow, subject } = await loadLectureScope(admin, session.lecture_id);
      const allowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
      if (!allowed) return json({ error: "Only the assigned teacher or an administrator can manage student media permissions." }, 403);

      const { data: enrollments, error: enrollmentError } = await admin
        .from("enrollments")
        .select("id,status,access_starts_at,access_ends_at")
        .eq("student_id", body.studentId)
        .eq("batch_id", subject.batch_id)
        .in("status", ["active", "completed"]);
      if (enrollmentError) throw enrollmentError;
      const scheduledAt = Date.parse(session.scheduled_at);
      const enrolled = (enrollments ?? []).some((item) =>
        (!item.access_starts_at || Date.parse(item.access_starts_at) <= scheduledAt)
        && (!item.access_ends_at || Date.parse(item.access_ends_at) > scheduledAt)
      );
      if (!enrolled) return json({ error: "This participant is not enrolled in the lecture batch." }, 403);

      const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
      const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
      const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
      if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
        return json({ error: "LiveKit is not configured for student media permissions." }, 503);
      }

      const serverUrl = livekitUrl.replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
      const adminToken = await signServerToken(livekitApiKey, livekitApiSecret, {
        roomAdmin: true,
        room: session.room_name,
      });
      const roomHeaders = {
        Authorization: `Bearer ${adminToken}`,
        "Content-Type": "application/json",
      };

      const participantResponse = await fetch(`${serverUrl}/twirp/livekit.RoomService/GetParticipant`, {
        method: "POST",
        headers: roomHeaders,
        body: JSON.stringify({ room: session.room_name, identity: body.studentId }),
      });
      const participantInfo = await participantResponse.json().catch(() => null) as {
        metadata?: string;
        tracks?: Array<{ sid?: string; source?: string }>;
      } | null;
      if (!participantResponse.ok || !participantInfo) {
        return json({ error: "The student must be connected to this live classroom before media access can be changed." }, 409);
      }

      let participantMetadata: Record<string, unknown>;
      try {
        participantMetadata = JSON.parse(participantInfo.metadata || "{}") as Record<string, unknown>;
      } catch {
        return json({ error: "The participant role could not be verified." }, 403);
      }
      if (participantMetadata.recordingRole !== "student") {
        return json({ error: "Media permissions can only be changed for enrolled students." }, 403);
      }

      const metadataKey = mediaType === "camera" ? "cameraAllowed" : "microphoneAllowed";
      const trackSource = mediaType === "camera" ? "CAMERA" : "MICROPHONE";
      if (body.enabled === false) {
        const mediaTracks = (participantInfo.tracks ?? []).filter((track) =>
          track.source === trackSource && typeof track.sid === "string" && track.sid.length > 0
        );
        for (const track of mediaTracks) {
          const muteResponse = await fetch(`${serverUrl}/twirp/livekit.RoomService/MutePublishedTrack`, {
            method: "POST",
            headers: roomHeaders,
            body: JSON.stringify({
              room: session.room_name,
              identity: body.studentId,
              track_sid: track.sid,
              muted: true,
            }),
          });
          if (!muteResponse.ok) {
            const muteData = await muteResponse.json().catch(() => null) as { msg?: string; error?: string } | null;
            throw new Error(muteData?.msg || muteData?.error || `Could not mute the student's ${mediaType}.`);
          }
        }
      }

      participantMetadata[metadataKey] = body.enabled;
      const cameraAllowed = participantMetadata.cameraAllowed === true;
      const microphoneAllowed = participantMetadata.microphoneAllowed === true;
      const allowedSources: string[] = [];
      if (cameraAllowed) allowedSources.push("CAMERA");
      if (microphoneAllowed) allowedSources.push("MICROPHONE");
      const updateResponse = await fetch(`${serverUrl}/twirp/livekit.RoomService/UpdateParticipant`, {
        method: "POST",
        headers: roomHeaders,
        body: JSON.stringify({
          room: session.room_name,
          identity: body.studentId,
          metadata: JSON.stringify(participantMetadata),
          permission: { can_publish: allowedSources.length > 0, can_publish_sources: allowedSources, can_subscribe: true, can_publish_data: true },
        }),
      });
      const updateData = await updateResponse.json().catch(() => null) as { msg?: string; error?: string } | null;
      if (!updateResponse.ok) {
        throw new Error(updateData?.msg || updateData?.error || "LiveKit could not update the student's media permission.");
      }

      return json({
        state: "ready",
        studentIdentity: body.studentId,
        cameraAllowed,
        microphoneAllowed,
        message: body.enabled
          ? `The student's ${mediaType} is now allowed. They must turn it on themselves.`
          : `The student's ${mediaType} has been revoked and any active track was muted.`,
      });
    }

    if (typeof body.recordingId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.recordingId)) {
      return json({ error: "A valid recordingId is required." }, 400);
    }
    const { data: recording, error: recordingError } = await admin
      .from("live_classroom_recordings")
      .select("id,lecture_id,session_id,status,visibility,file_path,temporary_deleted_at")
      .eq("id", body.recordingId)
      .maybeSingle();
    if (recordingError) throw recordingError;
    if (!recording) return json({ error: "Recording not found." }, 404);

    const { data: session, error: sessionError } = await admin
      .from("live_classroom_sessions")
      .select("scheduled_at")
      .eq("id", recording.session_id)
      .maybeSingle();
    if (sessionError) throw sessionError;
    if (!session) return json({ error: "The associated classroom session was not found." }, 404);

    const { lecture, moduleRow, subject } = await loadLectureScope(admin, recording.lecture_id);
    const allowed = await canManageLecture(admin, user.id, subject.batch_id, moduleRow.subject_id, session.scheduled_at);
    if (!allowed) return json({ error: "You are not assigned to manage this lecture." }, 403);

    if (body.action === "download") {
      if (recording.status !== "ready" || !recording.file_path || recording.temporary_deleted_at) {
        return json({ error: "The temporary MP4 is not available for download." }, 409);
      }
      const { bucket, client } = getR2Config();
      const downloadUrl = await getSignedUrl(
        client,
        new GetObjectCommand({
          Bucket: bucket,
          Key: recording.file_path,
          ResponseContentType: "video/mp4",
          ResponseContentDisposition: `attachment; filename="statistics-lover-class-${recording.id}.mp4"`,
        }),
        { expiresIn: 15 * 60 },
      );
      return json({ downloadUrl, expiresInSeconds: 900 });
    }

    if (body.action === "deleteTemporary" || body.action === "forceDeleteTemporary") {
      if (recording.status !== "ready" || !recording.file_path) {
        return json({ error: "Only a completed MP4 can be deleted from temporary storage." }, 409);
      }
      if (recording.temporary_deleted_at) {
        return json({ state: "deleted", recordingId: recording.id });
      }

      if (body.action === "deleteTemporary") {
        const { data: savedWatchSource, error: watchSourceError } = await admin
          .from("lecture_delivery_sources")
          .select("provider,provider_reference")
          .eq("lecture_id", recording.lecture_id)
          .eq("action_kind", "watch")
          .maybeSingle();
        if (watchSourceError) throw watchSourceError;
        if (savedWatchSource?.provider !== "google_drive"
          || !savedWatchSource.provider_reference.startsWith("https://drive.google.com/file/d/")) {
          return json({
            error: "Save a valid Google Drive Watch recording link first. Use Force delete only when you are sure you no longer need the temporary MP4.",
            requiresForceConfirmation: true,
          }, 409);
        }
      }

      // Both regular deletion (after Drive link save) and explicit force deletion
      // use this same authorized path. Force deletion only bypasses the Drive-link
      // prerequisite; it never bypasses authentication, lecture assignment,
      // recording readiness, or the completed-recording requirement above.
      const { bucket, client } = getR2Config();
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: recording.file_path }));
      const { error: deleteUpdateError } = await admin.from("live_classroom_recordings")
        .update({ temporary_deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("id", recording.id)
        .is("temporary_deleted_at", null);
      if (deleteUpdateError) throw deleteUpdateError;
      return json({ state: "deleted", recordingId: recording.id, forced: body.action === "forceDeleteTemporary" });
    }

    if (body.action === "publish") {
      if (recording.status !== "ready") return json({ error: "Only fully processed recordings can be published." }, 409);
      if (lecture.status !== "published") return json({ error: "Publish the lecture before publishing its recording." }, 409);
      const { error } = await admin.from("live_classroom_recordings").update({
        visibility: "published",
        published_by: user.id,
        published_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }).eq("id", recording.id);
      if (error) throw error;
      return json({ state: "published", recordingId: recording.id });
    }

    const { error } = await admin.from("live_classroom_recordings").update({
      visibility: "draft",
      published_by: null,
      published_at: null,
      updated_at: new Date().toISOString(),
    }).eq("id", recording.id);
    if (error) throw error;
    return json({ state: "draft", recordingId: recording.id });
  } catch (error) {
    console.error("livekit-recording failed", error instanceof Error ? error.message : error);
    return json({ error: errorText(error) }, 500);
  }
});
