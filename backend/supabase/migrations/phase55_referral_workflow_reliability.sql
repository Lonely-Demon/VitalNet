-- Phase 55: atomic referral workflow reliability.
BEGIN;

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
        follow_up_due_at = now() + interval '48 hours',
        follow_up_completed_at = NULL,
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

DROP TRIGGER IF EXISTS trg_schedule_referral_followup ON public.referrals;
CREATE TRIGGER trg_schedule_referral_followup
  AFTER UPDATE OF status, case_id, referred_by, referring_facility_id, receiving_facility_id ON public.referrals
  FOR EACH ROW
  EXECUTE FUNCTION public.schedule_referral_followup_on_completion();

REVOKE ALL ON FUNCTION public.schedule_referral_followup_on_completion() FROM PUBLIC;
-- Scheduling now occurs only inside the referral completion transaction.
REVOKE ALL ON FUNCTION public.fn_mark_referral_followup_due(uuid, uuid) FROM authenticated;
COMMIT;
