-- Review reproduction test for PR192 H2 / PR194 H3 / PR194 C1 grant boundary.
--
-- Expected on PR192/PR194 head: the DO block raises
--   ANON CAN EXECUTE get_user_role(uuid) / get_user_facility(uuid)
-- Expected after the fix: the script prints PASS and rolls back.
--
-- Run in the disposable migration-replay database after all migrations:
--   psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f backend/tests/sql/pr194_get_user_role_grant.sql

BEGIN;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.get_user_role(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'ANON CAN EXECUTE get_user_role(uuid): unauthenticated role oracle';
  END IF;
  IF has_function_privilege('anon', 'public.get_user_facility(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'ANON CAN EXECUTE get_user_facility(uuid): unauthenticated facility oracle';
  END IF;
  IF has_function_privilege('anon', 'public.get_current_user_role()', 'EXECUTE') THEN
    RAISE EXCEPTION 'ANON CAN EXECUTE get_current_user_role()';
  END IF;
  IF has_function_privilege('anon', 'public.get_current_user_facility()', 'EXECUTE') THEN
    RAISE EXCEPTION 'ANON CAN EXECUTE get_current_user_facility()';
  END IF;
  IF has_function_privilege('anon', 'public.fn_promote_webhook_sms_stub(uuid,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'ANON CAN EXECUTE fn_promote_webhook_sms_stub(uuid,jsonb)';
  END IF;
  IF NOT has_function_privilege('authenticated', 'public.fn_promote_webhook_sms_stub(uuid,jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'AUTHENTICATED CANNOT EXECUTE fn_promote_webhook_sms_stub(uuid,jsonb)';
  END IF;
  RAISE NOTICE 'PASS: anon cannot execute role/facility lookup or promotion functions';
END $$;

-- Verify authenticated caller cannot query another user's role/facility via get_user_role(uuid)
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claims',
  '{"role":"authenticated","sub":"00000000-0000-0000-0000-000000000e01"}', true);

DO $$
BEGIN
  IF public.get_user_role('00000000-0000-0000-0000-000000000a01') IS NOT NULL THEN
    RAISE EXCEPTION 'CROSS-USER ROLE ORACLE: e01 resolved role for a01';
  END IF;
  IF public.get_user_facility('00000000-0000-0000-0000-000000000a01') IS NOT NULL THEN
    RAISE EXCEPTION 'CROSS-USER FACILITY ORACLE: e01 resolved facility for a01';
  END IF;
  IF public.get_user_role('00000000-0000-0000-0000-000000000e01') IS DISTINCT FROM 'asha_worker' THEN
    RAISE EXCEPTION 'SELF ROLE LOOKUP FAILED for e01';
  END IF;
END $$;

RESET ROLE;
ROLLBACK;
