-- Phase 55: atomic referral workflow reliability.
BEGIN;

-- Reconcile any pre-existing duplicate active referrals per case before
-- creating the unique partial index, keeping the earliest row.
DO $$
DECLARE
  v_active_rows integer;
  v_distinct_cases integer;
BEGIN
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

  SELECT count(*), count(DISTINCT case_id)
    INTO v_active_rows, v_distinct_cases
    FROM public.referrals
   WHERE status IN ('pending', 'acknowledged', 'patient_arrived');

  IF v_active_rows <> v_distinct_cases THEN
    RAISE EXCEPTION 'Active referral deduplication invariant failed (% rows vs % cases)',
      v_active_rows, v_distinct_cases;
  END IF;
END $$;

-- One active transfer per case. The database constraint closes the race
-- between application-side duplicate checks and concurrent inserts.
CREATE UNIQUE INDEX IF NOT EXISTS idx_referrals_one_active_per_case
  ON public.referrals (case_id)
  WHERE status IN ('pending', 'acknowledged', 'patient_arrived');

-- Schedule originating-worker follow-up in the same transaction as the
-- referral status transition. A failed case update rolls back completion.
CREATE OR REPLACE FUNCTION public.schedule_referral_followup_on_completion()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role text;
  v_facility_id uuid;
  v_rows integer;
BEGIN
  -- Follow-up must always target the case and facilities approved at creation.
  -- Erasure may still redact reason and SBAR without changing the linkage.
  IF (NEW.case_id, NEW.referred_by, NEW.referring_facility_id, NEW.receiving_facility_id)
     IS DISTINCT FROM
     (OLD.case_id, OLD.referred_by, OLD.referring_facility_id, OLD.receiving_facility_id) THEN
    RAISE EXCEPTION 'referral linkage is immutable' USING ERRCODE = '22023';
  END IF;
  IF NEW.status IS NOT DISTINCT FROM OLD.status THEN
    RETURN NEW;
  END IF;
  IF NOT (
    (OLD.status = 'pending' AND NEW.status IN ('acknowledged', 'cancelled')) OR
    (OLD.status = 'acknowledged' AND NEW.status IN ('patient_arrived', 'cancelled')) OR
    (OLD.status = 'patient_arrived' AND NEW.status IN ('completed', 'cancelled'))
  ) THEN
    RAISE EXCEPTION 'invalid referral transition' USING ERRCODE = '22023';
  END IF;
  IF NEW.status = 'completed' THEN
    SELECT role, facility_id INTO v_role, v_facility_id
    FROM public.profiles WHERE id = auth.uid() AND is_active = true;
    IF v_role IS NULL OR v_role NOT IN ('doctor', 'facility_admin', 'admin', 'super_admin') THEN
      RAISE EXCEPTION 'insufficient_privilege' USING ERRCODE = '42501';
    END IF;
    IF v_role <> 'super_admin' AND v_facility_id IS DISTINCT FROM NEW.receiving_facility_id THEN
      RAISE EXCEPTION 'only receiving facility can complete referral' USING ERRCODE = '42501';
    END IF;
    UPDATE public.case_records
    SET follow_up_required = true,
        follow_up_due_at = COALESCE(follow_up_due_at, now() + interval '48 hours'),
        updated_at = now()
    WHERE id = NEW.case_id AND deleted_at IS NULL;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows <> 1 THEN
      RAISE EXCEPTION 'active case record not found for referral' USING ERRCODE = 'P0002';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.guard_referral_insert_status()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'pending' THEN
    RAISE EXCEPTION 'new referrals must start in pending status' USING ERRCODE = '22023';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_referral_insert_status ON public.referrals;
CREATE TRIGGER trg_guard_referral_insert_status
  BEFORE INSERT ON public.referrals
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_referral_insert_status();

DROP TRIGGER IF EXISTS trg_schedule_referral_followup ON public.referrals;
CREATE TRIGGER trg_schedule_referral_followup
  AFTER UPDATE OF status, case_id, referred_by, referring_facility_id, receiving_facility_id ON public.referrals
  FOR EACH ROW
  EXECUTE FUNCTION public.schedule_referral_followup_on_completion();

REVOKE ALL ON FUNCTION public.guard_referral_insert_status() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.schedule_referral_followup_on_completion() FROM PUBLIC;
-- Scheduling now occurs only inside the referral completion transaction.
REVOKE ALL ON FUNCTION public.fn_mark_referral_followup_due(uuid, uuid) FROM authenticated;
COMMIT;
