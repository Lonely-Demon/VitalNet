// Ported from app/api/routes/dsr_routes.py — DPDP Act 2023 data-subject-
// request (DSR) lifecycle (docs/COMPLIANCE_DPDP.md). Admin-mediated
// because the patient is not a VitalNet user — there's no login for a
// patient to request their own export, so a facility admin acts on a
// verified in-person/offline request. Admin reads use the service role with explicit scope
// checks. All erasures run under the caller token in one database transaction.
import { Hono } from "hono";
import { type AuthedUser, requireRole } from "../_shared/auth.ts";
import { rateLimit } from "../_shared/rateLimit.ts";
import { getSupabaseAdmin, getSupabaseForUser, HttpError } from "../_shared/database.ts";
import type { SupabaseClient } from "@supabase/supabase-js";
import { getConfig } from "../_shared/config.ts";
import { AuditEventType, getClientIp, logPhiAccess } from "../_shared/audit.ts";
import { parseUuid } from "../_shared/cases.ts";
import type { AppEnv } from "../_shared/types.ts";

export const dsr = new Hono<AppEnv>();

const REDACTED = "[REDACTED — DSR ERASURE]";

// Direct-identifier / free-text fields on case_records that plausibly carry
// patient-identifying content. Vitals, symptom codes, triage outputs, and
// timestamps are left intact — they're the de-identified clinical signal
// the retraining/aggregate-reporting use case depends on.
const ERASABLE_CASE_FIELDS = [
  "patient_name",
  "patient_location",
  "chief_complaint",
  "observations",
  "known_conditions",
  "current_medications",
  "human_review_reason",
] as const;

export interface CaseRecord {
  id: string;
  facility_id: string | null;
  deleted_at: string | null;
  [key: string]: unknown;
}

export function authorizeDsrAccess(user: AuthedUser, caseRecord: CaseRecord): void {
  // Super-admin can access any facility's case
  if (user.resolvedRole === "super_admin") {
    return;
  }
  // PHC admin can ONLY access cases belonging to their own facility (VN-2026-08-VER-01)
  if (user.resolvedRole === "admin") {
    if (!user.resolvedFacilityId || caseRecord.facility_id !== user.resolvedFacilityId) {
      throw new HttpError(403, "Forbidden: Case does not belong to your facility");
    }
    return;
  }
  throw new HttpError(403, `Role '${user.resolvedRole}' is not permitted for DSR operations`);
}

async function fetchCaseOr404(caseUuid: string): Promise<CaseRecord> {
  const { data, error } = await getSupabaseAdmin()
    .from("case_records")
    .select("*")
    .eq("id", caseUuid)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, "Case not found");
  return data as CaseRecord;
}

dsr.get("/api/admin/cases/:case_id/export", rateLimit(10, 60), requireRole("admin", "super_admin"), async (c) => {
  const user = c.get("user");
  const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");
  const admin = getSupabaseAdmin();

  const caseRecord = await fetchCaseOr404(caseUuid);
  authorizeDsrAccess(user, caseRecord);

  const [outcomes, attachments, referrals] = await Promise.all([
    admin.from("case_outcomes").select("*").eq("case_id", caseUuid),
    admin.from("case_attachments").select("*").eq("case_id", caseUuid),
    admin.from("referrals").select("*").eq("case_id", caseUuid),
  ]);
  if (outcomes.error) throw outcomes.error;
  if (attachments.error) throw attachments.error;
  if (referrals.error) throw referrals.error;

  await logPhiAccess({
    eventType: AuditEventType.PHI_EXPORT,
    userId: user.sub ?? "unknown",
    userRole: user.resolvedRole,
    resourceType: "case_records",
    resourceId: caseUuid,
    facilityId: caseRecord.facility_id,
    ipAddress: getClientIp(c),
    details: {
      reason: "data_subject_request",
      tables: ["case_records", "case_outcomes", "case_attachments", "referrals"],
    },
  });

  return c.json({
    case_id: caseUuid,
    exported_at: new Date().toISOString(),
    case: caseRecord,
    outcomes: outcomes.data ?? [],
    attachments: attachments.data ?? [],
    referrals: referrals.data ?? [],
  });
});

// The database authorizes and locks the case before touching related rows.
// Never retry an RPC rejection as privileged individual table updates.
export async function eraseCaseRow(
  caseUuid: string,
  client: SupabaseClient,
): Promise<"erased" | "already_revoked"> {
  const { data, error } = await client.rpc("fn_erase_case_pii", { p_case_id: caseUuid });
  if (error?.code === "42501") throw new HttpError(403, "Erasure denied");
  if (error?.code === "P0002") throw new HttpError(404, "Case not found");
  if (error || data?.case_id !== caseUuid || (data.status !== "erased" && data.status !== "already_revoked")) {
    throw new HttpError(502, "Case erasure could not be confirmed");
  }
  return data.status;
}

dsr.post("/api/admin/cases/:case_id/erase", rateLimit(10, 60), requireRole("admin", "super_admin"), async (c) => {
  const user = c.get("user");
  const caseUuid = parseUuid(c.req.param("case_id")!, "case_id");

  const caseRecord = await fetchCaseOr404(caseUuid);
  authorizeDsrAccess(user, caseRecord);
  const db = getSupabaseForUser(user.token);
  const eraseStatus = await eraseCaseRow(caseUuid, db);
  if (eraseStatus === "already_revoked") {
    return c.json({ status: "already_revoked", case_id: caseUuid });
  }

  await logPhiAccess({
    eventType: AuditEventType.PHI_ERASURE,
    userId: user.sub ?? "unknown",
    userRole: user.resolvedRole,
    resourceType: "case_records",
    resourceId: caseUuid,
    facilityId: caseRecord.facility_id,
    ipAddress: getClientIp(c),
    details: { reason: "data_subject_request", redacted_fields: ERASABLE_CASE_FIELDS },
  });

  return c.json({ status: "erased", case_id: caseUuid, redacted_fields: ERASABLE_CASE_FIELDS });
});

