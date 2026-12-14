-- The public probe returns only a readiness bit. No row data or service-role access.
BEGIN;

-- Hosted Supabase default privileges can grant EXECUTE on public functions to
-- anon and authenticated beyond PUBLIC. Enforce explicit least-privilege
-- function grants before defining edge_contract_ready().
REVOKE ALL ON FUNCTION public.fn_client_event_record(uuid, text, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_deterioration_count(text, text, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_ears_daily_counts(uuid, timestamptz) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_erase_case_pii(uuid) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_mark_referral_followup_due(uuid, uuid) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_open_case_counts() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_outbreak_signal_counts(uuid, timestamptz) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_patient_recent_trajectory(text, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_team_metrics(uuid, timestamptz) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_triage_metrics() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_current_user_facility() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_current_user_role() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.fn_schema_fingerprint() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.fn_list_policies() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.schedule_referral_followup_on_completion() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.prevent_case_review_mutation() FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.edge_contract_ready()
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT public.workflow_contract_ready()
    AND obj_description(to_regprocedure('public.protect_case_records_clinical_columns()'), 'pg_proc')
      = 'VitalNet phase57 submitter continuity'
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies
      WHERE schemaname = 'public'
        AND tablename = 'case_records'
        AND policyname = 'authenticated_insert'
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('case_records', 'trg_protect_case_records_clinical_columns'),
        ('case_reviews', 'trg_case_reviews_no_update'),
        ('case_reviews', 'trg_case_reviews_no_delete')
      ) AS required(relation, name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgrelid = to_regclass('public.' || required.relation)
          AND tgname = required.name AND tgenabled IN ('O', 'A')
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('case_records','age_months'), ('case_records','muac_mm'),
        ('case_records','paediatric_advisory'), ('case_records','follow_up_required'),
        ('case_records','follow_up_due_at'), ('case_records','follow_up_completed_at'),
        ('case_records','respiratory_rate'), ('case_records','model_tier'),
        ('case_records','rules_fired'), ('case_records','model_agreed'),
        ('case_records','is_sms_stub'), ('referrals','sbar_version'), ('referrals','sbar_draft'),
        ('facilities','capacity_status'), ('profiles','is_active'), ('client_events','event_type')
      ) AS required(relation, name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_attribute
        WHERE attrelid = to_regclass('public.' || required.relation)
          AND attname = required.name AND NOT attisdropped
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('anon','fn_rate_limit(text,integer,integer)'),
        ('authenticated','fn_client_event_record(uuid,text,jsonb)'),
        ('authenticated','fn_open_case_counts()'),
        ('authenticated','fn_erase_case_pii(uuid)'),
        ('authenticated','fn_triage_metrics()'),
        ('authenticated','fn_team_metrics(uuid,timestamptz)'),
        ('authenticated','fn_outbreak_signal_counts(uuid,timestamptz)'),
        ('authenticated','fn_deterioration_count(text,text,integer)'),
        ('authenticated','fn_patient_recent_trajectory(text,integer)')
      ) AS required(caller, signature)
      WHERE has_function_privilege(required.caller, to_regprocedure('public.' || required.signature), 'EXECUTE')
        IS NOT TRUE
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('anon','fn_client_event_record(uuid,text,jsonb)'),
        ('anon','fn_deterioration_count(text,text,integer)'),
        ('anon','fn_ears_daily_counts(uuid,timestamptz)'),
        ('anon','fn_erase_case_pii(uuid)'),
        ('anon','fn_mark_referral_followup_due(uuid,uuid)'),
        ('anon','fn_open_case_counts()'),
        ('anon','fn_outbreak_signal_counts(uuid,timestamptz)'),
        ('anon','fn_patient_recent_trajectory(text,integer)'),
        ('anon','fn_team_metrics(uuid,timestamptz)'),
        ('anon','fn_triage_metrics()'),
        ('anon','get_current_user_facility()'),
        ('anon','get_current_user_role()'),
        ('anon','fn_schema_fingerprint()'),
        ('anon','fn_list_policies()'),
        ('anon','schedule_referral_followup_on_completion()'),
        ('anon','prevent_case_review_mutation()'),
        ('authenticated','fn_mark_referral_followup_due(uuid,uuid)'),
        ('authenticated','fn_schema_fingerprint()'),
        ('authenticated','fn_list_policies()'),
        ('authenticated','schedule_referral_followup_on_completion()'),
        ('authenticated','prevent_case_review_mutation()')
      ) AS forbidden(caller, signature)
      WHERE to_regprocedure('public.' || forbidden.signature) IS NULL
        OR has_function_privilege(forbidden.caller, to_regprocedure('public.' || forbidden.signature), 'EXECUTE')
          IS TRUE
    );
$$;
REVOKE ALL ON FUNCTION public.edge_contract_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.edge_contract_ready() TO anon, authenticated;
COMMIT;
