import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Legacy remote extraction endpoint intentionally remains disabled.
// Question papers are processed directly on the user's device by the
// compatibility-checked PaddleOCR-VL browser model.

Deno.serve((request: Request) => {
  const origin = request.headers.get("origin");
  const headers = {
    "access-control-allow-origin": origin ?? "*",
    "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
    "access-control-allow-methods": "POST, OPTIONS",
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "vary": "Origin",
  };

  if (request.method === "OPTIONS") return new Response("ok", { headers });
  return new Response(
    JSON.stringify({
      error: "Remote PDF extraction is disabled. Use the on-device extraction model in Statistics Lover.",
    }),
    { status: 410, headers },
  );
});
