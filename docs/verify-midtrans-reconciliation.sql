-- Read-only verification after applying 20261216120000_midtrans_reconciliation_claim.sql.
-- Expected: function_exists, security_definer, index_exists, index_valid,
-- index_ready, service_role_execute = true; public/anon/authenticated = false.
-- This does not call the claim function, which would lease pending orders.
WITH target AS (
  SELECT
    to_regprocedure('public.claim_midtrans_reconciliation(text,uuid,integer,integer)') AS fn_oid,
    to_regclass('public.idx_key_info_midtrans_reconcile_due') AS index_oid
)
SELECT
  fn_oid IS NOT NULL AS function_exists,
  COALESCE((SELECT p.prosecdef FROM pg_proc p WHERE p.oid = fn_oid), false) AS security_definer,
  index_oid IS NOT NULL AS index_exists,
  COALESCE((SELECT i.indisvalid FROM pg_index i WHERE i.indexrelid = index_oid), false) AS index_valid,
  COALESCE((SELECT i.indisready FROM pg_index i WHERE i.indexrelid = index_oid), false) AS index_ready,
  CASE WHEN fn_oid IS NULL THEN false ELSE has_function_privilege('service_role', fn_oid, 'EXECUTE') END AS service_role_execute,
  COALESCE((SELECT EXISTS (
    SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) AS acl
    WHERE acl.grantee = 0 AND acl.privilege_type = 'EXECUTE'
  ) FROM pg_proc p WHERE p.oid = fn_oid), false) AS public_execute,
  CASE WHEN fn_oid IS NULL THEN false ELSE has_function_privilege('anon', fn_oid, 'EXECUTE') END AS anon_execute,
  CASE WHEN fn_oid IS NULL THEN false ELSE has_function_privilege('authenticated', fn_oid, 'EXECUTE') END AS authenticated_execute
FROM target;

-- Optional definition inspection; both rows must match the expected objects.
SELECT 'function' AS object_type, pg_get_functiondef(to_regprocedure('public.claim_midtrans_reconciliation(text,uuid,integer,integer)')) AS definition
WHERE to_regprocedure('public.claim_midtrans_reconciliation(text,uuid,integer,integer)') IS NOT NULL
UNION ALL
SELECT 'index', pg_get_indexdef(to_regclass('public.idx_key_info_midtrans_reconcile_due'))
WHERE to_regclass('public.idx_key_info_midtrans_reconcile_due') IS NOT NULL;
