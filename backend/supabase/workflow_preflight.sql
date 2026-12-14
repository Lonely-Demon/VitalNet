-- Read-only preflight. Run as the migration operator before promoting a build.
-- Returns metadata only. Existence checks do not certify behavior or access.
WITH required_columns(relation_name, column_name) AS (
  VALUES ('referrals', 'sbar_version'), ('referrals', 'sbar_draft'),
    ('case_records', 'age_months'), ('case_records', 'muac_mm'),
    ('case_records', 'paediatric_advisory'), ('case_records', 'follow_up_required'),
    ('case_records', 'follow_up_due_at'), ('case_records', 'follow_up_completed_at')
), required_triggers(relation_name, trigger_name) AS (
  VALUES ('case_records', 'trg_protect_case_records_clinical_columns'),
    ('case_reviews', 'trg_case_reviews_no_update'),
    ('case_reviews', 'trg_case_reviews_no_delete'),
    ('referrals', 'trg_schedule_referral_followup')
), required_rpcs(signature) AS (
  VALUES ('fn_patient_recent_trajectory(text,integer)'),
    ('fn_open_case_counts()'), ('workflow_contract_ready()')
), missing AS (
  SELECT 'column ' || relation_name || '.' || r.column_name AS item
  FROM required_columns r WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public'
      AND c.table_name = r.relation_name AND c.column_name = r.column_name
  )
  UNION ALL
  SELECT 'trigger ' || trigger_name FROM required_triggers r WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t WHERE t.tgrelid = to_regclass('public.' || r.relation_name)
      AND t.tgname = r.trigger_name AND t.tgenabled IN ('O', 'A')
  )
  UNION ALL
  SELECT 'rpc ' || signature FROM required_rpcs WHERE to_regprocedure('public.' || signature) IS NULL
  UNION ALL
  SELECT 'index idx_referrals_one_active_per_case' WHERE NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_index WHERE indexrelid = to_regclass('public.idx_referrals_one_active_per_case')
      AND indrelid = to_regclass('public.referrals') AND indisvalid AND indisunique
  )
)
SELECT item AS missing_prerequisite FROM missing ORDER BY item;
