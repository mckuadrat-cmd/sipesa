-- Claim only due, recent Midtrans orders. The claim is a lease so repeated
-- scheduler calls do not keep selecting the same old pending order.
CREATE INDEX IF NOT EXISTS idx_key_info_midtrans_reconcile_due
  ON public.key_info ((coalesce(value->>'next_reconcile_at', value->>'created_at')), key)
  WHERE key LIKE 'midtrans_tx:SIPESA-%' AND value->>'status' = 'pending';

CREATE OR REPLACE FUNCTION public.claim_midtrans_reconciliation(
  p_environment text,
  p_org_id uuid DEFAULT NULL,
  p_limit integer DEFAULT 25,
  p_lease_seconds integer DEFAULT 300
)
RETURNS TABLE(order_record jsonb)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_prefix text;
  v_now text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_cutoff text := to_char((clock_timestamp() - interval '14 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_next text;
BEGIN
  IF p_environment IS NULL OR p_environment NOT IN ('production', 'sandbox') THEN
    RAISE EXCEPTION 'Invalid Midtrans environment' USING ERRCODE = '22023';
  END IF;
  IF p_limit IS NULL OR p_limit < 1 OR p_limit > 25 OR p_lease_seconds IS NULL OR p_lease_seconds < 60 OR p_lease_seconds > 3600 THEN
    RAISE EXCEPTION 'Invalid Midtrans reconciliation limits' USING ERRCODE = '22023';
  END IF;
  v_prefix := CASE p_environment WHEN 'production' THEN 'midtrans_tx:SIPESA-PRD-TX-%' ELSE 'midtrans_tx:SIPESA-SBX-TX-%' END;
  v_next := to_char((clock_timestamp() + make_interval(secs => p_lease_seconds)) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');

  RETURN QUERY
  WITH due AS (
    SELECT k.key
    FROM public.key_info AS k
    WHERE k.key LIKE v_prefix
      AND k.value->>'environment' = p_environment
      AND k.value->>'status' = 'pending'
      AND k.value->>'created_at' >= v_cutoff
      AND coalesce(k.value->>'next_reconcile_at', k.value->>'created_at') <= v_now
      AND (p_org_id IS NULL OR k.value->>'org_id' = p_org_id::text)
    ORDER BY coalesce(k.value->>'next_reconcile_at', k.value->>'created_at'), k.key
    FOR UPDATE OF k SKIP LOCKED
    LIMIT p_limit
  ), claimed AS (
    UPDATE public.key_info AS k
    SET value = jsonb_set(
      jsonb_set(k.value, '{next_reconcile_at}', to_jsonb(v_next), true),
      '{last_reconciled_at}', to_jsonb(v_now), true
    )
    FROM due
    WHERE k.key = due.key
    RETURNING k.value
  )
  SELECT claimed.value FROM claimed;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_midtrans_reconciliation(text, uuid, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_midtrans_reconciliation(text, uuid, integer, integer) TO service_role;
