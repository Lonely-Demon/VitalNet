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
REVOKE ALL ON FUNCTION public.guard_referral_insert_status() FROM PUBLIC, anon, authenticated;

-- Close the unauthenticated get_user_role(uuid)/get_user_facility(uuid) oracle
-- and scope profiles_select_policy_hardened to authenticated callers.
CREATE OR REPLACE FUNCTION public.get_user_role(user_id uuid)
 RETURNS text
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog
AS $function$
  SELECT role
  FROM public.profiles
  WHERE id = user_id
    AND user_id = (SELECT auth.uid())
    AND is_active = true;
$function$;

CREATE OR REPLACE FUNCTION public.get_user_facility(user_id uuid)
 RETURNS uuid
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path = pg_catalog
AS $function$
  SELECT facility_id
  FROM public.profiles
  WHERE id = user_id
    AND user_id = (SELECT auth.uid())
    AND is_active = true;
$function$;

REVOKE ALL ON FUNCTION public.get_user_role(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_role(uuid) TO authenticated;

REVOKE ALL ON FUNCTION public.get_user_facility(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_user_facility(uuid) TO authenticated;

DROP POLICY IF EXISTS profiles_select_policy_hardened ON public.profiles;
CREATE POLICY profiles_select_policy_hardened
  ON public.profiles
  FOR SELECT
  TO authenticated
  USING (
    ((SELECT auth.uid()) IS NOT NULL)
    AND (
      (id = (SELECT auth.uid()))
      OR (public.get_user_role((SELECT auth.uid())) = ANY (ARRAY['admin'::text, 'super_admin'::text]))
      OR (
        (public.get_user_role((SELECT auth.uid())) = ANY (ARRAY['doctor'::text, 'facility_admin'::text]))
        AND (public.get_user_facility((SELECT auth.uid())) = facility_id)
      )
    )
  );

-- Allow one-time NULL -> owner reassignment exclusively when promoting an
-- active webhook SMS stub via service_role / SECURITY DEFINER RPC.
CREATE OR REPLACE FUNCTION public.protect_case_records_submitted_by()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $$
BEGIN
  IF NEW.submitted_by IS DISTINCT FROM OLD.submitted_by THEN
    IF OLD.is_sms_stub IS TRUE
       AND NEW.is_sms_stub IS FALSE
       AND OLD.submitted_by IS NULL
       AND NEW.submitted_by IS NOT NULL
       AND OLD.deleted_at IS NULL
       AND (
         COALESCE(auth.role(), '') = 'service_role'
         OR current_user IN ('postgres', 'supabase_admin')
         OR NEW.submitted_by = auth.uid()
       ) THEN
      RETURN NEW;
    END IF;
    RAISE EXCEPTION 'submitted_by is immutable and cannot be changed';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.protect_case_records_submitted_by() FROM PUBLIC, anon, authenticated;

-- Caller-scoped SECURITY DEFINER RPC for promoting a same-facility webhook SMS
-- stub and assigning ownership to the submitting ASHA worker/admin.
CREATE OR REPLACE FUNCTION public.fn_promote_webhook_sms_stub(
  p_client_id uuid,
  p_payload jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_catalog
AS $$
DECLARE
  v_uid uuid := auth.uid();
  v_role text;
  v_facility_id uuid;
  v_row public.case_records%ROWTYPE;
  v_updated public.case_records%ROWTYPE;
  v_p jsonb;
  v_clinician_reviewed boolean;
BEGIN
  IF p_payload IS NOT NULL AND jsonb_typeof(p_payload) <> 'object' THEN
    RAISE EXCEPTION 'p_payload must be a JSON object' USING ERRCODE = '22023';
  END IF;

  IF v_uid IS NULL THEN
    RETURN jsonb_build_object('status', 'forbidden');
  END IF;

  SELECT p.role, p.facility_id
    INTO v_role, v_facility_id
    FROM public.profiles p
   WHERE p.id = v_uid
     AND p.is_active = true;

  IF v_role IS NULL OR v_role NOT IN ('asha_worker', 'admin') OR v_facility_id IS NULL THEN
    RETURN jsonb_build_object('status', 'forbidden');
  END IF;

  SELECT *
    INTO v_row
    FROM public.case_records
   WHERE client_id = p_client_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_row.deleted_at IS NOT NULL THEN
    RETURN jsonb_build_object('status', 'deleted');
  END IF;

  IF v_row.facility_id IS DISTINCT FROM v_facility_id
     OR (v_row.submitted_by IS NOT NULL AND v_row.submitted_by IS DISTINCT FROM v_uid) THEN
    RETURN jsonb_build_object('status', 'forbidden');
  END IF;

  v_p := COALESCE(p_payload, '{}'::jsonb);

  IF NOT v_row.is_sms_stub THEN
    IF (v_p ? 'patient_name' AND (v_p->>'patient_name') IS DISTINCT FROM v_row.patient_name)
       OR (v_p ? 'patient_age' AND NULLIF(v_p->>'patient_age', '')::integer IS DISTINCT FROM v_row.patient_age)
       OR (v_p ? 'patient_sex' AND (v_p->>'patient_sex') IS DISTINCT FROM v_row.patient_sex)
       OR (v_p ? 'chief_complaint' AND (v_p->>'chief_complaint') IS DISTINCT FROM v_row.chief_complaint) THEN
      RETURN jsonb_build_object('status', 'conflict');
    END IF;
    RETURN jsonb_build_object('status', 'already_promoted', 'row', to_jsonb(v_row));
  END IF;

  v_clinician_reviewed := (v_row.reviewed_at IS NOT NULL OR v_row.overridden_triage IS NOT NULL);

  UPDATE public.case_records
     SET submitted_by = v_uid,
         is_sms_stub = false,
         patient_name = CASE WHEN v_p ? 'patient_name' THEN (v_p->>'patient_name') ELSE v_row.patient_name END,
         patient_age = CASE WHEN v_p ? 'patient_age' THEN NULLIF(v_p->>'patient_age', '')::integer ELSE v_row.patient_age END,
         age_months = CASE WHEN v_p ? 'age_months' THEN NULLIF(v_p->>'age_months', '')::integer ELSE v_row.age_months END,
         patient_sex = CASE WHEN v_p ? 'patient_sex' THEN (v_p->>'patient_sex') ELSE v_row.patient_sex END,
         patient_location = CASE WHEN v_p ? 'patient_location' THEN (v_p->>'patient_location') ELSE v_row.patient_location END,
         patient_key = CASE WHEN v_p ? 'patient_key' THEN (v_p->>'patient_key') ELSE v_row.patient_key END,
         chief_complaint = COALESCE(NULLIF(v_p->>'chief_complaint', ''), v_row.chief_complaint),
         complaint_duration = CASE WHEN v_p ? 'complaint_duration' THEN (v_p->>'complaint_duration') ELSE v_row.complaint_duration END,
         symptoms = CASE
           WHEN v_p ? 'symptoms' AND jsonb_typeof(v_p->'symptoms') = 'array'
             THEN ARRAY(SELECT jsonb_array_elements_text(v_p->'symptoms'))
           ELSE v_row.symptoms
         END,
         observations = CASE WHEN v_p ? 'observations' THEN (v_p->>'observations') ELSE v_row.observations END,
         known_conditions = CASE WHEN v_p ? 'known_conditions' THEN (v_p->>'known_conditions') ELSE v_row.known_conditions END,
         current_medications = CASE WHEN v_p ? 'current_medications' THEN (v_p->>'current_medications') ELSE v_row.current_medications END,
         is_pregnant = CASE
           WHEN v_p ? 'is_pregnant' AND jsonb_typeof(v_p->'is_pregnant') = 'boolean' THEN (v_p->>'is_pregnant')::boolean
           WHEN v_p ? 'is_pregnant' AND jsonb_typeof(v_p->'is_pregnant') = 'null' THEN NULL
           ELSE v_row.is_pregnant
         END,
         muac_mm = CASE WHEN v_p ? 'muac_mm' THEN NULLIF(v_p->>'muac_mm', '')::integer ELSE v_row.muac_mm END,
         contraindication_flags = COALESCE(NULLIF(v_p->'contraindication_flags', 'null'::jsonb), v_row.contraindication_flags),
         temperature = CASE WHEN v_p ? 'temperature' THEN NULLIF(v_p->>'temperature', '')::numeric(4,1) ELSE v_row.temperature END,
         heart_rate = CASE WHEN v_p ? 'heart_rate' THEN NULLIF(v_p->>'heart_rate', '')::integer ELSE v_row.heart_rate END,
         bp_systolic = CASE WHEN v_p ? 'bp_systolic' THEN NULLIF(v_p->>'bp_systolic', '')::integer ELSE v_row.bp_systolic END,
         bp_diastolic = CASE WHEN v_p ? 'bp_diastolic' THEN NULLIF(v_p->>'bp_diastolic', '')::integer ELSE v_row.bp_diastolic END,
         spo2 = CASE WHEN v_p ? 'spo2' THEN NULLIF(v_p->>'spo2', '')::integer ELSE v_row.spo2 END,
         respiratory_rate = CASE WHEN v_p ? 'respiratory_rate' THEN NULLIF(v_p->>'respiratory_rate', '')::integer ELSE v_row.respiratory_rate END,
         triage_level = CASE
           WHEN v_clinician_reviewed THEN v_row.triage_level
           ELSE COALESCE(NULLIF(v_p->>'triage_level', ''), v_row.triage_level)
         END,
         triage_confidence = CASE WHEN v_p ? 'triage_confidence' THEN NULLIF(v_p->>'triage_confidence', '')::numeric(5,4) ELSE v_row.triage_confidence END,
         triage_model_version = CASE WHEN v_p ? 'triage_model_version' THEN (v_p->>'triage_model_version') ELSE v_row.triage_model_version END,
         risk_driver = CASE WHEN v_p ? 'risk_driver' THEN (v_p->>'risk_driver') ELSE v_row.risk_driver END,
         low_confidence = CASE
           WHEN v_p ? 'low_confidence' AND jsonb_typeof(v_p->'low_confidence') = 'boolean' THEN (v_p->>'low_confidence')::boolean
           ELSE v_row.low_confidence
         END,
         needs_review = CASE
           WHEN v_clinician_reviewed THEN v_row.needs_review
           WHEN v_p ? 'needs_review' AND jsonb_typeof(v_p->'needs_review') = 'boolean' THEN (v_p->>'needs_review')::boolean
           ELSE v_row.needs_review
         END,
         deterioration_alert = CASE
           WHEN v_p ? 'deterioration_alert' AND jsonb_typeof(v_p->'deterioration_alert') = 'boolean' THEN (v_p->>'deterioration_alert')::boolean
           ELSE v_row.deterioration_alert
         END,
         deterioration_visit_count = CASE WHEN v_p ? 'deterioration_visit_count' THEN NULLIF(v_p->>'deterioration_visit_count', '')::integer ELSE v_row.deterioration_visit_count END,
         briefing = CASE WHEN v_p ? 'briefing' THEN NULLIF(v_p->'briefing', 'null'::jsonb) ELSE v_row.briefing END,
         consent_captured = CASE
           WHEN v_p ? 'consent_captured' AND jsonb_typeof(v_p->'consent_captured') = 'boolean' THEN (v_p->>'consent_captured')::boolean
           ELSE v_row.consent_captured
         END,
         consent_captured_at = CASE WHEN v_p ? 'consent_captured_at' THEN NULLIF(v_p->>'consent_captured_at', '')::timestamptz ELSE v_row.consent_captured_at END,
         created_offline = CASE
           WHEN v_p ? 'created_offline' AND jsonb_typeof(v_p->'created_offline') = 'boolean' THEN (v_p->>'created_offline')::boolean
           WHEN v_p ? 'created_offline' AND jsonb_typeof(v_p->'created_offline') = 'null' THEN NULL
           ELSE v_row.created_offline
         END,
         client_submitted_at = CASE WHEN v_p ? 'client_submitted_at' THEN NULLIF(v_p->>'client_submitted_at', '')::timestamptz ELSE v_row.client_submitted_at END,
         human_review_requested = CASE
           WHEN v_p ? 'human_review_requested' AND jsonb_typeof(v_p->'human_review_requested') = 'boolean' THEN (v_p->>'human_review_requested')::boolean
           ELSE v_row.human_review_requested
         END,
         human_review_reason = CASE WHEN v_p ? 'human_review_reason' THEN (v_p->>'human_review_reason') ELSE v_row.human_review_reason END,
         llm_model_used = CASE WHEN v_p ? 'llm_model_used' THEN (v_p->>'llm_model_used') ELSE v_row.llm_model_used END,
         llm_status = COALESCE(NULLIF(v_p->>'llm_status', ''), v_row.llm_status),
         paediatric_advisory = CASE WHEN v_p ? 'paediatric_advisory' THEN NULLIF(v_p->'paediatric_advisory', 'null'::jsonb) ELSE v_row.paediatric_advisory END,
         rules_fired = CASE WHEN v_p ? 'rules_fired' THEN NULLIF(v_p->'rules_fired', 'null'::jsonb) ELSE v_row.rules_fired END,
         model_agreed = CASE
           WHEN v_p ? 'model_agreed' AND jsonb_typeof(v_p->'model_agreed') = 'boolean' THEN (v_p->>'model_agreed')::boolean
           WHEN v_p ? 'model_agreed' AND jsonb_typeof(v_p->'model_agreed') = 'null' THEN NULL
           ELSE v_row.model_agreed
         END,
         model_tier = CASE WHEN v_p ? 'model_tier' THEN (v_p->>'model_tier') ELSE v_row.model_tier END,
         updated_at = now()
   WHERE id = v_row.id
   RETURNING * INTO v_updated;

  RETURN jsonb_build_object('status', 'promoted', 'row', to_jsonb(v_updated));
END;
$$;

REVOKE ALL ON FUNCTION public.fn_promote_webhook_sms_stub(uuid, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.fn_promote_webhook_sms_stub(uuid, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.edge_contract_ready()
RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER
SET search_path = pg_catalog
AS $$
  SELECT public.workflow_contract_ready()
    AND obj_description(to_regprocedure('public.protect_case_records_clinical_columns()'), 'pg_proc')
      = 'VitalNet phase57 submitter continuity'
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('case_records'), ('referrals'), ('profiles'), ('case_reviews')
      ) AS rls(relation)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public'
          AND c.relname = rls.relation
          AND c.relrowsecurity IS TRUE
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('case_records', 'asha_select_own'),
        ('case_records', 'case_records_insert_policy'),
        ('case_records', 'case_records_update_policy'),
        ('profiles', 'profiles_select_policy_hardened'),
        ('referrals', 'referrals_insert_policy'),
        ('referrals', 'referrals_update_policy')
      ) AS req_pol(tablename, policyname)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_policies p
        WHERE p.schemaname = 'public'
          AND p.tablename = req_pol.tablename
          AND p.policyname = req_pol.policyname
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM pg_catalog.pg_policies p
      WHERE p.schemaname = 'public'
        AND (
          (p.tablename = 'case_records' AND p.policyname IN ('authenticated_insert', 'doctor_update'))
          OR (p.tablename = 'profiles' AND p.policyname = 'profile_select')
        )
    )
    AND EXISTS (
      SELECT 1
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_attribute a
        ON a.attrelid = i.indrelid
       AND a.attnum = i.indkey[0]
      WHERE i.indrelid = to_regclass('public.case_records')
        AND i.indisvalid
        AND i.indisunique
        AND i.indnkeyatts = 1
        AND a.attname = 'client_id'
        AND NOT a.attisdropped
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('case_records', 'trg_protect_case_records_clinical_columns'),
        ('case_records', 'trg_protect_case_records_submitted_by'),
        ('case_reviews', 'trg_case_reviews_no_update'),
        ('case_reviews', 'trg_case_reviews_no_delete'),
        ('referrals', 'trg_guard_referral_insert_status')
      ) AS required(relation, name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_trigger
        WHERE tgrelid = to_regclass('public.' || required.relation)
          AND tgname = required.name AND tgenabled IN ('O', 'A')
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM (VALUES
        ('case_records','id'), ('case_records','client_id'),
        ('case_records','submitted_by'), ('case_records','triage_level'),
        ('case_records','triage_priority'), ('case_records','needs_review'),
        ('case_records','reviewed_at'), ('case_records','overridden_triage'),
        ('case_records','deleted_at'), ('case_records','updated_at'),
        ('case_records','human_review_requested'), ('case_records','human_review_reason'),
        ('case_records','llm_status'), ('case_records','age_months'),
        ('case_records','muac_mm'), ('case_records','paediatric_advisory'),
        ('case_records','follow_up_required'), ('case_records','follow_up_due_at'),
        ('case_records','follow_up_completed_at'), ('case_records','respiratory_rate'),
        ('case_records','model_tier'), ('case_records','rules_fired'),
        ('case_records','model_agreed'), ('case_records','is_sms_stub'),
        ('referrals','id'), ('referrals','case_id'),
        ('referrals','referring_facility_id'), ('referrals','receiving_facility_id'),
        ('referrals','status'), ('referrals','sbar_version'), ('referrals','sbar_draft'),
        ('case_outcomes','case_id'), ('case_outcomes','actual_severity'),
        ('facilities','id'), ('facilities','is_active'), ('facilities','capacity_status'),
        ('profiles','id'), ('profiles','facility_id'), ('profiles','role'), ('profiles','is_active'),
        ('client_events','event_type')
      ) AS required(relation, name)
      WHERE NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_attribute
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
        ('authenticated','fn_promote_webhook_sms_stub(uuid,jsonb)'),
        ('authenticated','fn_triage_metrics()'),
        ('authenticated','fn_team_metrics(uuid,timestamptz)'),
        ('authenticated','fn_outbreak_signal_counts(uuid,timestamptz)'),
        ('authenticated','fn_deterioration_count(text,text,integer)'),
        ('authenticated','fn_patient_recent_trajectory(text,integer)'),
        ('authenticated','get_user_role(uuid)'),
        ('authenticated','get_user_facility(uuid)')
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
        ('anon','fn_promote_webhook_sms_stub(uuid,jsonb)'),
        ('anon','fn_team_metrics(uuid,timestamptz)'),
        ('anon','fn_triage_metrics()'),
        ('anon','get_current_user_facility()'),
        ('anon','get_current_user_role()'),
        ('anon','get_user_facility(uuid)'),
        ('anon','get_user_role(uuid)'),
        ('anon','fn_schema_fingerprint()'),
        ('anon','fn_list_policies()'),
        ('anon','schedule_referral_followup_on_completion()'),
        ('anon','prevent_case_review_mutation()'),
        ('anon','guard_referral_insert_status()'),
        ('anon','protect_case_records_submitted_by()'),
        ('authenticated','fn_mark_referral_followup_due(uuid,uuid)'),
        ('authenticated','fn_schema_fingerprint()'),
        ('authenticated','fn_list_policies()'),
        ('authenticated','schedule_referral_followup_on_completion()'),
        ('authenticated','prevent_case_review_mutation()'),
        ('authenticated','guard_referral_insert_status()'),
        ('authenticated','protect_case_records_submitted_by()')
      ) AS forbidden(caller, signature)
      WHERE to_regprocedure('public.' || forbidden.signature) IS NULL
        OR has_function_privilege(forbidden.caller, to_regprocedure('public.' || forbidden.signature), 'EXECUTE')
          IS TRUE
    );
$$;
REVOKE ALL ON FUNCTION public.edge_contract_ready() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.edge_contract_ready() TO anon, authenticated;
COMMIT;
