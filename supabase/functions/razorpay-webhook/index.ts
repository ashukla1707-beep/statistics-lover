import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

type PaymentEntity = { id?: string; order_id?: string | null; amount?: number; currency?: string; status?: string; captured?: boolean; method?: string };
type RefundEntity = { id?: string; payment_id?: string; amount?: number; currency?: string; status?: string };
const encoder = new TextEncoder();
function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
function requiredEnv(name: string) {
  const value = Deno.env.get(name)?.trim();
  if (!value) throw new Error(name + " is not configured");
  return value;
}
function toHex(value: ArrayBuffer) {
  return Array.from(new Uint8Array(value)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hmacHex(secret: string, value: string) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}
function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);
  try {
    const webhookSecret = requiredEnv("RAZORPAY_WEBHOOK_SECRET");
    const signature = req.headers.get("x-razorpay-signature")?.trim().toLowerCase() ?? "";
    const rawBody = await req.text();
    if (!signature) return json({ error: "Missing Razorpay signature" }, 401);
    const expected = await hmacHex(webhookSecret, rawBody);
    if (!safeEqual(expected, signature)) return json({ error: "Invalid Razorpay signature" }, 401);

    const payload = JSON.parse(rawBody) as Record<string, unknown>;
    const event = String(payload.event ?? "");
    const eventPayload = (payload.payload ?? {}) as Record<string, unknown>;
    const payment = (((eventPayload.payment ?? {}) as Record<string, unknown>).entity ?? {}) as PaymentEntity;
    const refund = (((eventPayload.refund ?? {}) as Record<string, unknown>).entity ?? {}) as RefundEntity;
    if (!["payment.captured", "payment.failed", "refund.processed"].includes(event)) return json({ ok: true, ignored: event || "unknown" });

    const admin = createClient(requiredEnv("SUPABASE_URL"), requiredEnv("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

    if (event === "refund.processed") {
      const refundId = String(refund.id ?? "").trim();
      const paymentId = String(refund.payment_id ?? "").trim();
      const amount = Number(refund.amount ?? 0);
      const currency = String(refund.currency ?? "").toUpperCase();
      if (!refundId || !paymentId || !Number.isSafeInteger(amount) || amount <= 0 || !/^[A-Z]{3}$/.test(currency)) {
        return json({ error: "Refund event is missing valid identifiers, amount, or currency" }, 400);
      }
      // Retry instead of acknowledging if capture has not yet been reconciled.
      const { data: order, error: orderError } = await admin.from("commerce_orders")
        .select("id").eq("provider", "razorpay").eq("provider_payment_reference", paymentId).maybeSingle();
      if (orderError) throw orderError;
      if (!order) return json({ error: "Captured payment is not mapped yet; retry refund event" }, 503);
      const { error } = await admin.rpc("record_processed_commerce_refund", {
        target_order: order.id, payment_provider: "razorpay",
        provider_event_id: "refund:" + refundId + ":processed",
        provider_refund_reference: refundId, provider_payment_reference: paymentId,
        amount_minor: amount, currency,
        payload: { source: "webhook", refund_id: refundId, payment_id: paymentId, status: refund.status ?? "processed" },
      });
      if (error) throw error;
      return json({ ok: true, refunded: true });
    }

    const paymentId = String(payment.id ?? "").trim();
    const razorpayOrderId = String(payment.order_id ?? "").trim();
    if (!paymentId || !razorpayOrderId) return json({ error: "Payment event is missing identifiers" }, 400);
    const { data: order, error: orderError } = await admin.from("commerce_orders")
      .select("id,currency,total_minor,status").eq("provider", "razorpay")
      .eq("provider_order_reference", razorpayOrderId).maybeSingle();
    if (orderError) throw orderError;
    if (!order) return json({ error: "Payment order is not mapped yet; retry event" }, 503);

    const amount = Number(payment.amount ?? -1);
    const currency = String(payment.currency ?? "").toUpperCase();
    if (event === "payment.captured") {
      if (amount !== order.total_minor || currency !== order.currency) return json({ error: "Captured payment amount/currency mismatch" }, 409);
      const { error } = await admin.rpc("record_verified_commerce_payment", {
        target_order: order.id, payment_provider: "razorpay",
        provider_event_id: "payment:" + paymentId + ":captured",
        provider_payment_reference: paymentId, amount_minor: amount, currency,
        payload: { source: "webhook", razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId,
          status: payment.status ?? "captured", captured: payment.captured ?? true, method: payment.method ?? null },
      });
      if (error) throw error;
      return json({ ok: true, paid: true });
    }

    // Failure is audit-only: it cannot downgrade a captured or refunded order.
    const { error: failedError } = await admin.from("commerce_payments").upsert({
      order_id: order.id, provider: "razorpay", provider_event_id: "payment:" + paymentId + ":failed",
      provider_payment_reference: paymentId, amount_minor: Math.max(0, amount),
      currency: currency || order.currency, status: "failed",
      payload: { source: "webhook", razorpay_order_id: razorpayOrderId, razorpay_payment_id: paymentId,
        status: payment.status ?? "failed", method: payment.method ?? null },
    }, { onConflict: "provider,provider_event_id", ignoreDuplicates: true });
    if (failedError) throw failedError;
    return json({ ok: true, failed: true });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Webhook processing failed.";
    const configError = message.includes("RAZORPAY_") && message.includes("not configured");
    // Signature/shape errors return explicit 4xx responses above. Exceptions here
    // are infrastructure or reconciliation failures and must remain retryable.
    console.error("Razorpay webhook processing failed", error);
    return json({ error: configError ? "Razorpay webhook is not configured." : "Webhook processing failed; retry delivery." }, 503);
  }
});
