import assert from "node:assert/strict";
import test from "node:test";
import { applyMidtransStatus, buildSnapPayload, canCreateCheckout, checkoutEnabled, checkoutPhase, fetchMidtransStatus, makeMidtransOrderId, midtransPaymentOutcome, orderEnvironment, validReturnUrl } from "../supabase/functions/_shared/midtrans-payment.ts";

const id = makeMidtransOrderId("production", "12345678-1234-4234-8234-123456789abc");
const tx = { id, org_id: "org-1", user_id: "user-1", amount_tokens: 100, amount_idr: 110000, status: "pending", environment: "production" as const };
const paid = { order_id: id, status_code: "200", gross_amount: "110000.00", transaction_status: "settlement", fraud_status: "accept" };

function fakeStore() {
  let credits = 0;
  let stored: any = { ...tx };
  const supa = {
    rpc: async (_name: string, args: any) => {
      assert.equal(args.p_provider, "midtrans");
      assert.equal(args.p_external_reference, id);
      assert.equal(args.p_amount_idr, 110000);
      if (credits++ === 0) return { data: { applied: true, ledger_id: "ledger-1" }, error: null };
      return { data: { applied: false, ledger_id: "ledger-1" }, error: null };
    },
    from: (_table: string) => ({ update: ({ value }: any) => ({ eq: () => ({
      then: (resolve: any) => { stored = value; resolve({ error: null }); },
      filter: async () => { if (stored.status === "pending") stored = value; return { error: null }; },
    }) }) }),
  };
  return { supa, get stored() { return stored; }, get rpcCalls() { return credits; } };
}

test("checkout stays closed until the explicit gate and complete configuration are set", () => {
  assert.equal(checkoutEnabled(undefined, true), false);
  assert.equal(checkoutEnabled("false", true), false);
  assert.equal(checkoutEnabled("true", false), false);
  assert.equal(checkoutEnabled("true", true), true);
});

test("production checkout admits only allowlisted testers until Owner opens public access", () => {
  const tester = "12345678-1234-4234-8234-123456789abc";
  const customer = "87654321-1234-4234-8234-123456789abc";
  const phase = checkoutPhase({ enabled: "true", configReady: true, environment: "production" });
  assert.equal(phase, "test");
  assert.equal(canCreateCheckout(phase, tester, ` ${tester.toUpperCase()} `), true);
  assert.equal(canCreateCheckout(phase, customer, tester), false);
  assert.equal(canCreateCheckout(phase, tester, ""), false);
  assert.equal(canCreateCheckout(checkoutPhase({ enabled: "false", configReady: true, environment: "production", publicEnabled: "true" }), tester, tester), false);
  assert.equal(canCreateCheckout(checkoutPhase({ enabled: "true", configReady: true, environment: "production", publicEnabled: "true" }), customer), true);
});

test("Snap Order ID is valid at 50 characters and rejects the former 51-character format", () => {
  const uuid = "12345678-1234-4234-8234-123456789abc";
  const production = makeMidtransOrderId("production", uuid);
  const sandbox = makeMidtransOrderId("sandbox", uuid);
  assert.equal(production.length, 50);
  assert.equal(sandbox.length, 50);
  assert.equal(orderEnvironment(production), "production");
  assert.equal(orderEnvironment(sandbox), "sandbox");
  const tooLong = `SIPESA-PROD-TX-${uuid}`;
  assert.equal(tooLong.length, 51);
  assert.equal(orderEnvironment(tooLong), null);
  assert.throws(() => makeMidtransOrderId("production", `${uuid}0`), /50 characters/);
  assert.throws(() => buildSnapPayload({ orderId: tooLong, amount: 110000, tokens: 100, price: 1100, name: "A", email: "a@example.com", returnUrl: "https://sipesa.example.com/?midtrans_return=1" }), /50 characters/);
});

test("Snap checkout uses per-transaction return URLs and a GoPay callback", () => {
  const url = "https://sipesa.example.com/?midtrans_return=1";
  assert.equal(validReturnUrl(url), url);
  assert.equal(validReturnUrl("https://sipesa.example.com/#/billing"), null);
  assert.equal(validReturnUrl("http://sipesa.example.com/?midtrans_return=1"), null);
  const payload = buildSnapPayload({ orderId: id, amount: 110000, tokens: 100, price: 1100, name: "Reviewer", email: "reviewer@example.com", returnUrl: url });
  assert.equal(payload.transaction_details.order_id, id);
  assert.equal(payload.transaction_details.gross_amount, payload.item_details[0].price * payload.item_details[0].quantity);
  assert.equal(payload.callbacks.finish, url);
  assert.equal(payload.callbacks.error, url);
  assert.deepEqual(payload.gopay, { enable_callback: true, callback_url: url });
});

