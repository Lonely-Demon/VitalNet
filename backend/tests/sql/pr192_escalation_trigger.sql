-- Review reproduction test for PR192 C1.
--
-- Expected on PR192 head 9556bd24: the DO block raises
--   ESCALATION UPDATE REJECTED FOR NULL-SUBMITTER STUB: ...
-- Expected after the fix: the script prints PASS and rolls back.
--
-- Run in the disposable migration-replay database after
-- backend/supabase/ci_rls_regression_check.sql (for the f1 facility fixture):
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr192_escalation_trigger.sql

BEGIN;

-- A webhook-created EMERGENCY stub has submitted_by NULL. This is the exact
-- shape produced by apps/api/.../routes/cases.ts (SMS gateway).
INSERT INTO public.case_records (
  id, client_id, submitted_by, facility_id, patient_age, patient_sex,
  chief_complaint, symptoms, triage_level, is_sms_stub, created_at
) VALUES (
  '00000000-0000-0000-0000-00000000ce01',
  '00000000-0000-0000-0000-00000000cd01',
  NULL,
  '00000000-0000-0000-0000-0000000000f1',
  30, 'female', 'fever', ARRAY['fever'], 'EMERGENCY', true, now()
);

-- Simulate the service-role escalation update from push.ts. auth.uid() is NULL
-- and auth.role() is 'service_role', so phase57's fast path must permit the
-- update on a NULL-submitter stub.
SELECT set_config('request.jwt.claims', '{"role":"service_role"}', true);

DO $$
BEGIN
  BEGIN
    UPDATE public.case_records
       SET last_escalated_at = now()
     WHERE id = '00000000-0000-0000-0000-00000000ce01';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE EXCEPTION 'ESCALATION UPDATE REJECTED FOR NULL-SUBMITTER STUB: %', SQLERRM;
  END;
  IF NOT EXISTS (
    SELECT 1 FROM public.case_records
    WHERE id = '00000000-0000-0000-0000-00000000ce01'
      AND last_escalated_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'ESCALATION UPDATE DID NOT PERSIST last_escalated_at';
  END IF;
  RAISE NOTICE 'PASS: service-role escalation update succeeded on a NULL-submitter stub';
END $$;

ROLLBACK;
