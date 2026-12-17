import assert from "node:assert/strict";
import test from "node:test";
import { paymentCountdown } from "../src/app/lib/midtrans-time.ts";
import { buildBillingHistory, effectiveMidtransStatus, matchingMidtransCredit, midtransStatusLabel } from "../supabase/functions/_shared/midtrans-history.ts";
import { minimumTopupTokens, quickTopupAmounts, validMinimumTopupTokens } from "../supabase/functions/_shared/billing-policy.ts";
import { applyMidtransStatus, buildSnapPayload, canCancelMidtransStatus, cancelMidtransTransaction, cancelSnapSession, canCreateCheckout, checkoutEnabled, checkoutPhase, confirmedSnapSessionCancellation, fetchMidtransStatus, legacyRedirectResumeUnavailable, makeMidtransOrderId, midtransCancellationPath, midtransPaymentOutcome, orderEnvironment, parseMidtransExpiry, snapSessionCannotPayAfter404, unsentSnapTokenTimedOut, validReturnUrl } from "../supabase/functions/_shared/midtrans-payment.ts";

const id = makeMidtransOrderId("production", "12345678-1234-4234-8234-123456789abc");
const tx = { id, org_id: "org-1", user_id: "user-1", amount_tokens: 100, amount_idr: 110000, status: "pending", environment: "production" as const };
const paid = { order_id: id, status_code: "200", gross_amount: "110000.00", transaction_status: "settlement", fraud_status: "accept" };

function fakeStore(initial: any = tx) {
  let credits = 0;
  let stored: any = { ...initial };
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

test("Snap keeps dashboard session and channel expiry rules separate", () => {
  const payload = buildSnapPayload({ orderId: id, amount: 110000, tokens: 100, price: 1100, name: "A", email: "a@example.com", returnUrl: "https://sipesa.example.com/?midtrans_return=1" });
  assert.equal("expiry" in payload, false);
  assert.equal("page_expiry" in payload, false);
  assert.equal(parseMidtransExpiry("2026-12-17 10:04:05"), "2026-12-17T03:04:05.000Z");
  assert.equal(parseMidtransExpiry("2026-12-17 10:04:05 +0700"), "2026-12-17T03:04:05.000Z");
  assert.equal(parseMidtransExpiry("untrusted date"), null);
});

test("countdown only uses an actual method expiry and persists across reload time calculations", () => {
  const expires = "2026-12-17T03:04:05.000Z";
  assert.equal(paymentCountdown(null, Date.parse(expires) - 10_000), null);
  assert.equal(paymentCountdown("invalid", Date.parse(expires) - 10_000), null);
  assert.equal(paymentCountdown(expires, Date.parse(expires) - 3_661_000), "01:01:01");
  assert.equal(paymentCountdown(expires, Date.parse(expires) - 1_000), "00:00:01");
  assert.equal(paymentCountdown(expires, Date.parse(expires) + 1_000), "00:00:00");
});

test("an undelivered new Snap token can be retried only after status 404 and timeout", () => {
  const created = "2026-12-16T03:04:05.000Z";
  const order = { ...tx, created_at: created, checkout_flow: "snap_popup" };
  assert.equal(unsentSnapTokenTimedOut(order, Date.parse(created) + 119_999), false);
  assert.equal(unsentSnapTokenTimedOut(order, Date.parse(created) + 120_000), true);
  assert.equal(unsentSnapTokenTimedOut({ ...order, snap_token: "token" }, Date.parse(created) + 120_000), false);
  assert.equal(unsentSnapTokenTimedOut({ ...order, checkout_flow: "redirect" }, Date.parse(created) + 120_000), false);
});

test("old redirect orders without saved Snap token remain pending for status review", () => {
  const oldOrder = { ...tx, checkout_flow: "redirect" };
  assert.equal(legacyRedirectResumeUnavailable(oldOrder), true);
  assert.equal(unsentSnapTokenTimedOut({ ...oldOrder, created_at: "2026-12-01T00:00:00Z" }, Date.parse("2026-12-16T00:00:00Z")), false);
  assert.equal(legacyRedirectResumeUnavailable({ ...oldOrder, snap_token: "saved-token" }), false);
  assert.equal(legacyRedirectResumeUnavailable({ ...oldOrder, status: "success" }), false);
});

test("an uncredited session can be released only after a verified 404 and eight days", () => {
  const created = "2026-12-01T00:00:00Z";
  const oldOrder = { ...tx, created_at: created, checkout_flow: "redirect" };
  assert.equal(snapSessionCannotPayAfter404(oldOrder, Date.parse(created) + 7 * 86400_000), false);
  assert.equal(snapSessionCannotPayAfter404(oldOrder, Date.parse(created) + 8 * 86400_000), true);
  assert.equal(snapSessionCannotPayAfter404({ ...oldOrder, status: "success" }, Date.parse(created) + 8 * 86400_000), false);
  assert.equal(snapSessionCannotPayAfter404({ ...oldOrder, payment_type: "gopay" }, Date.parse(created) + 8 * 86400_000), false);
  assert.equal(snapSessionCannotPayAfter404({ ...oldOrder, snap_token_created_at: "2026-12-07T00:00:00Z" }, Date.parse(created) + 8 * 86400_000), false);
});

test("verified GoPay ledger remains a single +5 success even when stored order is pending", () => {
  const oldOrder = { ...tx, amount_tokens: 5, amount_idr: 6250, status: "pending", payment_type: "gopay", checkout_flow: "redirect" };
  const credit = { id: "ledger-gopay", org_id: tx.org_id, type: "topup", tokens_delta: 5, amount_idr: 6250,
    provider: "midtrans", external_reference: tx.id, created_at: "2026-12-16T10:00:00Z" };
  const manual = { id: "ledger-manual", org_id: tx.org_id, type: "topup", tokens_delta: 10, amount_idr: 12500,
    provider: "manual", external_reference: "manual-1", created_at: "2026-12-15T10:00:00Z" };
  assert.equal(matchingMidtransCredit(oldOrder, credit), true);
  assert.equal(effectiveMidtransStatus(oldOrder, credit), "success");
  const rows = buildBillingHistory([manual, credit], [oldOrder], () => true);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => row.id), [tx.id, "ledger-manual"]);
  assert.equal(rows[0].status, "success");
  assert.equal(rows[0].amount, 5);
  assert.equal(rows[0].can_resume, false);
  assert.equal(rows[0].can_cancel, false);
  assert.equal(rows[1].amount, 10);
});

