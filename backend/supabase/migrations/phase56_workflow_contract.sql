-- Apply after phase 55 and before rolling out the API. Read-only, no row access.
BEGIN;
CREATE OR REPLACE FUNCTION public.workflow_contract_ready()
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT to_regprocedure('public.fn_open_case_counts()') IS NOT NULL
    AND has_function_privilege('authenticated', to_regprocedure('public.fn_open_case_counts()'), 'EXECUTE') IS TRUE
    AND EXISTS (
      SELECT 1 FROM pg_trigger
      WHERE tgrelid = 'public.referrals'::regclass
        AND tgname = 'trg_schedule_referral_followup'
        AND tgfoid = 'public.schedule_referral_followup_on_completion()'::regprocedure
        AND tgenabled IN ('O', 'A')
    )
    AND EXISTS (
      SELECT 1 FROM pg_index
      WHERE indexrelid = to_regclass('public.idx_referrals_one_active_per_case')
        AND indrelid = 'public.referrals'::regclass
        AND indisvalid AND indisunique
    );
$$;
REVOKE ALL ON FUNCTION public.workflow_contract_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.workflow_contract_ready() TO anon, authenticated;
COMMIT;
