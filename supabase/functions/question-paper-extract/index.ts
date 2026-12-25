import "jsr:@supabase/functions-js/edge-runtime.d.ts";

Deno.serve((request: Request) => {
  const headers = {
    "access-control-allow-origin": request.headers.get("origin") ?? "*",
    "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
    "access-control-allow-methods": "POST, OPTIONS",
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  };

  if (request.method === "OPTIONS") return new Response("ok", { headers });
  return new Response(
    JSON.stringify({
      error: "Remote PDF extraction has been disabled. Statistics Lover now uses the free on-device PaddleOCR-VL model.",
    }),
    { status: 410, headers },
  );
});
