import { orderEnvironment, type StoredMidtransPayment } from "./midtrans-payment.ts";

export type BillingLedger = {
  id: string; org_id: string; type: string; tokens_delta: number | string;
  amount_idr: number | string; provider?: string | null;
  external_reference?: string | null; created_at: string; description?: string | null;
};

export type BillingHistoryRow = {
  id: string; type: string; amount: number; date: string; description: string;
  status?: string; amount_idr?: number; payment_type?: string | null;
  va_bank?: string | null; payment_expires_at?: string | null;
  snap_session_expires_at?: null; last_attempt_status?: string | null;
  legacy_resume_unavailable?: boolean; can_resume?: boolean;
  can_cancel?: boolean;
  billing_ledger_id?: string;
};

export function matchingMidtransCredit(tx: StoredMidtransPayment, ledger: BillingLedger | null | undefined): boolean {
  return Boolean(ledger && ledger.provider === "midtrans" && ledger.external_reference === tx.id &&
    ledger.org_id === tx.org_id && ledger.type === "topup" &&
    Number(ledger.tokens_delta) === tx.amount_tokens && Number(ledger.amount_idr) === tx.amount_idr);
}

export function effectiveMidtransStatus(tx: StoredMidtransPayment, ledger: BillingLedger | null | undefined): string {
  if (matchingMidtransCredit(tx, ledger)) return "success";
  if (ledger?.provider === "midtrans" && ledger.external_reference === tx.id) return "review";
  if (["success", "settlement", "capture"].includes(tx.status)) return "review";
  if (["cancelled", "cancel"].includes(tx.status) || tx.midtrans_status === "cancel" || tx.midtrans_status === "snap_session_cancel") return "cancelled";
  if (["expired", "expire"].includes(tx.status) || tx.midtrans_status === "expire" || tx.midtrans_status === "snap_session_expire") return "expired";
  if (["failed", "failure", "deny"].includes(tx.status)) return "failed";
  return tx.status === "pending" ? "pending" : "review";
}

export function midtransStatusLabel(status: string): string {
  return status === "success" ? "Berhasil" : status === "pending" ? "Menunggu Pembayaran" :
    status === "cancelled" ? "Dibatalkan" : status === "expired" ? "Kedaluwarsa" :
    status === "failed" ? "Gagal" : "Perlu Pemeriksaan";
}

export function buildBillingHistory(
  ledgers: BillingLedger[], orders: StoredMidtransPayment[],
  canResume: (tx: StoredMidtransPayment) => boolean,
  canCancel: (tx: StoredMidtransPayment) => boolean = canResume,
) {
  const ordersById = new Map(orders.map((tx) => [tx.id, tx]));
  const creditByReference = new Map(ledgers.filter((ledger) => ledger.provider === "midtrans" && ledger.external_reference)
    .map((ledger) => [ledger.external_reference, ledger]));
  const credited = new Set<string>();
  const rows: BillingHistoryRow[] = ledgers.map((ledger): BillingHistoryRow => {
    const tx = ledger.provider === "midtrans" ? ordersById.get(ledger.external_reference || "") : undefined;
    if (tx && matchingMidtransCredit(tx, ledger)) {
      credited.add(tx.id);
      return {
        id: tx.id, type: "midtrans", amount: tx.amount_tokens, amount_idr: tx.amount_idr,
        date: ledger.created_at, description: "Top-up Midtrans", status: "success",
        payment_type: tx.payment_type || null, va_bank: tx.va_bank || null,
        payment_expires_at: tx.payment_expires_at || null,
        snap_session_expires_at: null, last_attempt_status: null,
        legacy_resume_unavailable: false, can_resume: false,
        can_cancel: false,
        billing_ledger_id: ledger.id,
      };
    }
    return {
      id: ledger.id, type: ledger.type, amount: Math.abs(Number(ledger.tokens_delta ?? 0)),
      date: ledger.created_at,
      description: ledger.description ?? (ledger.type === "topup" ? "Top-up token" : "Pemakaian token"),
      // An unmatched credit stays visible; never hide a ledger row on the
      // strength of a stale or incomplete order record.
    };
  });

  for (const tx of orders) {
    if (credited.has(tx.id)) continue;
    rows.push({
      id: tx.id, type: "midtrans", amount: tx.amount_tokens, amount_idr: tx.amount_idr,
      date: String(tx.created_at || ""), description: "Top-up Midtrans",
      status: effectiveMidtransStatus(tx, creditByReference.get(tx.id)),
      payment_type: tx.payment_type || null, va_bank: tx.va_bank || null,
      payment_expires_at: tx.payment_expires_at || null,
      snap_session_expires_at: null, last_attempt_status: tx.last_attempt_status || null,
      legacy_resume_unavailable: tx.status === "pending" && !tx.snap_token && tx.checkout_flow !== "snap_popup",
      can_resume: !creditByReference.has(tx.id) && tx.status === "pending" && canResume(tx) && orderEnvironment(tx.id) === tx.environment,
      can_cancel: !creditByReference.has(tx.id) && tx.status === "pending" && canCancel(tx) && orderEnvironment(tx.id) === tx.environment,
    });
  }
  return rows.sort((a, b) => Date.parse(String(b.date)) - Date.parse(String(a.date)));
}