test("pending cancellation is limited to the order owner even when checkout is closed", () => {
  const rows = buildBillingHistory([], [tx], () => false, (order) => order.user_id === "user-1");
  assert.equal(rows[0].can_resume, false);
  assert.equal(rows[0].can_cancel, true);
  assert.equal(buildBillingHistory([], [tx], () => false, () => false)[0].can_cancel, false);
});

test("historical Midtrans cancel is shown as cancelled without credit", () => {
  const cancelled = { ...tx, status: "failed", midtrans_status: "cancel" };
  assert.equal(effectiveMidtransStatus(cancelled, null), "cancelled");
  assert.equal(buildBillingHistory([], [cancelled], () => false)[0].status, "cancelled");
});

test("user and admin payment status use the same verified order and ledger evidence", () => {
  const cases = [
    { order: { ...tx, status: "cancelled" }, expected: "cancelled", label: "Dibatalkan" },
    { order: { ...tx, status: "failed", midtrans_status: "cancel" }, expected: "cancelled", label: "Dibatalkan" },
    { order: { ...tx, status: "expired" }, expected: "expired", label: "Kedaluwarsa" },
    { order: { ...tx, status: "failed" }, expected: "failed", label: "Gagal" },
    { order: { ...tx, status: "pending" }, expected: "pending", label: "Menunggu Pembayaran" },
  ];
  for (const { order, expected, label } of cases) {
    assert.equal(effectiveMidtransStatus(order, null), expected);
    assert.equal(buildBillingHistory([], [order], () => false)[0].status, expected);
    assert.equal(midtransStatusLabel(expected), label);
  }
  const ledger = { id: "ledger-1", org_id: tx.org_id, type: "topup", tokens_delta: tx.amount_tokens,
    amount_idr: tx.amount_idr, provider: "midtrans", external_reference: tx.id, created_at: "2026-12-17T00:00:00Z" };
  assert.equal(effectiveMidtransStatus({ ...tx, status: "cancelled" }, ledger), "success");
  assert.equal(buildBillingHistory([ledger], [{ ...tx, status: "cancelled" }], () => false)[0].status, "success");
});

