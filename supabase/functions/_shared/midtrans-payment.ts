export type MidtransEnvironment = "sandbox" | "production";

export function midtransEnvironment(value: string | undefined): MidtransEnvironment {
  return value === "true" ? "production" : "sandbox";
}

export function checkoutEnabled(flag: string | undefined, configReady: boolean): boolean {
  return flag === "true" && configReady;
}

export type MidtransCheckoutPhase = "closed" | "sandbox" | "test" | "public";

export function checkoutPhase(input: { enabled?: string; configReady: boolean; environment: MidtransEnvironment; publicEnabled?: string }): MidtransCheckoutPhase {
  if (!checkoutEnabled(input.enabled, input.configReady)) return "closed";
  if (input.environment === "sandbox") return "sandbox";
  return input.publicEnabled === "true" ? "public" : "test";
}

export function canCreateCheckout(phase: MidtransCheckoutPhase, userId: string, testUserIds?: string): boolean {
  if (phase === "closed") return false;
  if (phase === "sandbox" || phase === "public") return true;
  const normalized = userId.toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(normalized) &&
    (testUserIds || "").split(",").some((id) => id.trim().toLowerCase() === normalized);
}

const uuidPattern = "[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const productionOrderPattern = new RegExp(`^SIPESA-PRD-TX-${uuidPattern}$`, "i");
const sandboxOrderPattern = new RegExp(`^SIPESA-SBX-TX-${uuidPattern}$`, "i");

export function makeMidtransOrderId(environment: MidtransEnvironment, uuid: string): string {
  const id = `SIPESA-${environment === "production" ? "PRD" : "SBX"}-TX-${uuid}`;
  if (id.length > 50 || orderEnvironment(id) !== environment) throw new Error("Midtrans order ID invalid or exceeds 50 characters");
  return id;
}

export function orderEnvironment(orderId: unknown): MidtransEnvironment | null {
  if (typeof orderId !== "string") return null;
  if (orderId.length > 50) return null;
  if (productionOrderPattern.test(orderId)) return "production";
  if (sandboxOrderPattern.test(orderId)) return "sandbox";
  return null;
}

export function validReturnUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.hash || url.searchParams.get("midtrans_return") !== "1" || url.searchParams.has("result")) return null;
    return url.toString();
  } catch {
    return null;
  }
}

export function buildSnapPayload(input: {
  orderId: string; amount: number; tokens: number; price: number;
  name: string; email: string; returnUrl: string;
}) {
  if (orderEnvironment(input.orderId) === null) throw new Error("Midtrans order ID must be valid and at most 50 characters");
  return {
    transaction_details: { order_id: input.orderId, gross_amount: input.amount },
    item_details: [{ id: `token-${input.tokens}`, price: input.price, quantity: input.tokens, name: `${input.tokens} Saldo Token SIPESA` }],
    customer_details: { first_name: input.name, email: input.email },
    callbacks: { finish: input.returnUrl, error: input.returnUrl },
    gopay: { enable_callback: true, callback_url: input.returnUrl },
  };
}

export function parseMidtransExpiry(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const match = value.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)(?: ([+-]\d{4}))?$/);
  if (!match) return null;
  const offset = match[3] ?? "+0700";
  const iso = `${match[1]}T${match[2]}${offset.slice(0, 3)}:${offset.slice(3)}`;
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? null : time.toISOString();
}

export function unsentSnapTokenTimedOut(tx: StoredMidtransPayment, now: number): boolean {
  const created = Date.parse(String(tx.created_at || ""));
  return tx.status === "pending" && tx.checkout_flow === "snap_popup" && !tx.snap_token &&
    Number.isFinite(created) && now >= created + 120_000;
}

export function legacyRedirectResumeUnavailable(tx: StoredMidtransPayment): boolean {
  return tx.status === "pending" && !tx.snap_token && tx.checkout_flow !== "snap_popup";
}

export function snapSessionCannotPayAfter404(tx: StoredMidtransPayment, now: number): boolean {
  const created = Date.parse(String(tx.snap_token_created_at || tx.created_at || ""));
  // Snap tokens have a maximum seven-day lifetime. Use an extra day for
  // clock drift. Call this only after Get Status 404 and no credit ledger.
  return tx.status === "pending" && !tx.payment_type && !tx.payment_expires_at &&
    Number.isFinite(created) && now >= created + 8 * 24 * 60 * 60 * 1000;
}

export type StoredMidtransPayment = {
  id: string; org_id: string; user_id?: string | null; amount_tokens: number;
  amount_idr: number; status: string; environment?: MidtransEnvironment;
  billing_ledger_id?: string | null; created_at?: string; snap_token?: string | null;
  snap_token_created_at?: string | null;
  checkout_flow?: string; payment_type?: string | null; va_bank?: string | null;
  payment_expires_at?: string | null; last_attempt_status?: string | null;
  midtrans_status?: string | null;
  [key: string]: unknown;
};

