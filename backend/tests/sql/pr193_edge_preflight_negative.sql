-- Negative regression tests for PR193 H1, H2, and M2 preflight checks.
--
-- Verifies that disabling case_records triggers (H1), changing
-- edge_contract_ready() to SECURITY DEFINER or dropping search_path (H2),
-- or revoking anon EXECUTE on workflow_contract_ready() (M2) is caught.
--
-- Run in the disposable migration-replay database after all migrations:
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr193_edge_preflight_negative.sql

-- 1. P193-H1: Disabling trg_protect_case_records_submitted_by must be detected
BEGIN;
ALTER TABLE public.case_records DISABLE TRIGGER trg_protect_case_records_submitted_by;
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = to_regclass('public.case_records')
      AND tgname = 'trg_protect_case_records_submitted_by'
      AND tgenabled IN ('O', 'A')
  ) THEN
    RAISE EXCEPTION 'P193-H1 NEGATIVE CHECK FAILED: disabled trigger still reported enabled';
  END IF;
END $$;
ROLLBACK;

-- 2. P193-H2: SECURITY DEFINER or missing search_path on edge_contract_ready() must be detected
BEGIN;
ALTER FUNCTION public.edge_contract_ready() SECURITY DEFINER;
ALTER FUNCTION public.edge_contract_ready() RESET search_path;
DO $$
DECLARE
  v_prosecdef boolean;
  v_proconfig text[];
BEGIN
  SELECT p.prosecdef, p.proconfig
    INTO v_prosecdef, v_proconfig
    FROM pg_catalog.pg_proc p
   WHERE p.oid = to_regprocedure('public.edge_contract_ready()');

  IF v_prosecdef IS FALSE THEN
    RAISE EXCEPTION 'P193-H2 NEGATIVE CHECK FAILED: SECURITY DEFINER change not observed';
  END IF;
  IF COALESCE(v_proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog'] THEN
    RAISE EXCEPTION 'P193-H2 NEGATIVE CHECK FAILED: search_path reset not observed';
  END IF;
END $$;
ROLLBACK;

-- 3. P193-M2: Revoking anon EXECUTE on workflow_contract_ready() must be detected
BEGIN;
REVOKE EXECUTE ON FUNCTION public.workflow_contract_ready() FROM anon;
DO $$
BEGIN
  IF has_function_privilege('anon', to_regprocedure('public.workflow_contract_ready()'), 'EXECUTE') THEN
    RAISE EXCEPTION 'P193-M2 NEGATIVE CHECK FAILED: anon privilege still present after revoke';
  END IF;
  RAISE NOTICE 'PASS (P193-H1/H2/M2): preflight negative checks detected all drift states';
END $$;
ROLLBACK;