test("minimum top-up policy rejects invalid API values and adjusts quick amounts", () => {
  assert.equal(minimumTopupTokens(undefined), 1);
  for (const invalid of [0, -1, 1.5, "100", Number.MAX_SAFE_INTEGER, Infinity]) {
    assert.equal(validMinimumTopupTokens(invalid), false);
  }
  assert.equal(validMinimumTopupTokens(250), true);
  assert.deepEqual(quickTopupAmounts(1), [100, 250, 500, 1000]);
  assert.deepEqual(quickTopupAmounts(300), [300, 500, 1000]);
  assert.deepEqual(quickTopupAmounts(1500), [1500]);
});

test("mismatched ledger stays visible without falsely confirming its order", () => {
  const credit = { id: "ledger-mismatch", org_id: tx.org_id, type: "topup", tokens_delta: 6, amount_idr: 6250,
    provider: "midtrans", external_reference: tx.id, created_at: "2026-12-16T10:00:00Z" };
  assert.equal(matchingMidtransCredit(tx, credit), false);
  assert.equal(effectiveMidtransStatus(tx, credit), "review");
  const rows = buildBillingHistory([credit], [tx], () => true);
  assert.equal(rows.length, 2);
  assert.ok(rows.some((row) => row.id === credit.id));
  assert.ok(rows.some((row) => row.id === tx.id && row.status === "review"));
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
    assert.equal(store.stored.status, status === "expire" ? "expired" : "cancelled");
    assert.ok(Date.parse(store.stored.post_close_recheck_at) > Date.now());
    assert.equal(store.rpcCalls, 0);
  }
  const store = fakeStore();
  await applyMidtransStatus(store.supa, tx, paid, "production");
  assert.equal((await applyMidtransStatus(store.supa, store.stored, { ...paid, status_code: "202", transaction_status: "expire" }, "production")).kind, "review");
  assert.equal(store.stored.status, "success");
});

test("cancellation requires a verified pending order and calls the correct Midtrans API", async () => {
  const pending = { ...paid, status_code: "201", transaction_status: "pending" };
  assert.equal(midtransCancellationPath(null, { ...tx, snap_token: "snap-token" }, "production"), "snap_session");
  assert.equal(midtransCancellationPath(null, tx, "production"), "legacy");
  assert.equal(midtransCancellationPath(pending, tx, "production"), "transaction");
  assert.equal(midtransCancellationPath({ ...pending, status_code: "200" }, tx, "production"), "transaction");
  assert.equal(midtransCancellationPath(paid, tx, "production"), "synchronize");
  assert.equal(midtransCancellationPath({ ...pending, gross_amount: "1.00" }, tx, "production"), "invalid");
  assert.equal(canCancelMidtransStatus(pending, tx, "production"), true);
  assert.equal(canCancelMidtransStatus({ ...pending, gross_amount: "1.00" }, tx, "production"), false);
  assert.equal(canCancelMidtransStatus({ ...pending, order_id: "other" }, tx, "production"), false);
  assert.equal(canCancelMidtransStatus(paid, tx, "production"), false);
  assert.equal(canCancelMidtransStatus(pending, tx, "sandbox"), false);
  let called = 0;
  const fetcher = async (url: string, init: RequestInit) => {
    called++;
    assert.equal(url, `https://api.midtrans.com/v2/${id}/cancel`);
    assert.equal(init.method, "POST");
    assert.match(String((init.headers as Record<string, string>).Authorization), /^Basic /);
    return Response.json({ status_code: "200", transaction_status: "cancel" });
  };
  assert.deepEqual(await cancelMidtransTransaction(id, "production", "test-key", fetcher as typeof fetch),
    { accepted: true, httpStatus: 200, statusCode: "200" });
  assert.equal(called, 1);
  const rejected = async () => Response.json({ status_code: "412", status_message: "Cannot modify" }, { status: 412 });
  assert.deepEqual(await cancelMidtransTransaction(id, "production", "test-key", rejected as typeof fetch),
    { accepted: false, httpStatus: 412, statusCode: "412" });
});

