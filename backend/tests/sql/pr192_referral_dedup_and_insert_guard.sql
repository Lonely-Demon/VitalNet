-- Regression test for PR192 C3 (pre-index duplicate active referral dedup)
-- and PR192 C4 (BEFORE INSERT status guard on public.referrals).
--
-- Run in the disposable migration-replay database after
-- backend/supabase/ci_rls_regression_check.sql (fixtures: f1, f2, d01, ca01):
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr192_referral_dedup_and_insert_guard.sql

-- 1. P192-C4: Direct INSERT with status <> 'pending' must fail with ERRCODE 22023.
BEGIN;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000d01"}', true);

DO $$
BEGIN
  BEGIN
    INSERT INTO public.referrals (
      case_id, referred_by, referring_facility_id, receiving_facility_id,
      reason, urgency, status
    ) VALUES (
      '00000000-0000-0000-0000-00000000ca01',
      auth.uid(),
      '00000000-0000-0000-0000-0000000000f1',
      '00000000-0000-0000-0000-0000000000f2',
      'Forged completed referral on insert',
      'URGENT',
      'completed'
    );
    RAISE EXCEPTION 'INSERT GUARD FAILED: allowed direct insert with status=completed';
  EXCEPTION WHEN invalid_parameter_value THEN
    NULL;
  END;
  RAISE NOTICE 'PASS (P192-C4): direct referral insert with status=completed rejected with 22023';
END $$;

RESET ROLE;
ROLLBACK;

-- 2. P192-C3: Deduplicating pre-existing active referrals keeps the earliest row
-- and cancels duplicates so idx_referrals_one_active_per_case builds cleanly.
BEGIN;

DROP INDEX public.idx_referrals_one_active_per_case;

INSERT INTO public.referrals (
  id, case_id, referred_by, referring_facility_id, receiving_facility_id,
  reason, urgency, status, created_at
) VALUES (
  '00000000-0000-0000-0000-00000000f101',
  '00000000-0000-0000-0000-00000000ca01',
  '00000000-0000-0000-0000-000000000d01',
  '00000000-0000-0000-0000-0000000000f1',
  '00000000-0000-0000-0000-0000000000f2',
  'Earlier active referral',
  'URGENT',
  'pending',
  now() - interval '2 hours'
), (
  '00000000-0000-0000-0000-00000000f102',
  '00000000-0000-0000-0000-00000000ca01',
  '00000000-0000-0000-0000-000000000d01',
  '00000000-0000-0000-0000-0000000000f1',
  '00000000-0000-0000-0000-0000000000f2',
  'Later duplicate active referral',
  'URGENT',
  'pending',
  now() - interval '1 hour'
);

WITH ranked AS (
  SELECT
    id,
    ROW_NUMBER() OVER (PARTITION BY case_id ORDER BY created_at ASC, id ASC) AS rn
  FROM public.referrals
  WHERE status IN ('pending', 'acknowledged', 'patient_arrived')
)
UPDATE public.referrals r
   SET status = 'cancelled',
       updated_at = now()
  FROM ranked
 WHERE r.id = ranked.id
   AND ranked.rn > 1;

CREATE UNIQUE INDEX idx_referrals_one_active_per_case
  ON public.referrals (case_id)
  WHERE status IN ('pending', 'acknowledged', 'patient_arrived');

DO $$
BEGIN
  IF (SELECT status FROM public.referrals WHERE id = '00000000-0000-0000-0000-00000000f101') IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'DEDUP FAILED: earliest active referral was not preserved';
  END IF;
  IF (SELECT status FROM public.referrals WHERE id = '00000000-0000-0000-0000-00000000f102') IS DISTINCT FROM 'cancelled' THEN
    RAISE EXCEPTION 'DEDUP FAILED: duplicate active referral was not cancelled';
  END IF;
  RAISE NOTICE 'PASS (P192-C3): duplicate active referrals deduplicated and unique index rebuilt';
END $$;

ROLLBACK;