test("new production and sandbox orders have separate namespaces; legacy orders are unclassified", () => {
  assert.equal(orderEnvironment(id), "production");
  assert.equal(orderEnvironment(makeMidtransOrderId("sandbox", "12345678-1234-4234-8234-123456789abc")), "sandbox");
  assert.equal(orderEnvironment("SIPESA-TX-12345678-1234-4234-8234-123456789abc"), null);
});

test("paid notification credits once; repeated webhook and Get Status replay remain idempotent", async () => {
  const store = fakeStore();
  assert.equal((await applyMidtransStatus(store.supa, tx, paid, "production")).kind, "credited");
  assert.equal((await applyMidtransStatus(store.supa, store.stored, paid, "production")).kind, "duplicate");
  assert.equal(store.rpcCalls, 2);
  assert.equal(store.stored.status, "success");
  assert.equal(store.stored.billing_ledger_id, "ledger-1");
});

test("wrong order, amount, environment, and invalid status cannot add balance", async () => {
  const store = fakeStore();
  assert.equal((await applyMidtransStatus(store.supa, tx, { ...paid, order_id: "other" }, "production")).kind, "invalid");
  assert.equal((await applyMidtransStatus(store.supa, tx, { ...paid, gross_amount: "110001.00" }, "production")).kind, "invalid");
  assert.equal((await applyMidtransStatus(store.supa, tx, paid, "sandbox")).kind, "invalid");
  assert.equal((await applyMidtransStatus(store.supa, tx, { ...paid, status_code: "201" }, "production")).kind, "review");
  assert.equal(store.rpcCalls, 0);
});

test("failed Snap attempts remain reconcilable; terminal cancellation and expiry do not credit", async () => {
  for (const status of ["deny", "failure"]) {
    const store = fakeStore();
    const result = await applyMidtransStatus(store.supa, tx, { ...paid, status_code: "202", transaction_status: status }, "production");
    assert.equal(result.kind, "attempt_failed");
    assert.equal(store.stored.status, "pending");
    assert.equal(store.rpcCalls, 0);
    assert.equal((await applyMidtransStatus(store.supa, store.stored, paid, "production")).kind, "credited");
  }
  for (const status of ["cancel", "expire"]) {
    const store = fakeStore();
    const result = await applyMidtransStatus(store.supa, tx, { ...paid, status_code: "202", transaction_status: status }, "production");
    assert.equal(result.kind, "failed");
    assert.equal(store.stored.status, "failed");
    assert.equal(store.rpcCalls, 0);
  }
  const store = fakeStore();
  await applyMidtransStatus(store.supa, tx, paid, "production");
  assert.equal((await applyMidtransStatus(store.supa, store.stored, { ...paid, status_code: "202", transaction_status: "expire" }, "production")).kind, "review");
  assert.equal(store.stored.status, "success");
});

test("pending and fraud challenge never credit", () => {
  assert.equal(midtransPaymentOutcome({ transaction_status: "pending", status_code: "201" }), "pending");
  assert.equal(midtransPaymentOutcome({ transaction_status: "capture", status_code: "200", fraud_status: "challenge" }), "pending");
  assert.equal(midtransPaymentOutcome({ transaction_status: "settlement", status_code: "200", fraud_status: "challenge" }), "review");
  assert.equal(midtransPaymentOutcome({ transaction_status: "settlement", status_code: "200" }), "paid");
  assert.equal(midtransPaymentOutcome({ transaction_status: "capture", status_code: "200" }), "paid");
  assert.equal(midtransPaymentOutcome({ transaction_status: "capture", status_code: "200", fraud_status: "accept" }), "paid");
});

test("reconciliation calls the matching Midtrans environment and treats pre-payment 404 as pending", async () => {
  let requested = "";
  const mockFetch = async (url: string) => { requested = url; return new Response(null, { status: 404 }); };
  assert.equal(await fetchMidtransStatus(id, "production", "test-key", mockFetch as typeof fetch), null);
  assert.match(requested, /^https:\/\/api\.midtrans\.com\/v2\//);
  assert.equal(await fetchMidtransStatus(id, "sandbox", "test-key", mockFetch as typeof fetch), null);
  assert.match(requested, /^https:\/\/api\.sandbox\.midtrans\.com\/v2\//);
});

test("reconciliation validates a paid Get Status response before crediting", async () => {
  const status = await fetchMidtransStatus(id, "production", "test-key", (async () => Response.json(paid)) as typeof fetch);
  const store = fakeStore();
  assert.equal((await applyMidtransStatus(store.supa, tx, status!, "production")).kind, "credited");
  assert.equal(store.rpcCalls, 1);
});
