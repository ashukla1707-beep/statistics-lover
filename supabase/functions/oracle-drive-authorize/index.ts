import { createClient } from "npm:@supabase/supabase-js@2";

const UUID_PATTERN = /^[0-9a-f-]{36}$/i;
const DRIVE_FILE_ID_PATTERN = /^[A-Za-z0-9_-]{10,200}$/;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store, max-age=0",
      "x-content-type-options": "nosniff",
    },
  });
}

function constantTimeEquals(actual: string, expected: string): boolean {
  if (actual.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) {
    difference |= actual.charCodeAt(index) ^ expected.charCodeAt(index);
  }
  return difference === 0;
}

async function readLimitedBody(req: Request, maximumBytes: number): Promise<string | null> {
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      if (!result.value) continue;

      total += result.value.byteLength;
      if (total > maximumBytes) {
        await reader.cancel();
        return null;
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

function extractDriveFileId(reference: string): string | null {
  try {
    const url = new URL(reference);
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "drive.google.com") return null;
    const pathMatch = url.pathname.match(/^\/file\/d\/([^/?#]+)/);
    const candidate = pathMatch?.[1]
      ?? (url.pathname === "/open" || url.pathname === "/uc" ? url.searchParams.get("id") : null);
    return candidate && DRIVE_FILE_ID_PATTERN.test(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);

  const configuredSecret = Deno.env.get("ORACLE_PROXY_SHARED_SECRET")?.trim() ?? "";
  const suppliedSecret = req.headers.get("x-oracle-proxy-secret") ?? "";
  if (configuredSecret.length < 32 || !constantTimeEquals(suppliedSecret, configuredSecret)) {
    return json({ error: "Not authorized." }, 403);
  }

  const authorization = req.headers.get("authorization")?.trim() ?? "";
  const bearer = authorization.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!bearer) return json({ error: "Sign in again to watch this recording." }, 401);

  const contentLength = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > 2048) {
    return json({ error: "Invalid request." }, 413);
  }

  let body: unknown;
  try {
    const rawBody = await readLimitedBody(req, 2048);
    if (rawBody === null) return json({ error: "Invalid request." }, 413);
    body = JSON.parse(rawBody);
  } catch {
    return json({ error: "Invalid request." }, 400);
  }
  const lectureId = (body as { lectureId?: unknown } | null)?.lectureId;
  if (typeof lectureId !== "string" || !UUID_PATTERN.test(lectureId)) {
    return json({ error: "A valid lecture ID is required." }, 400);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim();
  const publishableKey = Deno.env.get("SUPABASE_ANON_KEY")?.trim()
    || Deno.env.get("SUPABASE_PUBLISHABLE_KEY")?.trim();
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim();
  if (!supabaseUrl || !publishableKey || !serviceRoleKey) {
    return json({ error: "Authorization service is not configured." }, 503);
  }

  try {
    const userClient = createClient(supabaseUrl, publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: userData, error: userError } = await userClient.auth.getUser(bearer);
    if (userError || !userData.user) {
      return json({ error: "Your login session could not be verified." }, 401);
    }

    const admin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await admin.rpc("get_authorized_drive_source", {
      target_user: userData.user.id,
      target_lecture: lectureId,
      target_resource: null,
    });
    if (error) {
      return json({ error: "The recording access check failed." }, 503);
    }

    const row = (Array.isArray(data) ? data[0] : data) as { provider_reference?: string } | null;
    const fileId = row?.provider_reference
      ? extractDriveFileId(row.provider_reference)
      : null;
    if (!fileId) {
      return json({ error: "This recording is not available for your account." }, 403);
    }

    // Return the opaque Drive file ID only to the authenticated Oracle server.
    // The Oracle server must never forward this response to the browser.
    return json({ fileId });
  } catch {
    return json({ error: "The recording access check is temporarily unavailable." }, 503);
  }
});
