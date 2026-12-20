-- Review reproduction test for PR192 C2.
--
-- Expected on PR192 head 9556bd24: the DO block raises
--   COMPLETING A REFERRAL OVERWROTE AN EXISTING FOLLOW-UP
-- Expected after the fix: the script prints PASS and rolls back.
--
-- Run in the disposable migration-replay database after
-- backend/supabase/ci_rls_regression_check.sql (fixtures: f1/f2, d01/a02, ca01):
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr192_followup_preservation.sql

BEGIN;

-- Give the fixture case an existing follow-up that is due in one hour and
-- already completed. Completing a referral must not reset either value.
UPDATE public.case_records
   SET follow_up_required = true,
       follow_up_due_at = now() + interval '1 hour',
       follow_up_completed_at = now()
 WHERE id = '00000000-0000-0000-0000-00000000ca01';

-- Doctor at PHC A creates a referral to PHC B.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000d01"}', true);

INSERT INTO public.referrals (
  case_id, referred_by, referring_facility_id, receiving_facility_id,
  reason, urgency
) VALUES (
  '00000000-0000-0000-0000-00000000ca01',
  auth.uid(),
  '00000000-0000-0000-0000-0000000000f1',
  '00000000-0000-0000-0000-0000000000f2',
  'Review follow-up preservation test',
  'URGENT'
);

-- Admin at PHC B (the receiving facility) completes the referral.
SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000a02"}', true);

UPDATE public.referrals
   SET status = 'acknowledged'
 WHERE case_id = '00000000-0000-0000-0000-00000000ca01'
   AND status = 'pending';

UPDATE public.referrals
   SET status = 'patient_arrived'
 WHERE case_id = '00000000-0000-0000-0000-00000000ca01'
   AND status = 'acknowledged';

UPDATE public.referrals
   SET status = 'completed'
 WHERE case_id = '00000000-0000-0000-0000-00000000ca01'
   AND status = 'patient_arrived';

RESET ROLE;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.case_records
    WHERE id = '00000000-0000-0000-0000-00000000ca01'
      AND follow_up_due_at >= now() + interval '2 hours'
  ) THEN
    RAISE EXCEPTION 'COMPLETING A REFERRAL OVERWROTE AN EXISTING FOLLOW-UP DUE DATE';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.case_records
    WHERE id = '00000000-0000-0000-0000-00000000ca01'
      AND follow_up_completed_at IS NULL
  ) THEN
    RAISE EXCEPTION 'COMPLETING A REFERRAL CLEARED AN EXISTING FOLLOW-UP COMPLETION';
  END IF;
  RAISE NOTICE 'PASS: existing follow-up due date and completion survived referral completion';
END $$;

ROLLBACK;
