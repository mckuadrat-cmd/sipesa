import { Hono } from "npm:hono";
import { cors } from "npm:hono/cors";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { verifyMidtransSignature } from "./security.ts";
import { applyMidtransStatus, midtransEnvironment, orderEnvironment } from "../_shared/midtrans-payment.ts";

const app = new Hono();
app.use("*", cors({ origin: "*", allowHeaders: ["Content-Type", "Authorization", "apikey"], allowMethods: ["POST", "OPTIONS"] }));

function sb() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("Supabase service configuration missing");
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

app.post("/", async (c) => {
  try {
    const body = await c.req.json();
    const { order_id, status_code, gross_amount, signature_key } = body;
    if (typeof order_id !== "string" || typeof status_code !== "string" || typeof gross_amount !== "string" || typeof signature_key !== "string") {
      return c.json({ error: "Invalid notification" }, 400);
    }
    const secret = Deno.env.get("MIDTRANS_SIGNATURE_SECRET_KEY")?.trim();
    if (!secret) return c.json({ error: "Signature configuration missing" }, 503);
    if (!await verifyMidtransSignature(order_id, status_code, gross_amount, signature_key, secret)) {
      console.warn("Midtrans webhook signature rejected", { order_id });
      return c.json({ error: "Invalid signature" }, 403);
    }

    const supa = sb();
    const { data, error } = await supa.from("key_info").select("value").eq("key", `midtrans_tx:${order_id}`).maybeSingle();
    if (error) throw error;
    if (!data) {
      // A shared Midtrans account may send another app's notification to its
      // dashboard default URL. Do not retry those; retry SIPESA orders instead.
      console.warn("Midtrans webhook order not found", { order_id, sipesa_order: order_id.startsWith("SIPESA-") });
      return order_id.startsWith("SIPESA-")
        ? c.json({ error: "SIPESA order not found" }, 404)
        : c.json({ message: "Notification belongs to another application" }, 200);
    }

    const tx = data.value;
    const environment = midtransEnvironment(Deno.env.get("MIDTRANS_IS_PRODUCTION"));
    if (tx?.environment !== environment || orderEnvironment(order_id) !== environment) {
      console.warn("Midtrans webhook environment mismatch; no balance change", { order_id, active_environment: environment, order_environment: tx?.environment || "legacy" });
      return c.json({ message: "Order belongs to a different Midtrans environment" }, 200);
    }

    const result = await applyMidtransStatus(supa, tx, body, environment);
    if (result.kind === "invalid") {
      console.warn("Midtrans webhook payment mismatch", { order_id, reason: result.reason });
      return c.json({ error: result.reason }, 400);
    }
    if (result.kind === "credited") {
      const { error: activityError } = await supa.from("app_activity").insert({
        org_id: tx.org_id, actor_user_id: tx.user_id || null, type: "billing_topup",
        message: `Top-up token otomatis sukses (${tx.amount_tokens} token)`,
        meta: { order_id, amount_idr: tx.amount_idr, tokens: tx.amount_tokens, environment },
      });
      if (activityError) console.warn("Midtrans activity log failed", { order_id, error: activityError.message });
    }
    if (result.kind === "review") console.warn("Midtrans payment needs manual review", { order_id, transaction_status: body.transaction_status });
    console.log("Midtrans webhook processed", { order_id, result: result.kind });
    return c.json({ status: result.kind }, 200);
  } catch (error) {
    console.error("Midtrans webhook processing failed", error);
    return c.json({ error: "Webhook processing failed" }, 503);
  }
});

Deno.serve((req) => {
  const url = new URL(req.url);
  let pathname = url.pathname;
  if (pathname.startsWith("/functions/v1/midtrans-webhook")) pathname = pathname.replace(/^\/functions\/v1\/midtrans-webhook/, "") || "/";
  else if (pathname.startsWith("/midtrans-webhook")) pathname = pathname.replace(/^\/midtrans-webhook/, "") || "/";
  const rewritten = new URL(req.url);
  rewritten.pathname = pathname;
  return app.fetch(new Request(rewritten.toString(), req));
});
