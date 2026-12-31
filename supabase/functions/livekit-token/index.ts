import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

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

async function signToken(apiKey: string, apiSecret: string, claims: Record<string, unknown>) {
  const header = base64Url(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = base64Url(encoder.encode(JSON.stringify(claims)));
  const signingInput = `${header}.${payload}`;
  const key = await crypto.subtle.importKey("raw", encoder.encode(apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput)));
  return `${signingInput}.${base64Url(signature)}`;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    if (!supabaseUrl || !anonKey || !serviceRoleKey) throw new Error("Supabase function environment is incomplete");

    const authorization = req.headers.get("authorization")?.trim() ?? "";
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!bearer) return json({ error: "Authentication required" }, 401);

    const authResponse = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        apikey: anonKey,
        Authorization: authorization,
        accept: "application/json",
      },
    });
    if (!authResponse.ok) {
      const authErrorText = await authResponse.text().catch(() => "");
      console.error("livekit-token authentication failed", authResponse.status, authErrorText.slice(0, 240));
      return json({ error: "Your login session could not be verified. Sign in again." }, 401);
    }
    const user = await authResponse.json() as { id?: string; email?: string; user_metadata?: Record<string, unknown> };
    if (!user.id) return json({ error: "Your login session could not be verified. Sign in again." }, 401);
    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

    const body = await req.json().catch(() => null) as { lectureId?: unknown; issueToken?: unknown } | null;
    if (!body || typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)) {
      return json({ error: "A valid lectureId is required." }, 400);
    }

    const { data: session, error: sessionError } = await admin.from("live_classroom_sessions")
      .select("id,lecture_id,room_name,scheduled_at,duration_minutes,join_opens_at,ends_at,status")
      .eq("lecture_id", body.lectureId).maybeSingle();
    if (sessionError) throw sessionError;
    if (!session || session.status === "cancelled") {
      return json({ state: "unavailable", lectureId: body.lectureId, error: "This lecture has no scheduled live classroom." });
    }

    const { data: lecture, error: lectureError } = await admin.from("lectures")
      .select("id,module_id,title,delivery_mode,status").eq("id", session.lecture_id).maybeSingle();
    if (lectureError) throw lectureError;
    if (!lecture || !["live", "hybrid"].includes(lecture.delivery_mode) || !["scheduled", "live", "published"].includes(lecture.status)) {
      return json({ state: "unavailable", lectureId: session.lecture_id, error: "This live classroom is not available." });
    }
    const { data: moduleRow, error: moduleError } = await admin.from("modules")
      .select("subject_id").eq("id", lecture.module_id).maybeSingle();
    if (moduleError) throw moduleError;
    if (!moduleRow) return json({ state: "unavailable", lectureId: session.lecture_id, error: "Lecture scope could not be verified." });
    const { data: subject, error: subjectError } = await admin.from("subjects")
      .select("batch_id").eq("id", moduleRow.subject_id).maybeSingle();
    if (subjectError) throw subjectError;
    if (!subject?.batch_id) return json({ state: "unavailable", lectureId: session.lecture_id, error: "Lecture batch could not be verified." });

    const scheduledAt = Date.parse(session.scheduled_at);
    const endsAt = Date.parse(session.ends_at);
    const opensAt = Date.parse(session.join_opens_at);
    const { data: enrollments, error: enrollmentError } = await admin.from("enrollments")
      .select("id,status,access_starts_at,access_ends_at")
      .eq("student_id", user.id).eq("batch_id", subject.batch_id).in("status", ["active", "completed"]);
    if (enrollmentError) throw enrollmentError;
    const enrolled = (enrollments ?? []).find((item) =>
      (!item.access_starts_at || Date.parse(item.access_starts_at) <= scheduledAt) &&
      (!item.access_ends_at || Date.parse(item.access_ends_at) > scheduledAt)
    );

    const { data: roles, error: roleError } = await admin.from("user_roles")
      .select("role").eq("user_id", user.id);
    if (roleError) throw roleError;
    const roleNames = (roles ?? []).map((item) => item.role as string);
    let staffAllowed = roleNames.includes("admin") || roleNames.includes("owner");
    if (!staffAllowed && roleNames.includes("teacher")) {
      const { data: assignments, error: assignmentError } = await admin.from("teacher_assignments")
        .select("id,subject_id,starts_at,ends_at")
        .eq("teacher_id", user.id).eq("batch_id", subject.batch_id).eq("is_active", true);
      if (assignmentError) throw assignmentError;
      staffAllowed = (assignments ?? []).some((item) =>
        (!item.subject_id || item.subject_id === moduleRow.subject_id) &&
        (!item.starts_at || Date.parse(item.starts_at) <= scheduledAt) &&
        (!item.ends_at || Date.parse(item.ends_at) > scheduledAt)
      );
    }
    if (!enrolled && !staffAllowed) {
      return json({ state: "unavailable", lectureId: session.lecture_id, error: "You are not enrolled or assigned to this lecture." }, 403);
    }

    const { data: activeRecording, error: recordingError } = await admin
      .from("live_classroom_recordings")
      .select("status")
      .eq("session_id", session.id)
      .in("status", ["starting", "recording", "processing"])
      .maybeSingle();
    if (recordingError) throw recordingError;

    const common = {
      lectureId: session.lecture_id,
      lectureTitle: lecture.title,
      scheduledAt: session.scheduled_at,
      joinOpensAt: session.join_opens_at,
      endsAt: session.ends_at,
      roomName: session.room_name,
      canManageRecording: staffAllowed,
      recordingState: activeRecording?.status ?? null,
    };
    const now = Date.now();
    if (now < opensAt) {
      return json({
        ...common,
        state: "scheduled",
        minutesUntilOpen: Math.max(0, Math.ceil((opensAt - now) / 60000)),
      });
    }
    if (now >= endsAt || session.status === "ended" || session.status === "cancelled") return json({ ...common, state: "ended" });

    if (body.issueToken !== true) return json({ ...common, state: "open" });

    const livekitUrl = Deno.env.get("LIVEKIT_URL")?.trim();
    const livekitApiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
    const livekitApiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
    if (!livekitUrl || !livekitApiKey || !livekitApiSecret) {
      return json({ ...common, state: "open", error: "LiveKit is not configured for this Development environment yet." });
    }

    const { data: profile, error: profileError } = await admin.from("profiles")
      .select("full_name").eq("id", user.id).maybeSingle();
    if (profileError) throw profileError;
    const expiry = Math.floor(Math.min(endsAt, now + 60 * 60 * 1000) / 1000);
    const claims: Record<string, unknown> = {
      iss: livekitApiKey,
      sub: user.id,
      name: profile?.full_name || (staffAllowed ? "Teacher" : "Student"),
      metadata: JSON.stringify({
        recordingRole: staffAllowed ? "teacher" : "student",
        cameraAllowed: staffAllowed,
        microphoneAllowed: staffAllowed,
      }),
      nbf: Math.floor(now / 1000) - 5,
      exp: expiry,
      video: {
        room: session.room_name,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        canUpdateOwnMetadata: false,
        // Student camera and microphone publishing are both locked until an authorized teacher grants access.
        ...(!staffAllowed ? { canPublishSources: [] } : {}),
        ...(staffAllowed ? { roomAdmin: true } : {}),
      },
    };
    const participantToken = await signToken(livekitApiKey, livekitApiSecret, claims);
    return json({
      ...common,
      state: "open",
      serverUrl: livekitUrl,
      participantToken,
      participantName: profile?.full_name || "Participant",
    });
  } catch (error) {
    console.error("livekit-token failed", error instanceof Error ? error.message : error);
    return json({ error: "We could not prepare the live classroom. Please retry." }, 500);
  }
});
