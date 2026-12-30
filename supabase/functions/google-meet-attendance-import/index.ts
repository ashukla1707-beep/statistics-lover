import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

type ParticipantInput = { email: string; joined_at: string; duration_seconds: number };

const corsHeaders = {
  "access-control-allow-headers": "content-type, x-statistics-lover-secret",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-origin": "*",
  "content-type": "application/json; charset=utf-8",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: corsHeaders });

function validUuid(value: unknown): value is string {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const importSecret = Deno.env.get("GOOGLE_MEET_ATTENDANCE_IMPORT_SECRET");
  if (!importSecret) return json({ error: "The Google Meet attendance importer secret has not been configured." }, 503);
  if ((request.headers.get("x-statistics-lover-secret") ?? "") !== importSecret) {
    return json({ error: "Invalid attendance import credential." }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) return json({ error: "The Supabase service configuration is unavailable." }, 500);

  const body = await request.json().catch(() => null) as {
    lecture_id?: unknown; report_id?: unknown; participants?: unknown;
  } | null;
  if (!body || !validUuid(body.lecture_id)) return json({ error: "A valid lecture_id is required." }, 400);
  if (typeof body.report_id !== "string" || body.report_id.trim().length < 1 || body.report_id.length > 240) {
    return json({ error: "A Google Meet report_id is required." }, 400);
  }
  if (!Array.isArray(body.participants) || body.participants.length > 1000) {
    return json({ error: "participants must be an array containing at most 1,000 rows." }, 400);
  }

  const participants: ParticipantInput[] = [];
  for (const item of body.participants) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Record<string, unknown>;
    const email = typeof raw.email === "string" ? raw.email.trim().toLowerCase() : "";
    const joinedAt = typeof raw.joined_at === "string" ? raw.joined_at : "";
    const duration = Number(raw.duration_seconds);
    const parsedDate = Date.parse(joinedAt);
    if (!email || email.length > 320 || !joinedAt || !Number.isFinite(parsedDate)) continue;
    if (!Number.isInteger(duration) || duration < 0 || duration > 86400) continue;
    participants.push({ email, joined_at: new Date(parsedDate).toISOString(), duration_seconds: duration });
  }

  const client = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await client.rpc("import_google_meet_attendance", {
    target_lecture: body.lecture_id,
    target_report_id: body.report_id.trim(),
    target_participants: participants,
  });
  if (error) {
    const duplicate = /already been imported/i.test(error.message);
    return json({ error: error.message }, duplicate ? 409 : 422);
  }

  const result = (data as Array<Record<string, number>> | null)?.[0] ?? {};
  return json({
    imported: true, lecture_id: body.lecture_id, report_id: body.report_id,
    participant_rows: participants.length,
    roster_count: Number(result.roster_count ?? 0),
    matched_count: Number(result.matched_count ?? 0),
    updated_count: Number(result.updated_count ?? 0),
    manual_override_count: Number(result.manual_override_count ?? 0),
  });
});
