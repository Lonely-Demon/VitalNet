-- Run after ci_rls_regression_check.sql. All fixtures are synthetic.
BEGIN;
UPDATE public.case_records SET is_sms_stub = true, follow_up_required = true,
  follow_up_due_at = now(), reviewed_at = now(), needs_review = true
WHERE id = '00000000-0000-0000-0000-00000000ca01';

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims', '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000e01"}', true);
DO $$
DECLARE
  cid constant uuid := '00000000-0000-0000-0000-00000000ca01';
  result jsonb;
BEGIN
  BEGIN
    UPDATE public.case_records SET is_sms_stub = false, doctor_notes = 'forbidden' WHERE id = cid;
    RAISE EXCEPTION 'SMS promotion modified clinician columns';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.case_records SET is_sms_stub = false, model_tier = 'URGENT',
    rules_fired = '[]', model_agreed = false, llm_model_used = 'synthetic',
    llm_status = 'fallback', paediatric_advisory = '{}', human_review_requested = true,
    human_review_reason = 'synthetic', triage_level = 'URGENT', needs_review = false
  WHERE id = cid;
  IF NOT EXISTS (SELECT FROM public.case_records WHERE id = cid AND NOT is_sms_stub
    AND triage_level = 'ROUTINE' AND triage_priority = 2 AND needs_review
    AND model_tier = 'URGENT' AND human_review_requested) THEN
    RAISE EXCEPTION 'SMS promotion failed to preserve clinical review';
  END IF;
  BEGIN
    UPDATE public.case_records SET follow_up_required = false WHERE id = cid;
    RAISE EXCEPTION 'Follow-up cleared without completion';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  UPDATE public.case_records SET follow_up_required = false, follow_up_completed_at = now() WHERE id = cid;
  IF NOT FOUND THEN RAISE EXCEPTION 'Submitter follow-up failed'; END IF;
  BEGIN
    UPDATE public.case_records SET deleted_at = now(), patient_name = '[REDACTED — DSR ERASURE]' WHERE id = cid;
    RAISE EXCEPTION 'Ordinary submitter forged RPC erasure';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  result := public.fn_erase_case_pii(cid);
  IF result->>'status' IS DISTINCT FROM 'erased' THEN RAISE EXCEPTION 'Erasure failed'; END IF;
  result := public.fn_erase_case_pii(cid);
  IF result->>'status' IS DISTINCT FROM 'already_revoked' THEN RAISE EXCEPTION 'Erasure retry failed'; END IF;
END $$;
ROLLBACK;
