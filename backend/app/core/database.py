"""
Supabase database clients.

1. supabase_anon  — anon key, public reads (health check) and the auth-token
                    verification network fallback in app/core/auth.py.
2. get_supabase_for_user() — per-request client scoped to the caller's JWT so
                    Row Level Security applies. Used for all user-facing case /
                    profile / analytics data access.
3. supabase_admin — service_role key. Bypasses RLS entirely. Used for admin
                    GLOBAL operations that legitimately must see across all
                    facilities/users: auth.admin.* (create/list/update auth
                    users) AND cross-tenant reads/writes on profiles, facilities,
                    and case_records behind admin-only endpoints.

   SECURITY NOTE: because supabase_admin bypasses RLS, every route in a module
   meant to be admin-only end to end (admin_routes.py, dsr_routes.py,
   metrics_routes.py) MUST be guarded by require_role('admin') ONLY — that
   role check is the sole access-control boundary on those endpoints; there is
   no RLS backstop. tests/test_admin_authz.py enforces this for exactly those
   modules (see ADMIN_ROUTE_MODULES there).

   RETIRED NARROW AGGREGATE EXCEPTION (DECISIONS.md §29, §33): non-admin
   endpoints used to reach past their own RLS-scoped token via supabase_admin
   for exactly one aggregate each (a doctor's referral picker needing another
   facility's open-case *count*; a supervisor's team dashboard needing a
   cross-worker aggregate). Those four call sites (cases.py's deterioration
   check, referral_routes.py's open-case counts, supervisor_routes.py's team
   metrics, outbreak_routes.py's EARS signal query) now call SECURITY DEFINER
   Postgres functions instead (backend/supabase/migrations/
   phase28_security_definer_fns.sql — fn_deterioration_count,
   fn_open_case_counts, fn_team_metrics, fn_outbreak_signal_counts), through
   the caller's OWN get_supabase_for_user() client via .rpc(). Each function
   re-derives the same narrow exception and role/facility scoping rule
   inside the database itself (auth.uid() -> profiles), so the RLS-bypass
   boundary lives next to the table it protects instead of in application
   code. Do not add a new supabase_admin call outside admin_routes.py/
   dsr_routes.py/metrics_routes.py — write a SECURITY DEFINER function
   instead, following that same pattern, and record it in DECISIONS.md.
"""
import hmac
from typing import Optional

from fastapi import HTTPException
import httpx
from supabase import Client, create_client
from supabase.lib.client_options import SyncClientOptions

from app.core.config import settings

# 1. Anon client — public reads and the auth verification fallback.
supabase_anon: Client = create_client(
    settings.supabase_url,
    settings.supabase_anon_key,
    options=SyncClientOptions(httpx_client=httpx.Client(timeout=10)),
)

# Shared persistent HTTP connection pool transport to prevent TCP/TLS socket exhaustion under load (BUG-43)
_shared_limits = httpx.Limits(max_connections=100, max_keepalive_connections=20)
_shared_transport = httpx.HTTPTransport(retries=3, limits=_shared_limits)


def get_supabase_for_user(raw_token: str) -> Client:
    """
    Creates a Supabase client scoped to the user's JWT so RLS applies.
    Call this in every endpoint that touches RLS-protected tables.

    Shares a persistent HTTP connection pool transport across instances to
    avoid TLS re-handshakes on every request while maintaining thread/request
    isolation.
    """
    # Share only the connection pool. Each request owns its headers and cookies.
    # Pass the transport at construction so proxy mounts cannot bypass the pool.
    client = create_client(
        settings.supabase_url,
        settings.supabase_anon_key,
        options=SyncClientOptions(
            httpx_client=httpx.Client(transport=_shared_transport, timeout=10),
            auto_refresh_token=False,
            persist_session=False,
        ),
    )
    client.postgrest.auth(raw_token)
    return client


# 3. Admin client — service_role key, bypasses RLS entirely.
# Use ONLY inside require_role('admin')-guarded routes (see the SECURITY NOTE above).
supabase_admin: Client = create_client(
    settings.supabase_url,
    settings.supabase_service_role_key,
    options=SyncClientOptions(
        httpx_client=httpx.Client(timeout=10),
        auto_refresh_token=False,
        persist_session=False,
    ),
)


def extract_bearer_token(authorization: Optional[str]) -> str:
    """
    Extract and format-validate a Bearer token from the Authorization header.
    Raises HTTP 401 on a missing/malformed header or a token that isn't a
    well-formed 3-part JWT, before any signature verification is attempted.
    """
    if not authorization:
        raise HTTPException(
            status_code=401,
            detail="Missing Authorization header",
            headers={"WWW-Authenticate": "Bearer"},
        )

    parts = authorization.strip().split(" ", 1)
    if len(parts) != 2 or not hmac.compare_digest(parts[0].lower(), "bearer"):
        raise HTTPException(
            status_code=401,
            detail="Malformed Authorization header",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = parts[1].strip()
    if token.count(".") != 2:
        raise HTTPException(
            status_code=401,
            detail="Malformed bearer token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    return token


# Validate projections without reading patient records. RPC signatures are checked
# separately during deployment because execution requires authenticated roles.
REQUIRED_PROJECTIONS = {
    "facilities": "id,capacity_status,is_active",
    "profiles": "id,facility_id,role,is_active",
    "case_records": (
        "id,client_id,triage_level,needs_review,follow_up_required,"
        "follow_up_due_at,follow_up_completed_at,age_months,muac_mm,paediatric_advisory"
    ),
    "referrals": (
        "id,case_id,referring_facility_id,receiving_facility_id,"
        "status,sbar_version,sbar_draft"
    ),
    "case_outcomes": "case_id,actual_severity",
}


def validate_schema_compatibility() -> None:
    """Fail before serving requests if a core PostgREST projection is unavailable."""
    for table, columns in REQUIRED_PROJECTIONS.items():
        try:
            supabase_anon.table(table).select(columns).limit(0).execute()
        except Exception as exc:
            raise RuntimeError(
                f"Database schema compatibility check failed for table '{table}'. "
                "Check applied migrations, API grants and the PostgREST schema cache."
            ) from exc

    try:
        ready = supabase_anon.rpc("workflow_contract_ready", {}).execute().data
    except Exception as exc:
        raise RuntimeError("Workflow contract unavailable. Apply migrations through phase 56.") from exc
    if ready is not True:
        raise RuntimeError("Referral trigger, unique index or capacity RPC missing. Check phases 28, 55 and 56.")
