-- Read only. Run in Supabase SQL Editor to inspect the reported Production
-- GoPay payment (5 tokens, IDR 6250). No balance, order, or ledger is changed.
WITH orders AS (
  SELECT k.key, k.value, k.value->>'id' AS order_id
  FROM public.key_info AS k
  WHERE k.key LIKE 'midtrans_tx:SIPESA-%'
    AND k.value->>'amount_tokens' = '5'
    AND k.value->>'amount_idr' = '6250'
), evidence AS (
  SELECT
    o.order_id,
    o.value->>'org_id' AS org_id,
    o.value->>'environment' AS environment,
    o.value->>'status' AS stored_status,
    o.value->>'billing_ledger_id' AS stored_ledger_id,
    o.value->>'payment_type' AS stored_payment_type,
    o.value->>'created_at' AS order_created_at,
    l.id AS ledger_id,
    l.provider,
    l.external_reference,
    l.type AS ledger_type,
    l.tokens_delta,
    l.amount_idr AS ledger_amount_idr,
    l.created_at AS ledger_created_at,
    b.tokens_balance AS current_org_balance
  FROM orders AS o
  LEFT JOIN public.billing_transactions AS l
    ON l.provider = 'midtrans' AND l.external_reference = o.order_id
  LEFT JOIN public.billing_balance AS b
    ON b.org_id::text = o.value->>'org_id'
)
SELECT *,
  (provider = 'midtrans'
    AND external_reference = order_id
    AND ledger_type = 'topup'
    AND tokens_delta = 5
    AND ledger_amount_idr = 6250) AS credit_matches_order
FROM evidence
ORDER BY order_created_at DESC;

-- Inspect other pending Production orders for the same organization after
-- identifying its org_id above. Replace the placeholder; do not paste keys.
SELECT
  value->>'id' AS order_id,
  value->>'status' AS stored_status,
  value->>'environment' AS environment,
  value->>'created_at' AS created_at,
  value->>'payment_type' AS payment_type,
  value->>'payment_expires_at' AS payment_expires_at,
  (value ? 'snap_token') AS has_saved_snap_token,
  value->>'billing_ledger_id' AS stored_ledger_id
FROM public.key_info
WHERE key LIKE 'midtrans_tx:SIPESA-%'
  AND value->>'org_id' = '<ORG_ID_FROM_FIRST_QUERY>'
  AND value->>'status' = 'pending'
ORDER BY value->>'created_at' DESC;
