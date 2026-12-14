-- Read-only check for a migration operator before switching the web build.
-- Run in psql with -X -v ON_ERROR_STOP=1. No application rows are read.
BEGIN READ ONLY;
DO $$
DECLARE
  probe regprocedure := to_regprocedure('public.edge_contract_ready()');
  continuity regprocedure := to_regprocedure('public.protect_case_records_clinical_columns()');
  missing text[] := ARRAY[]::text[];
  rec record;
  target regprocedure;
BEGIN
  IF obj_description(continuity, 'pg_proc') IS DISTINCT FROM 'VitalNet phase57 submitter continuity' THEN
    missing := array_append(missing, 'phase 57 submitter continuity marker');
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_policies
    WHERE schemaname = 'public' AND tablename = 'case_records' AND policyname = 'authenticated_insert'
  ) THEN
    missing := array_append(missing, 'stale policy case_records.authenticated_insert');
  END IF;
  FOR rec IN
    SELECT * FROM (VALUES
      ('anon', 'fn_client_event_record(uuid,text,jsonb)'),
      ('anon', 'fn_deterioration_count(text,text,integer)'),
      ('anon', 'fn_ears_daily_counts(uuid,timestamptz)'),
      ('anon', 'fn_erase_case_pii(uuid)'),
      ('anon', 'fn_mark_referral_followup_due(uuid,uuid)'),
      ('anon', 'fn_open_case_counts()'),
      ('anon', 'fn_outbreak_signal_counts(uuid,timestamptz)'),
      ('anon', 'fn_patient_recent_trajectory(text,integer)'),
      ('anon', 'fn_team_metrics(uuid,timestamptz)'),
      ('anon', 'fn_triage_metrics()'),
      ('anon', 'get_current_user_facility()'),
      ('anon', 'get_current_user_role()'),
      ('anon', 'fn_schema_fingerprint()'),
      ('anon', 'fn_list_policies()'),
      ('anon', 'schedule_referral_followup_on_completion()'),
      ('anon', 'prevent_case_review_mutation()'),
      ('authenticated', 'fn_mark_referral_followup_due(uuid,uuid)'),
      ('authenticated', 'fn_schema_fingerprint()'),
      ('authenticated', 'fn_list_policies()'),
      ('authenticated', 'schedule_referral_followup_on_completion()'),
      ('authenticated', 'prevent_case_review_mutation()')
    ) AS forbidden(caller, signature)
  LOOP
    target := to_regprocedure('public.' || rec.signature);
    IF target IS NOT NULL AND has_function_privilege(rec.caller, target, 'EXECUTE') IS TRUE THEN
      missing := array_append(missing, format('excess %s execute grant on %s', rec.caller, rec.signature));
    END IF;
  END LOOP;
  IF probe IS NULL THEN
    missing := array_append(missing, 'phase 58 edge_contract_ready()');
  ELSIF NOT has_function_privilege('anon', probe, 'EXECUTE') THEN
    missing := array_append(missing, 'anonymous readiness grant');
  END IF;
  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Edge prerequisites missing or unsafe: %', array_to_string(missing, ', ');
  END IF;
END $$;
SET LOCAL ROLE anon;
DO $$
BEGIN
  IF public.edge_contract_ready() IS NOT TRUE THEN
    RAISE EXCEPTION 'Anonymous Edge readiness check failed. Review workflow objects and grants.';
  END IF;
END $$;
ROLLBACK;
