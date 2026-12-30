import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const encoder = new TextEncoder();

function decodeBase64Url(value: string) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

function toBase64(value: ArrayBuffer) {
  return btoa(String.fromCharCode(...new Uint8Array(value)));
}

async function verifyLiveKitWebhook(rawBody: string, authorization: string, apiKey: string, apiSecret: string): Promise<{ valid: boolean; reason: string }> {
  const match = /^Bearer\s+([^.]+)\.([^.]+)\.([^.]+)$/i.exec(authorization);
  if (!match) return { valid: false, reason: "authorization_format" };
  const [, encodedHeader, encodedPayload, encodedSignature] = match;
  let header: Record<string, unknown>;
  let claims: Record<string, unknown>;
  try {
    header = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedHeader)));
    claims = JSON.parse(new TextDecoder().decode(decodeBase64Url(encodedPayload)));
  } catch {
    return { valid: false, reason: "jwt_decode" };
  }
  if (header.alg !== "HS256") return { valid: false, reason: "jwt_algorithm" };
  if (claims.iss !== apiKey) return { valid: false, reason: "api_key_mismatch" };
  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== "number" || claims.exp + 10 <= now) return { valid: false, reason: "jwt_expired_or_missing_exp" };
  if (typeof claims.nbf === "number" && claims.nbf > now + 10) return { valid: false, reason: "jwt_not_yet_valid" };
  const digest = toBase64(await crypto.subtle.digest("SHA-256", encoder.encode(rawBody)));
  if (claims.sha256 !== digest) return { valid: false, reason: "body_checksum_mismatch" };

  const key = await crypto.subtle.importKey("raw", encoder.encode(apiSecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const signatureValid = await crypto.subtle.verify(
    "HMAC",
    key,
    decodeBase64Url(encodedSignature),
    encoder.encode(`${encodedHeader}.${encodedPayload}`),
  );
  return signatureValid ? { valid: true, reason: "ok" } : { valid: false, reason: "jwt_signature_mismatch" };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("Method not allowed", { status: 405 });
  try {
    const apiKey = Deno.env.get("LIVEKIT_API_KEY")?.trim();
    const apiSecret = Deno.env.get("LIVEKIT_API_SECRET")?.trim();
    const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
    if (!apiKey || !apiSecret || !supabaseUrl || !serviceRoleKey) return new Response("LiveKit webhook is not configured", { status: 503 });

    const rawBody = await req.text();
    const authorization = req.headers.get("authorization") ?? "";
    const tokenPart = authorization.replace(/^Bearer\\s+/i, "");
    const authorizationShape = { present: authorization.length > 0, scheme: authorization.split(/\\s+/, 1)[0] || "missing", tokenLength: tokenPart.length, dotCount: (tokenPart.match(/\\./g) ?? []).length, contentType: req.headers.get("content-type") ?? "missing" };
    const verification = await verifyLiveKitWebhook(rawBody, authorization, apiKey, apiSecret);
    if (!verification.valid) {
      console.warn("livekit-webhook verification rejected", { reason: verification.reason, authorizationShape });
      return new Response("Invalid LiveKit webhook signature", { status: 401 });
    }

    const event = JSON.parse(rawBody) as {
      id?: string;
      event?: string;
      createdAt?: number | string;
      room?: { name?: string };
      participant?: { identity?: string; sid?: string };
    };
    if (!event.id || !event.event) return new Response("Malformed LiveKit event", { status: 400 });

    const createdAt = Number(event.createdAt);
    const occurredAt = Number.isFinite(createdAt) && createdAt > 0
      ? new Date(createdAt * 1000).toISOString()
      : new Date().toISOString();
    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });
    const { error } = await admin.rpc("apply_livekit_webhook_event", {
      target_event_id: event.id,
      target_event_name: event.event,
      target_room_name: event.room?.name ?? "",
      target_identity: event.participant?.identity ?? "",
      target_participant_sid: event.participant?.sid ?? null,
      target_occurred_at: occurredAt,
    });
    if (error) {
      console.error("livekit-webhook database event failed", error.message);
      return new Response("Could not persist LiveKit event", { status: 500 });
    }
    return new Response("ok", { status: 200 });
  } catch (error) {
    console.error("livekit-webhook failed", error instanceof Error ? error.message : error);
    return new Response("Webhook processing failed", { status: 500 });
  }
});
