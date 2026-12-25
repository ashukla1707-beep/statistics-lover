import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// Legacy single-request extraction endpoint intentionally remains disabled.
// PDF jobs are submitted through the private question_extraction_jobs queue
// and processed by owner-registered shared computers running local models.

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
      error: "This legacy endpoint is disabled. Use the private shared-computer extraction queue. Registered computers run their own open-source OCR model.",
    }),
    { status: 410, headers },
  );
});
