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

function requiredEnv(name: string) {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(`${name} is not configured`);
  return value;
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
    const supabaseUrl = requiredEnv("SUPABASE_URL");
    const anonKey = requiredEnv("SUPABASE_ANON_KEY");
    const serviceRoleKey = requiredEnv("SUPABASE_SERVICE_ROLE_KEY");
    const livekitUrl = requiredEnv("LIVEKIT_URL");
    const livekitApiKey = requiredEnv("LIVEKIT_API_KEY");
    const livekitApiSecret = requiredEnv("LIVEKIT_API_SECRET");

    const authorization = req.headers.get("authorization")?.trim() ?? "";
    const bearer = /^Bearer\s+(\S+)$/i.exec(authorization);
    if (!bearer) return json({ error: "Authentication required" }, 401);

    const verifier = createClient(supabaseUrl, anonKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: authData, error: authError } = await verifier.auth.getUser(bearer[1]);
    if (authError || !authData.user) return json({ error: "Your login session could not be verified. Sign in again." }, 401);
    const user = authData.user;

    const body = await req.json().catch(() => null) as { lectureId?: unknown } | null;
    if (!body || typeof body.lectureId !== "string" || !/^[0-9a-f-]{36}$/i.test(body.lectureId)) {
      return json({ error: "A valid lectureId is required." }, 400);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data: session, error: sessionError } = await admin.from("live_classroom_sessions")
      .select("id,lecture_id,room_name,scheduled_at,duration_minutes,join_opens_at,ends_at,status")
      .eq("lecture_id", body.lectureId).maybeSingle();
    if (sessionError) throw sessionError;
    if (!session || session.status === "cancelled") return json({ error: "This lecture has no scheduled live classroom.", code: "not_scheduled" }, 404);

    const now = Date.now();
    const opensAt = Date.parse(session.join_opens_at);
    const endsAt = Date.parse(session.ends_at);
    const scheduledAt = Date.parse(session.scheduled_at);
    if (now < opensAt) {
      return json({
        state: "scheduled",
        lectureId: session.lecture_id,
        joinOpensAt: session.join_opens_at,
        scheduledAt: session.scheduled_at,
        endsAt: session.ends_at,
        minutesUntilOpen: Math.max(0, Math.ceil((opensAt - now) / 60000)),
      });
    }
    if (now >= endsAt || session.status === "ended") {
      return json({ state: "ended", lectureId: session.lecture_id, scheduledAt: session.scheduled_at, endsAt: session.ends_at }, 410);
    }

    const { data: lecture, error: lectureError } = await admin.from("lectures")
      .select("id,module_id,title,delivery_mode,status").eq("id", session.lecture_id).maybeSingle();
    if (lectureError) throw lectureError;
    if (!lecture || !["live", "hybrid"].includes(lecture.delivery_mode) || !["scheduled", "live", "published"].includes(lecture.status)) {
      return json({ error: "This live classroom is not available.", code: "unavailable" }, 403);
    }
    const { data: moduleRow, error: moduleError } = await admin.from("modules")
      .select("subject_id").eq("id", lecture.module_id).maybeSingle();
    if (moduleError) throw moduleError;
    if (!moduleRow) return json({ error: "Lecture scope could not be verified." }, 403);
    const { data: subject, error: subjectError } = await admin.from("subjects")
      .select("batch_id").eq("id", moduleRow.subject_id).maybeSingle();
    if (subjectError) throw subjectError;
    if (!subject?.batch_id) return json({ error: "Lecture batch could not be verified." }, 403);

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
        .select("id,starts_at,ends_at").eq("teacher_id", user.id).eq("batch_id", subject.batch_id).eq("is_active", true);
      if (assignmentError) throw assignmentError;
      staffAllowed = (assignments ?? []).some((item) =>
        (!item.starts_at || Date.parse(item.starts_at) <= scheduledAt) &&
        (!item.ends_at || Date.parse(item.ends_at) > scheduledAt)
      );
    }
    if (!enrolled && !staffAllowed) return json({ error: "You are not enrolled or assigned to this lecture.", code: "not_authorized" }, 403);

    const { data: profile, error: profileError } = await admin.from("profiles")
      .select("full_name").eq("id", user.id).maybeSingle();
    if (profileError) throw profileError;

    const expiry = Math.floor(Math.min(endsAt, now + 60 * 60 * 1000) / 1000);
    const issuedAt = Math.floor(now / 1000);
    const claims: Record<string, unknown> = {
      iss: livekitApiKey,
      sub: user.id,
      name: profile?.full_name || (staffAllowed ? "Teacher" : "Student"),
      nbf: issuedAt - 5,
      exp: expiry,
      video: {
        room: session.room_name,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: true,
        ...(staffAllowed ? { roomAdmin: true } : {}),
      },
    };
    const participantToken = await signToken(livekitApiKey, livekitApiSecret, claims);
    return json({
      state: "open",
      serverUrl: livekitUrl,
      participantToken,
      roomName: session.room_name,
      lectureTitle: lecture.title,
      scheduledAt: session.scheduled_at,
      endsAt: session.ends_at,
      participantName: profile?.full_name || "Participant",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unexpected live classroom error";
    if (message.includes("LIVEKIT_")) return json({ error: "LiveKit is not configured for this Development environment yet.", code: "provider_not_configured" }, 503);
    console.error("livekit-token failed", message);
    return json({ error: "We could not prepare the live classroom. Please retry." }, 500);
  }
});
