-- Disposable, empty PostgreSQL database only, never an application database.
-- Execute this test in three parts with the actual phase 55 and 56 migrations between
-- fixture and assertions. No credentials, network services or patient data.
CREATE ROLE authenticated;
CREATE ROLE anon;
CREATE FUNCTION public.fn_open_case_counts() RETURNS int LANGUAGE sql AS $$ SELECT 0 $$;
CREATE SCHEMA auth;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql AS $$ SELECT '00000000-0000-0000-0000-000000000001'::uuid $$;
CREATE TABLE profiles (id uuid, role text, is_active boolean, facility_id uuid);
INSERT INTO profiles VALUES (auth.uid(), 'doctor', true, auth.uid());
CREATE TABLE case_records (
  id uuid PRIMARY KEY, follow_up_required boolean, follow_up_due_at timestamptz,
  follow_up_completed_at timestamptz, updated_at timestamptz, deleted_at timestamptz
);
CREATE TABLE referrals (id int PRIMARY KEY, case_id uuid, receiving_facility_id uuid, status text, referred_by uuid, referring_facility_id uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE FUNCTION fn_mark_referral_followup_due(uuid, uuid) RETURNS void LANGUAGE sql AS $$ SELECT NULL::void $$;
-- APPLY_PHASE_55_AND_56
INSERT INTO case_records(id) VALUES (auth.uid());
INSERT INTO referrals (id, case_id, receiving_facility_id, status) VALUES (1, auth.uid(), auth.uid(), 'pending');
UPDATE referrals SET status='acknowledged' WHERE id=1;
UPDATE referrals SET status='patient_arrived' WHERE id=1;
DO $$
BEGIN
  BEGIN
    INSERT INTO referrals VALUES (2, auth.uid(), auth.uid(), 'pending');
    RAISE EXCEPTION 'duplicate transfer accepted';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  UPDATE referrals SET status='completed' WHERE id=1;
  IF NOT EXISTS (SELECT FROM case_records WHERE follow_up_required AND follow_up_due_at = now() + interval '48 hours') THEN
    RAISE EXCEPTION 'first follow-up missing';
  END IF;
  UPDATE case_records SET follow_up_completed_at=now(), follow_up_required=false, follow_up_due_at=now()-interval '1 day';
  INSERT INTO referrals (id, case_id, receiving_facility_id, status) VALUES (2, auth.uid(), auth.uid(), 'pending');
  UPDATE referrals SET status='acknowledged' WHERE id=2;
  UPDATE referrals SET status='patient_arrived' WHERE id=2;
  UPDATE case_records SET deleted_at=now();
  BEGIN
    UPDATE referrals SET status='completed' WHERE id=2;
    RAISE EXCEPTION 'completed despite deleted case';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  IF (SELECT status FROM referrals WHERE id=2) <> 'patient_arrived' THEN
    RAISE EXCEPTION 'completion was not rolled back';
  END IF;
  UPDATE case_records SET deleted_at=NULL;
  UPDATE referrals SET status='completed' WHERE id=2;
  IF NOT EXISTS (SELECT FROM case_records WHERE follow_up_required AND follow_up_completed_at IS NOT NULL AND follow_up_due_at = now() - interval '1 day') THEN
    RAISE EXCEPTION 'second follow-up failed to preserve existing schedule or completion';
  END IF;
END $$;
SET ROLE anon;
DO $$
BEGIN
  IF public.workflow_contract_ready() IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'workflow contract should pass';
  END IF;
END $$;
RESET ROLE;
ALTER TABLE referrals DISABLE TRIGGER trg_schedule_referral_followup;
DO $$
BEGIN
  IF public.workflow_contract_ready() IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'disabled trigger missed';
  END IF;
END $$;
