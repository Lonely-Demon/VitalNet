-- Read-only check for a migration operator before switching the web build.
-- Run in psql with -X -v ON_ERROR_STOP=1. No application rows are read.
BEGIN READ ONLY;
DO $$
DECLARE
  probe regprocedure := to_regprocedure('public.edge_contract_ready()');
  continuity regprocedure := to_regprocedure('public.protect_case_records_clinical_columns()');
  missing text[] := ARRAY[]::text[];
BEGIN
  IF obj_description(continuity, 'pg_proc') IS DISTINCT FROM 'VitalNet phase57 submitter continuity' THEN
    missing := array_append(missing, 'phase 57 submitter continuity marker');
  END IF;
  IF probe IS NULL THEN
    missing := array_append(missing, 'phase 58 edge_contract_ready()');
  ELSIF NOT has_function_privilege('anon', probe, 'EXECUTE') THEN
    missing := array_append(missing, 'anonymous readiness grant');
  END IF;
  IF cardinality(missing) > 0 THEN
    RAISE EXCEPTION 'Edge prerequisites missing: %', array_to_string(missing, ', ');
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