test("Snap Session Cancel handles success and in-progress without guessing order status", async () => {
  const base = (body: unknown, status = 200) => async (url: string, init: RequestInit) => {
    assert.equal(url, "https://app.midtrans.com/snap/v1/transactions/snap-token/cancel");
    assert.equal(init.method, "POST");
    assert.equal((init.headers as Record<string, string>).Authorization, "test-key");
    return Response.json(body, { status });
  };
  assert.deepEqual(await cancelSnapSession("snap-token", "production", "test-key", base({ canceled_at: "2026-12-17T01:00:00Z" }) as typeof fetch), { kind: "cancelled", httpStatus: 200 });
  assert.deepEqual(await cancelSnapSession("snap-token", "production", "test-key", base({ error_messages: ["Transaction is on progress"] }, 400) as typeof fetch), { kind: "in_progress", httpStatus: 400 });
  assert.deepEqual(await cancelSnapSession("snap-token", "production", "test-key", base({ error_messages: ["token already canceled"] }, 400) as typeof fetch), { kind: "already_cancelled", httpStatus: 400 });
  assert.deepEqual(await cancelSnapSession("snap-token", "production", "test-key", base({ error_messages: ["token not found"] }, 404) as typeof fetch), { kind: "not_found", httpStatus: 404 });
  const unstarted = { ...tx, snap_token: "snap-token" };
  assert.equal(confirmedSnapSessionCancellation("cancelled", null, unstarted), true);
  assert.equal(confirmedSnapSessionCancellation("already_cancelled", null, unstarted), true);
  assert.equal(confirmedSnapSessionCancellation("in_progress", null, unstarted), false);
  assert.equal(confirmedSnapSessionCancellation("not_found", null, unstarted), false);
  assert.equal(confirmedSnapSessionCancellation("cancelled", { ...paid, status_code: "201", transaction_status: "pending" }, unstarted), false);
});

test("late paid status after local cancellation still credits once", async () => {
  const store = fakeStore();
  const cancelled = { ...tx, status: "cancelled" };
  assert.equal((await applyMidtransStatus(store.supa, cancelled, paid, "production")).kind, "credited");
  assert.equal((await applyMidtransStatus(store.supa, store.stored, paid, "production")).kind, "duplicate");
  assert.equal(store.stored.status, "success");
  assert.equal(store.rpcCalls, 2);
});

test("late pending webhook cannot reopen a confirmed cancellation", async () => {
  const cancelled = { ...tx, status: "cancelled" };
  const store = fakeStore(cancelled);
  await applyMidtransStatus(store.supa, cancelled, { ...paid, status_code: "201", transaction_status: "pending" }, "production");
  assert.equal(store.rpcCalls, 0);
  assert.equal(store.stored.status, "cancelled");
});

test("pending status records actual channel and Midtrans expiry without credit", async () => {
  const store = fakeStore();
  const result = await applyMidtransStatus(store.supa, tx, { ...paid, status_code: "201", transaction_status: "pending", payment_type: "bank_transfer", va_numbers: [{ bank: "bca" }], expiry_time: "2026-12-17 10:04:05 +0700" }, "production");
  assert.equal(result.kind, "pending");
  assert.equal(store.stored.payment_type, "bank_transfer");
  assert.equal(store.stored.va_bank, "bca");
  assert.equal(store.stored.payment_expires_at, "2026-12-17T03:04:05.000Z");
  assert.equal(store.rpcCalls, 0);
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
  const json404 = async () => Response.json({ status_code: "404", status_message: "The requested resource is not found" });
  assert.equal(await fetchMidtransStatus(id, "production", "test-key", json404 as typeof fetch), null);
  const json401 = async () => Response.json({ status_code: "401", status_message: "Unauthorized" });
  await assert.rejects(() => fetchMidtransStatus(id, "production", "test-key", json401 as typeof fetch), /code 401/);
});

test("reconciliation validates a paid Get Status response before crediting", async () => {
  const status = await fetchMidtransStatus(id, "production", "test-key", (async () => Response.json(paid)) as typeof fetch);
  const store = fakeStore();
  assert.equal((await applyMidtransStatus(store.supa, tx, status!, "production")).kind, "credited");
  assert.equal(store.rpcCalls, 1);
});