dsr.post("/api/admin/cases/purge-expired", rateLimit(6, 60), requireRole("admin", "super_admin"), async (c) => {
  const user = c.get("user");
  const config = getConfig();

  if (config.dataRetentionDays <= 0) {
    return c.json({ enabled: false, purged: 0 });
  }

  const threshold = new Date(Date.now() - config.dataRetentionDays * 24 * 60 * 60 * 1000).toISOString();

  let query = getSupabaseAdmin()
    .from("case_records")
    .select("id, facility_id, deleted_at")
    .lt("created_at", threshold)
    .neq("patient_name", REDACTED)
    .order("created_at", { ascending: true })
    .limit(200);

  // VN-53-05: Only super_admin scans globally; facility-scoped admin sweeps own
  // facility; a facility-less admin fails closed with zero candidates.
  if (user.resolvedRole !== "super_admin") {
    if (!user.resolvedFacilityId) {
      return c.json({ enabled: true, checked: 0, purged: 0, purged_ids: [], failed: [] });
    }
    query = query.eq("facility_id", user.resolvedFacilityId);
  }

  const { data: candidates, error } = await query;
  if (error) throw error;

  const db = getSupabaseForUser(user.token);
  const purged: string[] = [];
  const failed: Array<{ id: string; detail: string }> = [];
  for (const row of (candidates ?? []) as CaseRecord[]) {
    try {
      if (await eraseCaseRow(row.id, db) === "already_revoked") continue;
      await logPhiAccess({
        eventType: AuditEventType.PHI_ERASURE,
        userId: user.sub ?? "unknown",
        userRole: user.resolvedRole,
        resourceType: "case_records",
        resourceId: row.id,
        facilityId: row.facility_id,
        ipAddress: getClientIp(c),
        details: { reason: "retention_policy_purge", redacted_fields: ERASABLE_CASE_FIELDS },
      });
      purged.push(row.id);
    } catch (err) {
      failed.push({
        id: row.id,
        detail: err instanceof HttpError ? err.message : "Erasure failed",
      });
    }
  }

  return c.json({
    enabled: true,
    checked: (candidates ?? []).length,
    purged: purged.length,
    purged_ids: purged,
    failed,
  });
});

// ── Offline Consent Revocation Tombstone (ADR §55) ─────────────────────────────

dsr.post(
  "/api/security/cases/:client_id/revoke-consent",
  rateLimit(30, 60),
  requireRole("admin", "doctor", "asha_worker", "super_admin"),
  async (c) => {
    const user = c.get("user");
    const clientId = parseUuid(c.req.param("client_id")!, "client_id");
    const db = getSupabaseForUser(user.token);

    const findCase = async (column: "client_id" | "id") => {
      const { data, error } = await db
        .from("case_records")
        .select("id, submitted_by, facility_id")
        .eq(column, clientId)
        .maybeSingle();
      if (error) throw new HttpError(502, "Consent revocation lookup failed");
      return data;
    };
    const authorizeConsentRevocation = (row: { submitted_by: string | null; facility_id: string | null }) => {
      if (user.resolvedRole === "asha_worker") {
        if (row.submitted_by !== user.sub) {
          throw new HttpError(403, "Not authorized to revoke consent for this case");
        }
        if (row.facility_id && row.facility_id !== user.resolvedFacilityId) {
          throw new HttpError(403, "Not authorized to access cases outside your facility");
        }
      } else if (user.resolvedRole === "doctor" || user.resolvedRole === "admin") {
        if (!user.resolvedFacilityId || row.facility_id !== user.resolvedFacilityId) {
          throw new HttpError(403, "Not authorized to access cases outside your facility");
        }
      }
    };

    const clientMatch = await findCase("client_id");
    let row = clientMatch;
    if (!row) {
      row = await findCase("id");
    } else {
      try {
        authorizeConsentRevocation(row);
      } catch {
        const idMatch = await findCase("id");
        if (idMatch) {
          try {
            authorizeConsentRevocation(idMatch);
            row = idMatch;
          } catch {
            // Keep original clientMatch so authorization error matches primary lookup.
          }
        }
      }
    }
    if (!row) {
      throw new HttpError(404, "Case not found for revocation");
    }

    authorizeConsentRevocation(row);

    if (await eraseCaseRow(row.id, db) === "already_revoked") {
      return c.json({ status: "already_revoked", client_id: clientId, case_id: row.id });
    }

    await logPhiAccess({
      eventType: AuditEventType.PHI_ERASURE,
      userId: user.sub ?? "unknown",
      userRole: user.resolvedRole,
      resourceType: "case_records",
      resourceId: row.id,
      facilityId: row.facility_id,
      ipAddress: getClientIp(c),
      details: { reason: "offline_consent_revocation_tombstone", client_id: clientId },
    });

    return c.json({ status: "consent_revoked", client_id: clientId, case_id: row.id });
  },
);
