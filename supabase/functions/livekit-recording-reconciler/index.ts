import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { DeleteObjectCommand, HeadObjectCommand, S3Client } from "npm:@aws-sdk/client-s3@3";

const encoder = new TextEncoder();
const MAX_RECORDINGS_PER_RUN = 25;
const STOP_RETRY_MS = 2 * 60 * 1000;
const FINALIZATION_GRACE_MS = 10 * 60 * 1000;
const START_GRACE_MS = 3 * 60 * 1000;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function toHex(bytes: Uint8Array) {
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join("");
}

async function hashToken(token: string) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(token))));
}

function toServerUrl(value: string) {
  return value.trim().replace(/^wss:/i, "https:").replace(/^ws:/i, "http:").replace(/\/$/, "");
}

function toBase64Url(value: Uint8Array) {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function signLiveKitToken(apiKey: string, apiSecret: string, subject: string, video: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  const header = toBase64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const claims = { iss: apiKey, sub: subject, nbf: now - 5, exp: now + 5 * 60, video };
  const payload = toBase64Url(encoder.encode(JSON.stringify(claims)));
  const input = header + "." + payload;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(input)));
  return input + "." + toBase64Url(signature);
}

function getR2Client() {
  const endpoint = Deno.env.get("R2_ENDPOINT")?.trim().replace(/\/$/, "");
  const accessKeyId = Deno.env.get("R2_ACCESS_KEY_ID")?.trim();
  const secretAccessKey = Deno.env.get("R2_SECRET_ACCESS_KEY")?.trim();
  const bucket = Deno.env.get("R2_BUCKET_NAME")?.trim();
  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) {
    throw new Error("Temporary R2 recording storage is not configured.");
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

async function headRecording(r2: ReturnType<typeof getR2Client>, key: string): Promise<{ exists: boolean; size?: number }> {
  try {
    const result = await r2.client.send(new HeadObjectCommand({ Bucket: r2.bucket, Key: key }));
    return {
      exists: typeof result.ContentLength === "number" && result.ContentLength > 0,
      size: typeof result.ContentLength === "number" ? result.ContentLength : undefined,
    };
  } catch (cause) {
    const error = cause as { name?: string; $metadata?: { httpStatusCode?: number } };
    if (error.name === "NotFound" || error.name === "NoSuchKey" || error.$metadata?.httpStatusCode === 404) {
      return { exists: false };
    }
    throw cause;
  }
}

async function deleteTemporaryMp4WhenDriveLinkExists(
  admin: ReturnType<typeof createClient>,
  r2: ReturnType<typeof getR2Client>,
  recording: { id: string; lecture_id: string; file_path: string | null; temporary_deleted_at?: string | null },
) {
  if (!recording.file_path || recording.temporary_deleted_at) return false

  const { data: watchSource, error: sourceError } = await admin
    .from("lecture_delivery_sources")
    .select("provider,provider_reference")
    .eq("lecture_id", recording.lecture_id)
    .eq("action_kind", "watch")
    .maybeSingle()
  if (sourceError) throw sourceError
  if (watchSource?.provider !== "google_drive"
    || !watchSource.provider_reference.startsWith("https://drive.google.com/file/d/")) {
    return false
  }

  await r2.client.send(new DeleteObjectCommand({ Bucket: r2.bucket, Key: recording.file_path }))
  const deletedAt = new Date().toISOString()
  const { error: updateError } = await admin.from("live_classroom_recordings")
    .update({ temporary_deleted_at: deletedAt, updated_at: deletedAt })
    .eq("id", recording.id)
    .is("temporary_deleted_at", null)
  if (updateError) throw updateError
  return true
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

async function listRoomEgress(
  serverUrl: string,
  headers: Record<string, string>,
  roomName: string,
  egressId: string,
) {
  const response = await fetch(serverUrl + "/twirp/livekit.Egress/ListEgress", {
    method: "POST",
    headers,
    body: JSON.stringify({ room_name: roomName }),
  });
  const payload = await response.json().catch(() => null) as {
    items?: Array<{ egress_id?: string; status?: string | number; details?: string; error?: string; error_code?: number }>;
    msg?: string;
    error?: string;
  } | null;
  if (!response.ok || !payload) {
    throw new Error(payload?.msg || payload?.error || "LiveKit could not list active Egress sessions.");
  }
  const info = (payload.items ?? []).find((item) => item.egress_id === egressId);
  return info ? { ...info, normalizedStatus: normalizeEgressStatus(info.status) } : null;
}

async function requestStopEgress(serverUrl: string, headers: Record<string, string>, egressId: string) {
  const response = await fetch(serverUrl + "/twirp/livekit.Egress/StopEgress", {
    method: "POST",
    headers,
    body: JSON.stringify({ egress_id: egressId }),
  });
  const payload = await response.json().catch(() => null) as { status?: string | number; msg?: string; error?: string } | null;
  if (!response.ok) {
    throw new Error(payload?.msg || payload?.error || "LiveKit Egress stop returned HTTP " + response.status + ".");
  }
  return payload;
}

async function closeRoom(serverUrl: string, apiKey: string, apiSecret: string, roomName: string) {
  const token = await signLiveKitToken(apiKey, apiSecret, "statistics-lover-recording-cleanup-" + roomName, {
    roomAdmin: true,
    roomCreate: true,
    room: roomName,
  });
  const response = await fetch(serverUrl + "/twirp/livekit.RoomService/DeleteRoom", {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ room: roomName }),
  });
  if (!response.ok && response.status !== 404) {
    const payload = await response.json().catch(() => null) as { msg?: string; error?: string } | null;
    throw new Error(payload?.msg || payload?.error || "LiveKit could not close the finalized classroom room.");
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
    const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
    const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
    if (!supabaseUrl || !serviceRoleKey || !livekitUrl || !livekitApiKey || !livekitApiSecret) {
      throw new Error("The recording reconciler environment is incomplete.");
    }

    const authorization = req.headers.get("authorization")?.trim() ?? "";
    const bearer = /^Bearer\s+([a-f0-9]{64})$/i.exec(authorization);
    if (!bearer) return json({ error: "Unauthorized" }, 401);

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const tokenHash = await hashToken(bearer[1]);
    const { data: authorized, error: authorizationError } = await admin.rpc(
      "validate_livekit_recording_reconciler_token",
      { target_token_hash: tokenHash },
    );
    if (authorizationError) throw authorizationError;
    if (authorized !== true) return json({ error: "Unauthorized" }, 401);

    const now = Date.now();
    const r2 = getR2Client();

    // Also sweep already-finalized files: the Drive URL may be saved before
    // Egress completes or after staff has closed the admin page.
    const { data: readyTemporaryRecordings, error: readyRecordingsError } = await admin
      .from("live_classroom_recordings")
      .select("id,lecture_id,file_path,temporary_deleted_at")
      .eq("status", "ready")
      .not("file_path", "is", null)
      .is("temporary_deleted_at", null)
      .limit(100);
    if (readyRecordingsError) throw readyRecordingsError;

    let replacedByDrive = 0;
    const cleanupErrors: string[] = [];
    for (const recording of readyTemporaryRecordings ?? []) {
      try {
        if (await deleteTemporaryMp4WhenDriveLinkExists(admin, r2, recording)) replacedByDrive += 1;
      } catch (cause) {
        cleanupErrors.push(recording.id + ": automatic Drive replacement cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 160));
      }
    }

    const { data: sessions, error: sessionError } = await admin
      .from("live_classroom_sessions")
      .select("id,lecture_id,room_name,status,ends_at,finalized_at")
      .or("status.eq.ended,status.eq.cancelled,ends_at.lte." + new Date(now).toISOString())
      .limit(200);
    if (sessionError) throw sessionError;
    const sessionById = new Map((sessions ?? []).map((session) => [session.id, session]));
    const sessionIds = [...sessionById.keys()];
    if (sessionIds.length === 0) {
      return json({ ok: cleanupErrors.length === 0, checked: 0, stopRequested: 0, finalized: 0, failed: 0, pending: 0, replacedByDrive, errors: cleanupErrors.slice(0, 10) });
    }

    const { data: recordings, error: recordingError } = await admin
      .from("live_classroom_recordings")
      .select("id,lecture_id,session_id,egress_id,status,provider_status,file_path,temporary_deleted_at,started_at,ended_at,updated_at")
      .in("session_id", sessionIds)
      .in("status", ["starting", "recording", "processing"])
      .order("updated_at", { ascending: true })
      .limit(MAX_RECORDINGS_PER_RUN);
    if (recordingError) throw recordingError;

    if (!recordings?.length) {
      return json({ ok: cleanupErrors.length === 0, checked: 0, stopRequested: 0, finalized: 0, failed: 0, pending: 0, replacedByDrive, errors: cleanupErrors.slice(0, 10) });
    }
    const serverUrl = toServerUrl(livekitUrl);
    const egressToken = await signLiveKitToken(livekitApiKey, livekitApiSecret, "statistics-lover-recording-reconciler", { roomRecord: true });
    const livekitHeaders = {
      Authorization: "Bearer " + egressToken,
      "Content-Type": "application/json",
    };

    let stopRequested = 0;
    let finalized = 0;
    let failed = 0;
    let pending = 0;
    const errors: string[] = [...cleanupErrors];

    for (const recording of recordings) {
      const session = sessionById.get(recording.session_id);
      if (!session) continue;
      const updatedAt = Date.parse(recording.updated_at || recording.started_at || "");
      const startedAt = Date.parse(recording.started_at || recording.updated_at || "");
      const endedAt = Date.parse(session.finalized_at || session.ends_at || "");
      const stopCoolingDown = recording.provider_status === "EGRESS_STOP_REQUESTED"
        && Number.isFinite(updatedAt)
        && now - updatedAt < STOP_RETRY_MS;

      try {
        if (recording.status === "processing") {
          if (!recording.file_path) throw new Error("The recording has no expected R2 object path.");
          const file = await headRecording(r2, recording.file_path);
          if (file.exists) {
            const { error } = await admin.from("live_classroom_recordings")
              .update({
                status: "ready",
                provider_status: "EGRESS_COMPLETE",
                ended_at: recording.ended_at || new Date().toISOString(),
                file_size_bytes: file.size ?? null,
                failure_reason: null,
                updated_at: new Date().toISOString(),
              })
              .eq("id", recording.id)
              .eq("status", "processing");
            if (error) throw error;
            finalized += 1;
            try {
              if (await deleteTemporaryMp4WhenDriveLinkExists(admin, r2, recording)) replacedByDrive += 1;
            } catch (cause) {
              errors.push(recording.id + ": automatic Drive replacement cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 160));
            }
            try {
              await closeRoom(serverUrl, livekitApiKey, livekitApiSecret, session.room_name);
            } catch (cause) {
              errors.push(recording.id + ": room cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 150));
            }
            continue;
          }
          if (Number.isFinite(endedAt) && now - endedAt >= FINALIZATION_GRACE_MS) {
            const { error } = await admin.from("live_classroom_recordings")
              .update({
                status: "failed",
                provider_status: "EGRESS_COMPLETE_FILE_MISSING",
                failure_reason: "LiveKit reported that recording ended, but the MP4 was not found in temporary R2 storage after the finalization grace period.",
                updated_at: new Date().toISOString(),
              })
              .eq("id", recording.id)
              .eq("status", "processing");
            if (error) throw error;
            failed += 1;
            try {
              await closeRoom(serverUrl, livekitApiKey, livekitApiSecret, session.room_name);
            } catch (cause) {
              errors.push(recording.id + ": room cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 150));
            }
          } else {
            pending += 1;
          }
          continue;
        }

        if (!recording.egress_id) {
          if (Number.isFinite(startedAt) && now - startedAt >= START_GRACE_MS) {
            const { error } = await admin.from("live_classroom_recordings")
              .update({
                status: "failed",
                provider_status: "EGRESS_ID_MISSING",
                ended_at: new Date().toISOString(),
                failure_reason: "The recording was created, but LiveKit did not return an Egress ID.",
                updated_at: new Date().toISOString(),
              })
              .eq("id", recording.id)
              .in("status", ["starting", "recording"]);
            if (error) throw error;
            failed += 1;
            try {
              await closeRoom(serverUrl, livekitApiKey, livekitApiSecret, session.room_name);
            } catch (cause) {
              errors.push(recording.id + ": room cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 150));
            }
          } else {
            pending += 1;
          }
          continue;
        }

        const egress = await listRoomEgress(serverUrl, livekitHeaders, session.room_name, recording.egress_id);
        if (!egress) {
          if (!recording.file_path) throw new Error("The recording has no expected R2 object path.");
          const file = await headRecording(r2, recording.file_path);
          if (file.exists) {
            const { error } = await admin.from("live_classroom_recordings")
              .update({
                status: "ready",
                provider_status: "EGRESS_COMPLETE",
                ended_at: recording.ended_at || new Date().toISOString(),
                file_size_bytes: file.size ?? null,
                failure_reason: null,
                updated_at: new Date().toISOString(),
              })
              .eq("id", recording.id)
              .in("status", ["starting", "recording", "processing"]);
            if (error) throw error;
            finalized += 1;
            try {
              if (await deleteTemporaryMp4WhenDriveLinkExists(admin, r2, recording)) replacedByDrive += 1;
            } catch (cause) {
              errors.push(recording.id + ": automatic Drive replacement cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 160));
            }
            try {
              await closeRoom(serverUrl, livekitApiKey, livekitApiSecret, session.room_name);
            } catch (cause) {
              errors.push(recording.id + ": room cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 150));
            }
          } else if (Number.isFinite(endedAt) && now - endedAt >= FINALIZATION_GRACE_MS) {
            const { error } = await admin.from("live_classroom_recordings")
              .update({
                status: "failed",
                provider_status: "EGRESS_NOT_ACTIVE_FILE_MISSING",
                ended_at: recording.ended_at || new Date().toISOString(),
                failure_reason: "LiveKit no longer lists this Egress as active, but the completed MP4 was not found in temporary R2 storage.",
                updated_at: new Date().toISOString(),
              })
              .eq("id", recording.id)
              .in("status", ["starting", "recording", "processing"]);
            if (error) throw error;
            failed += 1;
            try {
              await closeRoom(serverUrl, livekitApiKey, livekitApiSecret, session.room_name);
            } catch (cause) {
              errors.push(recording.id + ": room cleanup: " + (cause instanceof Error ? cause.message : "unknown error").slice(0, 150));
            }
          } else {
            pending += 1;
          }
          continue;
        }

        if (egress.normalizedStatus === "EGRESS_STARTING") {
          pending += 1;
          continue;
        }

        if (egress.normalizedStatus === "EGRESS_ENDING") {
          if (recording.provider_status !== "EGRESS_STOP_REQUESTED") {
            await admin.from("live_classroom_recordings")
              .update({ provider_status: "EGRESS_STOP_REQUESTED" })
              .eq("id", recording.id)
              .in("status", ["starting", "recording"]);
          }
          pending += 1;
          continue;
        }

        if (egress.normalizedStatus !== "EGRESS_ACTIVE") {
          pending += 1;
          continue;
        }

        if (stopCoolingDown) {
          pending += 1;
          continue;
        }

        await requestStopEgress(serverUrl, livekitHeaders, recording.egress_id);
        const { error } = await admin.from("live_classroom_recordings")
          .update({
            provider_status: "EGRESS_STOP_REQUESTED",
            updated_at: new Date().toISOString(),
          })
          .eq("id", recording.id)
          .in("status", ["starting", "recording"]);
        if (error) throw error;
        stopRequested += 1;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : "Unknown reconciliation error";
        errors.push(recording.id + ": " + message.slice(0, 180));
        pending += 1;
      }
    }

    return json({
      ok: errors.length === 0,
      checked: recordings.length,
      stopRequested,
      finalized,
      failed,
      pending,
      replacedByDrive,
      errors: errors.slice(0, 10),
    });
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : "Recording reconciliation failed.";
    console.error("livekit-recording-reconciler failed", message);
    return json({ error: message }, 500);
  }
});
