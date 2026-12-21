-- Negative regression tests for PR194 H4: edge_contract_ready() must fail
-- closed if RLS is disabled, required policies/triggers/unique index are
-- dropped, or stale policies exist.
--
-- Run in the disposable migration-replay database after all migrations:
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr194_edge_contract_negative.sql

-- 1. Disabled RLS on case_records must fail edge_contract_ready()
BEGIN;
ALTER TABLE public.case_records DISABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF public.edge_contract_ready() IS NOT FALSE THEN
    RAISE EXCEPTION 'edge_contract_ready() failed open when case_records RLS was disabled';
  END IF;
END $$;
ROLLBACK;

-- 2. Dropped asha_select_own policy must fail edge_contract_ready()
BEGIN;
DROP POLICY asha_select_own ON public.case_records;
DO $$
BEGIN
  IF public.edge_contract_ready() IS NOT FALSE THEN
    RAISE EXCEPTION 'edge_contract_ready() failed open when asha_select_own was dropped';
  END IF;
END $$;
ROLLBACK;

-- 3. Stale authenticated_insert policy must fail edge_contract_ready()
BEGIN;
CREATE POLICY authenticated_insert ON public.case_records FOR INSERT TO public WITH CHECK (true);
DO $$
BEGIN
  IF public.edge_contract_ready() IS NOT FALSE THEN
    RAISE EXCEPTION 'edge_contract_ready() failed open when stale authenticated_insert existed';
  END IF;
END $$;
ROLLBACK;

-- 4. Missing unique index on case_records(client_id) must fail edge_contract_ready()
BEGIN;
ALTER TABLE public.case_records
  DROP CONSTRAINT case_records_client_id_key,
  DROP CONSTRAINT case_records_client_id_unique;
DROP INDEX public.idx_case_records_client_id_unique;
DO $$
BEGIN
  IF public.edge_contract_ready() IS NOT FALSE THEN
    RAISE EXCEPTION 'edge_contract_ready() failed open when case_records(client_id) unique index was missing';
  END IF;
END $$;
ROLLBACK;

-- 5. Disabled referral insert guard trigger must fail edge_contract_ready()
BEGIN;
ALTER TABLE public.referrals DISABLE TRIGGER trg_guard_referral_insert_status;
DO $$
BEGIN
  IF public.edge_contract_ready() IS NOT FALSE THEN
    RAISE EXCEPTION 'edge_contract_ready() failed open when trg_guard_referral_insert_status was disabled';
  END IF;
  RAISE NOTICE 'PASS (P194-H4): edge_contract_ready() failed closed across all negative checks';
END $$;
ROLLBACK;
