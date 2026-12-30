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
  // LiveKit sends the signed JWT directly in Authorization (no Bearer prefix).
  // Accept an optional Bearer prefix for compatibility with manual probes.
  const token = authorization.trim().replace(/^Bearer\s+/i, "");
  const match = /^([^.]+)\.([^.]+)\.([^.]+)$/.exec(token);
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
    const verification = await verifyLiveKitWebhook(rawBody, authorization, apiKey, apiSecret);
    if (!verification.valid) {
      // Never log authorization headers, JWTs, or token fragments.
      console.warn("livekit-webhook verification rejected", { reason: verification.reason });
      return new Response("Invalid LiveKit webhook signature", { status: 401 });
    }

    const event = JSON.parse(rawBody) as {
      id?: string;
      event?: string;
      createdAt?: number | string;
      room?: { name?: string };
      participant?: { identity?: string; sid?: string };
      egressInfo?: {
        egressId?: string;
        roomName?: string;
        status?: string | number;
        details?: string;
        backupStorageUsed?: boolean;
        segmentResults?: Array<{
          playlistName?: string;
          duration?: string | number;
          size?: string | number;
          segmentCount?: string | number;
        }>;
      };
    };
    if (!event.id || !event.event) return new Response("Malformed LiveKit event", { status: 400 });

    const createdAt = Number(event.createdAt);
    const occurredAt = Number.isFinite(createdAt) && createdAt > 0
      ? new Date(createdAt * 1000).toISOString()
      : new Date().toISOString();
    const admin = createClient(supabaseUrl, serviceRoleKey, { auth: { persistSession: false, autoRefreshToken: false } });

    if (["egress_started", "egress_updated", "egress_ended"].includes(event.event)) {
      const egress = event.egressInfo;
      if (!egress?.egressId || !egress.roomName) {
        return new Response("Malformed LiveKit egress event", { status: 400 });
      }
      const segment = egress.segmentResults?.[0];
      const asNumber = (value: string | number | undefined) => {
        if (value === undefined || value === null) return null;
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : null;
      };
      const { error } = await admin.rpc("apply_livekit_egress_event", {
        target_event_id: event.id,
        target_event_name: event.event,
        target_room_name: egress.roomName,
        target_egress_id: egress.egressId,
        target_egress_status: String(egress.status ?? ""),
        target_duration_ns: asNumber(segment?.duration),
        target_size_bytes: asNumber(segment?.size),
        target_segment_count: asNumber(segment?.segmentCount),
        target_details: egress.details ?? "",
        target_backup_storage_used: egress.backupStorageUsed === true,
      });
      if (error) {
        console.error("livekit-webhook egress event failed", error.message);
        return new Response("Could not persist LiveKit egress event", { status: 500 });
      }

      if (event.event === "egress_ended" && ["EGRESS_COMPLETE", "3"].includes(String(egress.status)) && egress.backupStorageUsed !== true) {
        const { data: recording, error: lookupError } = await admin
          .from("live_classroom_recordings")
          .select("id,bucket_id,object_prefix,playlist_path")
          .eq("egress_id", egress.egressId)
          .maybeSingle();
        if (lookupError) {
          console.error("livekit-webhook recording lookup failed", lookupError.message);
          return new Response("Could not locate completed recording", { status: 500 });
        }
        if (recording) {
          let playable = false;
          let verificationMessage = "LiveKit finished but the HLS playlist or segment was not available in private Storage.";
          for (let attempt = 0; attempt < 6 && !playable; attempt += 1) {
            const { data: playlistBlob, error: playlistError } = await admin.storage
              .from(recording.bucket_id)
              .download(recording.playlist_path);
            if (!playlistError && playlistBlob) {
              const playlistText = await playlistBlob.text();
              if (playlistText.startsWith("#EXTM3U")) {
                const firstSegment = playlistText.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith("#"));
                if (firstSegment) {
                  const segmentPath = firstSegment.startsWith(`${recording.object_prefix}/`)
                    ? firstSegment
                    : `${recording.object_prefix}/${firstSegment.replace(/^\.\//, "")}`;
                  if (segmentPath.startsWith(`${recording.object_prefix}/`) && !segmentPath.includes("..")) {
                    const { data: segmentBlob, error: segmentError } = await admin.storage
                      .from(recording.bucket_id)
                      .download(segmentPath);
                    if (!segmentError && segmentBlob && segmentBlob.size > 0) playable = true;
                    else verificationMessage = segmentError?.message ?? verificationMessage;
                  }
                } else {
                  verificationMessage = "The completed HLS playlist contains no media segments.";
                }
              } else {
                verificationMessage = "LiveKit uploaded an invalid HLS playlist.";
              }
            } else {
              verificationMessage = playlistError?.message ?? verificationMessage;
            }
            if (!playable && attempt < 5) await new Promise((resolve) => setTimeout(resolve, 1500));
          }

          const { error: verificationUpdateError } = await admin
            .from("live_classroom_recordings")
            .update({
              status: playable ? "ready" : "failed",
              failure_reason: playable ? null : verificationMessage.slice(0, 500),
              updated_at: new Date().toISOString(),
            })
            .eq("id", recording.id)
            .eq("status", "processing");
          if (verificationUpdateError) {
            console.error("livekit-webhook recording finalization failed", verificationUpdateError.message);
            return new Response("Could not finalize private recording", { status: 500 });
          }
        }
      }
      return new Response("ok", { status: 200 });
    }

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
