import { isTerminalFcmFailure } from "./pushError.ts";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
import { importPKCS8, SignJWT } from "npm:jose@6";

type PushJob = {
  outbox_id: string; device_key: string; fcm_token: string; notification_id: string;
  title: string; body: string; action_url: string; kind: string;
};
type ServiceAccount = { project_id: string; client_email: string; private_key: string };

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const DISPATCH_TOKEN = Deno.env.get("MOBILE_PUSH_DISPATCH_TOKEN") ?? "";
const SERVICE_ACCOUNT_JSON = Deno.env.get("FCM_SERVICE_ACCOUNT_JSON") ?? "";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TOKEN_AUDIENCE = "https://oauth2.googleapis.com/token";
let cachedAccessToken: { value: string; expiresAt: number } | null = null;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
});

function isAuthorized(req: Request) {
  if (!DISPATCH_TOKEN || DISPATCH_TOKEN.length < 32) return false;
  const supplied = req.headers.get("x-mobile-push-token") ?? "";
  if (supplied.length !== DISPATCH_TOKEN.length) return false;
  let difference = 0;
  for (let i = 0; i < supplied.length; i += 1) difference |= supplied.charCodeAt(i) ^ DISPATCH_TOKEN.charCodeAt(i);
  return difference === 0;
}

function escapeJsonControlCharacters(input: string): string {
  let inString = false;
  let escaped = false;
  let output = "";

  for (const character of input) {
    if (!inString) {
      output += character;
      if (character === '"') inString = true;
      continue;
    }
    if (escaped) {
      const code = character.charCodeAt(0);
      // Treat a backslash followed by a literal line break as a PEM newline escape.
      if (character === "\n") output += "n";
      else if (character === "\r") output += "r";
      else if (character === "\t") output += "t";
      else if (code <= 0x1f) output += "u" + code.toString(16).padStart(4, "0");
      else output += character;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      output += character;
      escaped = true;
      continue;
    }
    if (character === '"') {
      output += character;
      inString = false;
      continue;
    }

    const code = character.charCodeAt(0);
    if (code <= 0x1f) {
      if (character === "\n") output += "\\n";
      else if (character === "\r") output += "\\r";
      else if (character === "\t") output += "\\t";
      else output += "\\u" + code.toString(16).padStart(4, "0");
    } else {
      output += character;
    }
  }
  return output;
}

function readServiceAccount(): ServiceAccount {
  if (!SERVICE_ACCOUNT_JSON) throw new Error("FCM_SERVICE_ACCOUNT_JSON is not configured.");

  let account: ServiceAccount;
  try {
    account = JSON.parse(escapeJsonControlCharacters(SERVICE_ACCOUNT_JSON)) as ServiceAccount;
  } catch {
    throw new Error("FCM_SERVICE_ACCOUNT_JSON is invalid JSON. Re-save the complete Firebase Admin service-account JSON.");
  }

  if (!account.project_id || !account.client_email || !account.private_key) {
    throw new Error("FCM service-account JSON is missing project_id, client_email or private_key.");
  }

  // Normalize newline encodings commonly introduced when pasting PEM keys into secrets.
  return {
    ...account,
    private_key: account.private_key.replace(/\\n/g, "\n").replace(/\r\n/g, "\n"),
  };
}

async function getFcmAccessToken(account: ServiceAccount): Promise<string> {
  if (cachedAccessToken && cachedAccessToken.expiresAt > Date.now() + 60_000) return cachedAccessToken.value;
  const now = Math.floor(Date.now() / 1000);
  const privateKey = await importPKCS8(account.private_key, "RS256");
  const assertion = await new SignJWT({ scope: FCM_SCOPE })
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(account.client_email).setSubject(account.client_email)
    .setAudience(TOKEN_AUDIENCE).setIssuedAt(now).setExpirationTime(now + 3600)
    .sign(privateKey);
  const response = await fetch(TOKEN_AUDIENCE, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  const payload = await response.json().catch(() => ({})) as {
    access_token?: string; expires_in?: number; error_description?: string; error?: string;
  };
  if (!response.ok || !payload.access_token) {
    throw new Error(`Google OAuth token request failed (${response.status}): ${payload.error_description ?? payload.error ?? "No access token"}`);
  }
  cachedAccessToken = {
    value: payload.access_token,
    expiresAt: Date.now() + Math.max(60, payload.expires_in ?? 3600) * 1000,
  };
  return payload.access_token;
}

async function sendPush(account: ServiceAccount, accessToken: string, job: PushJob) {
  const response = await fetch(
    `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(account.project_id)}/messages:send`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        message: {
          token: job.fcm_token,
          notification: { title: job.title.slice(0, 180), body: job.body.slice(0, 1000) },
          data: {
            notification_id: job.notification_id,
            action_url: job.action_url || "/notifications",
            kind: job.kind,
          },
          android: {
            priority: "HIGH",
            notification: {
              channel_id: "statistics_lover_important",
              click_action: "OPEN_STATISTICS_LOVER_NOTIFICATION",
            },
          },
        },
      }),
    },
  );
  const payload = await response.json().catch(() => ({})) as {
    name?: string; error?: { status?: string; message?: string; details?: unknown[] };
  };
  if (response.ok && payload.name) return { ok: true as const, messageId: payload.name };
  const status = payload.error?.status ?? "";
  const message = payload.error?.message ?? `FCM HTTP ${response.status}`;
  const terminal = isTerminalFcmFailure(status, message);
  return { ok: false as const, terminal, message: `${status}: ${message}`.slice(0, 1000) };
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  if (!isAuthorized(req)) return json({ error: "Unauthorized" }, 401);
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) return json({ error: "Supabase service configuration is missing." }, 503);
  try {
    const account = readServiceAccount();
    const accessToken = await getFcmAccessToken(account);
    const supabase = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await supabase.rpc("claim_mobile_push_deliveries", { target_limit: 50 });
    if (error) throw error;
    const jobs = (data ?? []) as PushJob[];
    let sent = 0, retrying = 0, deactivated = 0;
    for (const job of jobs) {
      const result = await sendPush(account, accessToken, job);
      const { error: completionError } = await supabase.rpc("finish_mobile_push_delivery", {
        target_outbox: job.outbox_id,
        target_success: result.ok,
        target_message_id: result.ok ? result.messageId : null,
        target_error: result.ok ? null : result.message,
        target_terminal: result.ok ? false : result.terminal,
      });
      if (completionError) {
        console.error("Could not complete mobile push job", job.outbox_id, completionError.message);
        throw completionError;
      }
      if (result.ok) sent += 1;
      else if (result.terminal) deactivated += 1;
      else retrying += 1;
    }
    return json({ processed: jobs.length, sent, retrying, deactivated });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Push dispatch failed.";
    console.error("mobile-push-dispatch failed", message);
    return json({ error: message }, 500);
  }
});
