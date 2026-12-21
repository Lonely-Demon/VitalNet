-- Review reproduction test for PR194 C1 & M2.
--
-- Exercises fn_promote_webhook_sms_stub(uuid, jsonb) end-to-end:
-- 1. Promoted webhook stub gets submitted_by = auth.uid() (e01) and preserves
--    existing clinician review/override state.
-- 2. Promoted row is immediately visible to the ASHA under asha_select_own.
-- 3. Idempotent retry with matching patient identity returns already_promoted;
--    mismatched identity returns conflict.
-- 4. Cross-facility or unassigned caller returns forbidden.
--
-- Run in the disposable migration-replay database after
-- backend/supabase/ci_rls_regression_check.sql (fixtures: f1, f2, e01, a02):
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr194_promotion_ownership.sql

BEGIN;

-- A webhook-created SMS stub already reviewed by a clinician while offline.
INSERT INTO public.case_records (
  id, client_id, submitted_by, facility_id, patient_name, patient_age, patient_sex,
  chief_complaint, symptoms, triage_level, needs_review, reviewed_at, overridden_triage,
  is_sms_stub, created_at
) VALUES (
  '00000000-0000-0000-0000-00000000ce02',
  '00000000-0000-0000-0000-00000000cd02',
  NULL,
  '00000000-0000-0000-0000-0000000000f1',
  'Stub Patient', 30, 'female', 'fever', ARRAY['fever'], 'URGENT', false,
  now(), 'URGENT', true, now()
);

-- Unassigned supervisor (b01) or cross-facility user (a02) cannot promote f1 stub.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000a02"}', true);

DO $$
DECLARE
  res jsonb;
BEGIN
  res := public.fn_promote_webhook_sms_stub(
    '00000000-0000-0000-0000-00000000cd02'::uuid,
    '{"patient_name":"Promoted Patient","patient_age":30,"patient_sex":"female","chief_complaint":"fever"}'::jsonb
  );
  IF res->>'status' IS DISTINCT FROM 'forbidden' THEN
    RAISE EXCEPTION 'CROSS-FACILITY PROMOTION SHOULD RETURN forbidden, got %', res;
  END IF;
END $$;

-- The ASHA at f1 (e01) promotes the webhook stub via fn_promote_webhook_sms_stub.
SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000e01"}', true);

DO $$
DECLARE
  res jsonb;
  v_count integer;
BEGIN
  res := public.fn_promote_webhook_sms_stub(
    '00000000-0000-0000-0000-00000000cd02'::uuid,
    '{"patient_name":"Promoted Patient","patient_age":30,"patient_sex":"female","chief_complaint":"fever","symptoms":["fever","chills"],"triage_level":"ROUTINE","needs_review":true,"temperature":38.5}'::jsonb
  );
  IF res->>'status' IS DISTINCT FROM 'promoted' THEN
    RAISE EXCEPTION 'EXPECTED promoted, got %', res;
  END IF;
  IF res->'row'->>'submitted_by' IS DISTINCT FROM '00000000-0000-0000-0000-000000000e01' THEN
    RAISE EXCEPTION 'PROMOTED STUB DID NOT ASSIGN submitted_by TO CALLER: %', res->'row'->>'submitted_by';
  END IF;
  IF res->'row'->>'triage_level' IS DISTINCT FROM 'URGENT' OR (res->'row'->>'needs_review')::boolean IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'PROMOTION OVERWROTE CLINICIAN REVIEW: %', res->'row';
  END IF;

  -- Visible under asha_select_own immediately after promotion
  SELECT count(*) INTO v_count
  FROM public.case_records
  WHERE id = '00000000-0000-0000-0000-00000000ce02';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'PROMOTED WEBHOOK STUB IS INVISIBLE TO THE ASHA UNDER asha_select_own';
  END IF;

  -- Idempotent retry with matching patient identity succeeds as already_promoted
  res := public.fn_promote_webhook_sms_stub(
    '00000000-0000-0000-0000-00000000cd02'::uuid,
    '{"patient_name":"Promoted Patient","patient_age":30,"patient_sex":"female","chief_complaint":"fever"}'::jsonb
  );
  IF res->>'status' IS DISTINCT FROM 'already_promoted' THEN
    RAISE EXCEPTION 'RETRY WITH MATCHING IDENTITY SHOULD RETURN already_promoted, got %', res;
  END IF;

  -- Retry with mismatched patient identity returns conflict
  res := public.fn_promote_webhook_sms_stub(
    '00000000-0000-0000-0000-00000000cd02'::uuid,
    '{"patient_name":"Different Patient","patient_age":30,"patient_sex":"female","chief_complaint":"fever"}'::jsonb
  );
  IF res->>'status' IS DISTINCT FROM 'conflict' THEN
    RAISE EXCEPTION 'RETRY WITH MISMATCHED IDENTITY SHOULD RETURN conflict, got %', res;
  END IF;

  RAISE NOTICE 'PASS: fn_promote_webhook_sms_stub assigned ownership, preserved review, and enforced idempotency';
END $$;

RESET ROLE;
ROLLBACK;
