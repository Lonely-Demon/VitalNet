-- Read-only check for a migration operator before switching the web build.
-- Run standalone in psql with -X -v ON_ERROR_STOP=1 (do not wrap inside an
-- outer transaction, because BEGIN READ ONLY ... ROLLBACK manages its own).
-- No application rows are read.
BEGIN READ ONLY;
DO $$
DECLARE
  probe regprocedure := to_regprocedure('public.edge_contract_ready()');
  wf_probe regprocedure := to_regprocedure('public.workflow_contract_ready()');
  continuity regprocedure := to_regprocedure('public.protect_case_records_clinical_columns()');
  missing text[] := ARRAY[]::text[];
  rec record;
  target regprocedure;
  v_prosecdef boolean;
  v_proconfig text[];
BEGIN
  IF obj_description(continuity, 'pg_proc') IS DISTINCT FROM 'VitalNet phase57 submitter continuity' THEN
    missing := array_append(missing, 'phase 57 submitter continuity marker');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = to_regclass('public.case_records')
      AND tgname = 'trg_protect_case_records_clinical_columns'
      AND tgenabled IN ('O', 'A')
  ) THEN
    missing := array_append(missing, 'enabled trigger case_records.trg_protect_case_records_clinical_columns');
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger
    WHERE tgrelid = to_regclass('public.case_records')
      AND tgname = 'trg_protect_case_records_submitted_by'
      AND tgenabled IN ('O', 'A')
  ) THEN
    missing := array_append(missing, 'enabled trigger case_records.trg_protect_case_records_submitted_by');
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
      ('anon', 'fn_promote_webhook_sms_stub(uuid,jsonb)'),
      ('anon', 'fn_team_metrics(uuid,timestamptz)'),
      ('anon', 'fn_triage_metrics()'),
      ('anon', 'get_current_user_facility()'),
      ('anon', 'get_current_user_role()'),
      ('anon', 'get_user_facility(uuid)'),
      ('anon', 'get_user_role(uuid)'),
      ('anon', 'fn_schema_fingerprint()'),
      ('anon', 'fn_list_policies()'),
      ('anon', 'schedule_referral_followup_on_completion()'),
      ('anon', 'prevent_case_review_mutation()'),
      ('anon', 'guard_referral_insert_status()'),
      ('anon', 'protect_case_records_submitted_by()'),
      ('authenticated', 'fn_mark_referral_followup_due(uuid,uuid)'),
      ('authenticated', 'fn_schema_fingerprint()'),
      ('authenticated', 'fn_list_policies()'),
      ('authenticated', 'schedule_referral_followup_on_completion()'),
      ('authenticated', 'prevent_case_review_mutation()'),
      ('authenticated', 'guard_referral_insert_status()'),
      ('authenticated', 'protect_case_records_submitted_by()')
    ) AS forbidden(caller, signature)
  LOOP
    target := to_regprocedure('public.' || rec.signature);
    IF target IS NULL THEN
      missing := array_append(missing, format('missing restricted function %s', rec.signature));
    ELSIF has_function_privilege(rec.caller, target, 'EXECUTE') IS TRUE THEN
      missing := array_append(missing, format('excess %s execute grant on %s', rec.caller, rec.signature));
    END IF;
  END LOOP;
  IF wf_probe IS NULL THEN
    missing := array_append(missing, 'phase 56 workflow_contract_ready()');
  ELSIF NOT has_function_privilege('anon', wf_probe, 'EXECUTE') THEN
    missing := array_append(missing, 'anonymous workflow_contract_ready() grant');
  END IF;
  IF probe IS NULL THEN
    missing := array_append(missing, 'phase 58 edge_contract_ready()');
  ELSE
    SELECT p.prosecdef, p.proconfig
      INTO v_prosecdef, v_proconfig
      FROM pg_catalog.pg_proc p
     WHERE p.oid = probe;
    IF v_prosecdef IS NOT FALSE THEN
      missing := array_append(missing, 'edge_contract_ready() must be SECURITY INVOKER');
    END IF;
    IF NOT (COALESCE(v_proconfig, ARRAY[]::text[]) @> ARRAY['search_path=pg_catalog']) THEN
      missing := array_append(missing, 'edge_contract_ready() must set search_path=pg_catalog');
    END IF;
    IF NOT has_function_privilege('anon', probe, 'EXECUTE') THEN
      missing := array_append(missing, 'anonymous readiness grant');
    END IF;
  END IF;
  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Edge prerequisites missing or unsafe: %', array_to_string(missing, ', ');
  END IF;
  IF NOT pg_has_role(current_user, 'anon', 'MEMBER') THEN
    RAISE EXCEPTION 'Operator role "%" is not a member of role "anon"; cannot run anonymous probe', current_user;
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