export type MidtransStatus = {
  order_id?: unknown; status_code?: unknown; gross_amount?: unknown;
  transaction_status?: unknown; fraud_status?: unknown; payment_type?: unknown;
  expiry_time?: unknown; va_numbers?: unknown; permata_va_number?: unknown;
};

export async function fetchMidtransStatus(
  orderId: string, environment: MidtransEnvironment, serverKey: string,
  fetcher: typeof fetch = fetch,
): Promise<MidtransStatus | null> {
  const host = environment === "production" ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
  const response = await fetcher(`${host}/v2/${encodeURIComponent(orderId)}/status`, {
    headers: { Authorization: `Basic ${btoa(serverKey + ":")}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  // Snap may return 404 before the customer selects a payment method.
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Midtrans Get Status HTTP ${response.status}`);
  const body = await response.json();
  // Some Midtrans gateways carry the API status in JSON even with HTTP 200.
  // This response has no order/amount fields and must not enter validation.
  if (body?.status_code === "404") return null;
  if (body?.status_code === "401" || body?.status_code === "400") throw new Error(`Midtrans Get Status code ${body.status_code}`);
  return body;
}

export function canCancelMidtransStatus(status: MidtransStatus, tx: StoredMidtransPayment, environment: MidtransEnvironment): boolean {
  return !validateMidtransStatus(status, tx, environment) && status.transaction_status === "pending" &&
    (status.status_code === "201" || status.status_code === "200");
}

export function midtransCancellationPath(status: MidtransStatus | null, tx: StoredMidtransPayment, environment: MidtransEnvironment) {
  if (!status) return tx.snap_token ? "snap_session" as const : "legacy" as const;
  if (validateMidtransStatus(status, tx, environment)) return "invalid" as const;
  return canCancelMidtransStatus(status, tx, environment) ? "transaction" as const : "synchronize" as const;
}

export type SnapCancellation = "cancelled" | "already_cancelled" | "in_progress" | "not_found" | "rejected";

export function confirmedSnapSessionCancellation(result: SnapCancellation, status: MidtransStatus | null, tx: StoredMidtransPayment): boolean {
  return Boolean(tx.snap_token && tx.status === "pending" && status === null &&
    (result === "cancelled" || result === "already_cancelled"));
}

export async function cancelSnapSession(
  token: string, environment: MidtransEnvironment, serverKey: string,
  fetcher: typeof fetch = fetch,
): Promise<{ kind: SnapCancellation; httpStatus: number }> {
  const host = environment === "production" ? "https://app.midtrans.com" : "https://app.sandbox.midtrans.com";
  const response = await fetcher(`${host}/snap/v1/transactions/${encodeURIComponent(token)}/cancel`, {
    method: "POST", headers: { Authorization: serverKey, "Content-Type": "application/json", Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  const body = await response.json().catch(() => null);
  if (response.ok && typeof body?.canceled_at === "string" && !Number.isNaN(Date.parse(body.canceled_at))) return { kind: "cancelled", httpStatus: response.status };
  const messages = Array.isArray(body?.error_messages) ? body.error_messages.filter((x: unknown) => typeof x === "string").join(" ").toLowerCase() : "";
  if (messages.includes("already canceled")) return { kind: "already_cancelled", httpStatus: response.status };
  if (messages.includes("on progress")) return { kind: "in_progress", httpStatus: response.status };
  if (messages.includes("token not found")) return { kind: "not_found", httpStatus: response.status };
  return { kind: "rejected", httpStatus: response.status };
}

export async function cancelMidtransTransaction(
  orderId: string, environment: MidtransEnvironment, serverKey: string,
  fetcher: typeof fetch = fetch,
): Promise<{ accepted: boolean; httpStatus: number; statusCode: string | null }> {
  const host = environment === "production" ? "https://api.midtrans.com" : "https://api.sandbox.midtrans.com";
  const response = await fetcher(`${host}/v2/${encodeURIComponent(orderId)}/cancel`, {
    method: "POST", headers: { Authorization: `Basic ${btoa(serverKey + ":")}`, Accept: "application/json" },
    signal: AbortSignal.timeout(8_000),
  });
  // A refusal can mean that a payment completed concurrently. The caller
  // must query Get Status again; neither response changes a local order.
  const body = await response.json().catch(() => null);
  return { accepted: response.ok && body?.transaction_status === "cancel" && body?.status_code === "200",
    httpStatus: response.status, statusCode: typeof body?.status_code === "string" ? body.status_code : null };
}

export function validateMidtransStatus(status: MidtransStatus, tx: StoredMidtransPayment, activeEnvironment: MidtransEnvironment): string | null {
  if (tx.environment !== activeEnvironment || orderEnvironment(tx.id) !== activeEnvironment) return "environment_mismatch";
  if (status.order_id !== tx.id) return "order_mismatch";
  const amount = status.gross_amount;
  if (typeof amount !== "string" && typeof amount !== "number") return "amount_missing";
  if (!/^[0-9]+(?:\.0{1,2})?$/.test(String(amount)) || Number(amount) !== tx.amount_idr) return "amount_mismatch";
  if (!Number.isSafeInteger(tx.amount_tokens) || tx.amount_tokens <= 0 || !Number.isSafeInteger(tx.amount_idr) || tx.amount_idr <= 0) return "stored_payment_invalid";
  if (typeof status.status_code !== "string" || typeof status.transaction_status !== "string") return "status_invalid";
  return null;
}

export function midtransPaymentOutcome(status: MidtransStatus): "paid" | "failed" | "pending" | "review" {
  // Midtrans: for both settlement and capture, fraud_status must be accept
  // when present; some payment methods omit it entirely.
  if (status.status_code === "200" && (status.fraud_status == null || status.fraud_status === "accept") &&
      (status.transaction_status === "settlement" || status.transaction_status === "capture")) return "paid";
  if (["deny", "cancel", "expire", "failure"].includes(String(status.transaction_status))) return "failed";
  if (["pending", "authorize", "capture"].includes(String(status.transaction_status))) return "pending";
  return "review";
}

// Shared by signed webhooks and authenticated Midtrans Get Status responses.
export async function applyMidtransStatus(supa: any, tx: StoredMidtransPayment, status: MidtransStatus, activeEnvironment: MidtransEnvironment) {
  const invalid = validateMidtransStatus(status, tx, activeEnvironment);
  if (invalid) return { kind: "invalid" as const, reason: invalid };
  const outcome = midtransPaymentOutcome(status);
  const txKey = `midtrans_tx:${tx.id}`;
  const paymentType = typeof status.payment_type === "string" ? status.payment_type.slice(0, 64) : tx.payment_type;
  const vaBank = Array.isArray(status.va_numbers) && typeof status.va_numbers[0]?.bank === "string" ? status.va_numbers[0].bank.slice(0, 32) : tx.va_bank;
  const paymentExpiry = parseMidtransExpiry(status.expiry_time) ?? tx.payment_expires_at;
  const details = { payment_type: paymentType, va_bank: vaBank, payment_expires_at: paymentExpiry, midtrans_status: status.transaction_status };
  if (outcome === "paid") {
    // The database RPC holds the balance row lock and has a unique
    // (provider, external_reference) constraint. Both callers can race safely.
    const { data: mutation, error } = await supa.rpc("apply_billing_mutation", {
      p_org_id: tx.org_id, p_token_delta: tx.amount_tokens,
      p_transaction_type: "topup", p_amount_idr: tx.amount_idr,
      p_description: `Top-up otomatis (${tx.amount_tokens} token) - Order ID: ${tx.id}`,
      p_ref_type: "midtrans", p_ref_id: null, p_actor_user_id: tx.user_id || null,
      p_provider: "midtrans", p_external_reference: tx.id,
      p_metadata: { environment: activeEnvironment, transaction_status: status.transaction_status, fraud_status: status.fraud_status || null },
      p_floor_at_zero: false,
    });
    if (error) throw error;
    const next = { ...tx, ...details, status: "success", settled_at: tx.settled_at || new Date().toISOString(), billing_ledger_id: mutation?.ledger_id || tx.billing_ledger_id || null };
    const { error: saveError } = await supa.from("key_info").update({ value: next }).eq("key", txKey);
    if (saveError) throw saveError;
    return { kind: mutation?.applied ? "credited" as const : "duplicate" as const, ledgerId: mutation?.ledger_id || null };
  }
  if (tx.status === "success") return { kind: outcome === "failed" ? "review" as const : "duplicate" as const };
  // Snap can report a denied attempt followed by a successful attempt under
  // the same order ID. Keep it eligible for Get Status reconciliation.
  if (outcome === "failed" && ["deny", "failure"].includes(String(status.transaction_status))) {
    const { error } = await supa.from("key_info").update({ value: { ...tx, ...details, last_attempt_status: status.transaction_status } }).eq("key", txKey).filter("value->>status", "eq", "pending");
    if (error) throw error;
    return { kind: "attempt_failed" as const };
  }
  if (outcome === "failed" && tx.status === "pending") {
    const next = { ...tx, ...details, status: status.transaction_status === "expire" ? "expired" : status.transaction_status === "cancel" ? "cancelled" : "failed",
      failed_at: new Date().toISOString(),
      post_close_recheck_at: ["cancel", "expire"].includes(String(status.transaction_status)) ? new Date(Date.now() + 120_000).toISOString() : null };
    const { error } = await supa.from("key_info").update({ value: next }).eq("key", txKey).filter("value->>status", "eq", "pending");
    if (error) throw error;
  }
  if (outcome === "pending" && tx.status === "pending") {
    const { error } = await supa.from("key_info").update({ value: { ...tx, ...details } }).eq("key", txKey).filter("value->>status", "eq", "pending");
    if (error) throw error;
  }
  return { kind: outcome };
}
