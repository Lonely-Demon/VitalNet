-- Run after ci_rls_regression_check.sql in the disposable replay database.
-- Reuse its synthetic facilities and users. Leave no workflow changes behind.
BEGIN;
SET LOCAL ROLE anon;
DO $$
BEGIN
  IF public.workflow_contract_ready() IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Workflow contract unavailable to startup probe';
  END IF;
END $$;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000d01"}', true);
INSERT INTO public.referrals (case_id, referred_by, referring_facility_id, receiving_facility_id, reason, urgency)
VALUES ('00000000-0000-0000-0000-00000000ca01', auth.uid(),
        '00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000f2',
        'CI referral', 'URGENT');
DO $$
BEGIN
  IF has_function_privilege(current_user, 'public.fn_mark_referral_followup_due(uuid,uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'Standalone follow-up RPC remains accessible';
  END IF;
  BEGIN
    INSERT INTO public.referrals (case_id, referred_by, referring_facility_id, receiving_facility_id, reason, urgency)
    SELECT case_id, referred_by, referring_facility_id, receiving_facility_id, reason, urgency
    FROM public.referrals WHERE reason = 'CI referral';
    RAISE EXCEPTION 'Duplicate active transfer accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  UPDATE public.referrals SET status = 'acknowledged' WHERE reason = 'CI referral';
  IF FOUND THEN RAISE EXCEPTION 'Sending doctor advanced transfer'; END IF;
END $$;
SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000a02"}', true);
DO $$
BEGIN
  BEGIN
    UPDATE public.referrals SET case_id = '00000000-0000-0000-0000-00000000ca02'
    WHERE reason = 'CI referral';
    RAISE EXCEPTION 'Referral was reassigned to another case';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    UPDATE public.referrals SET status = 'completed' WHERE reason = 'CI referral';
    RAISE EXCEPTION 'Completion allowed before arrival';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  UPDATE public.referrals SET status = 'acknowledged' WHERE reason = 'CI referral';
  UPDATE public.referrals SET status = 'patient_arrived' WHERE reason = 'CI referral';
  UPDATE public.referrals SET status = 'completed' WHERE reason = 'CI referral';
  IF NOT FOUND THEN RAISE EXCEPTION 'Receiving admin could not complete transfer'; END IF;
END $$;
RESET ROLE;
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.case_records
    WHERE id = '00000000-0000-0000-0000-00000000ca01'
      AND follow_up_required AND follow_up_completed_at IS NULL
      AND follow_up_due_at = now() + interval '48 hours') THEN
    RAISE EXCEPTION 'Completion did not schedule originating case follow-up';
  END IF;
END $$;
ROLLBACK;
