-- Preserve the phase 54 submitter allowlist while permitting the real
-- follow-up, SMS promotion and authenticated erasure workflows.
BEGIN;
CREATE OR REPLACE FUNCTION public.protect_case_records_clinical_columns()
RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  -- Generated columns are computed after BEFORE triggers. NEW has no
  -- meaningful priority yet, and clients cannot set it directly.
  allowed text[] := ARRAY['triage_priority', 'updated_at'];
BEGIN
  IF (auth.uid() IS NULL AND COALESCE(auth.role(), '') <> 'anon')
     OR auth.uid() IS DISTINCT FROM OLD.submitted_by THEN
    RETURN NEW;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.profiles p
    WHERE p.id = auth.uid() AND p.is_active
      AND p.role IN ('doctor', 'facility_admin', 'admin', 'super_admin')
  ) THEN
    RETURN NEW;
  END IF;

  IF NEW.deleted_at IS NOT NULL
     AND NEW.patient_name = '[REDACTED — DSR ERASURE]'
     AND EXISTS (
       SELECT 1 FROM pg_proc p
       WHERE p.oid = 'public.fn_erase_case_pii(uuid)'::regprocedure
         AND p.prosecdef AND p.proowner = current_user::regrole
     ) THEN
    -- The phase 53 RPC checks active role, ownership and facility before
    -- locking the row. An ordinary authenticated UPDATE cannot enter here.
    allowed := allowed || ARRAY[
      'patient_name', 'patient_location', 'chief_complaint', 'observations',
      'known_conditions', 'current_medications', 'human_review_reason',
      'doctor_notes', 'override_reason', 'briefing', 'deleted_at'
    ];
  ELSIF OLD.is_sms_stub AND NOT NEW.is_sms_stub THEN
    IF OLD.reviewed_at IS NOT NULL OR OLD.overridden_triage IS NOT NULL THEN
      NEW.triage_level := OLD.triage_level;
      NEW.needs_review := OLD.needs_review;
    END IF;
    allowed := allowed || ARRAY[
      'is_sms_stub', 'patient_name', 'patient_age', 'age_months', 'patient_sex',
      'patient_location', 'patient_key', 'chief_complaint', 'complaint_duration',
      'symptoms', 'observations', 'known_conditions', 'current_medications',
      'is_pregnant', 'muac_mm', 'contraindication_flags', 'temperature',
      'heart_rate', 'bp_systolic', 'bp_diastolic', 'spo2', 'respiratory_rate',
      'triage_level', 'triage_confidence', 'triage_model_version', 'risk_driver',
      'low_confidence', 'needs_review', 'deterioration_alert', 'deterioration_visit_count',
      'briefing', 'consent_captured', 'consent_captured_at', 'consent_given',
      'consent_timestamp', 'created_offline', 'client_submitted_at',
      'human_review_requested', 'human_review_reason', 'llm_model_used', 'llm_status',
      'paediatric_advisory', 'rules_fired', 'model_agreed', 'model_tier'
    ];
  ELSE
    allowed := allowed || ARRAY['deleted_at', 'human_review_requested', 'human_review_reason'];
    IF OLD.follow_up_required AND NOT NEW.follow_up_required
       AND OLD.follow_up_completed_at IS NULL AND NEW.follow_up_completed_at IS NOT NULL
       AND NEW.deleted_at IS NULL THEN
      allowed := allowed || ARRAY['follow_up_required', 'follow_up_completed_at'];
    END IF;
  END IF;

  IF (to_jsonb(NEW) - allowed) IS DISTINCT FROM (to_jsonb(OLD) - allowed) THEN
    RAISE EXCEPTION 'Invalid case submitter update' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
COMMENT ON FUNCTION public.protect_case_records_clinical_columns() IS 'VitalNet phase57 submitter continuity';
COMMIT;
