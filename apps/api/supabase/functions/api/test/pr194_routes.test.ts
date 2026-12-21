import { assertEquals } from "@std/assert";
import { Hono } from "hono";
import { SignJWT } from "jose";
import { analytics } from "../routes/analytics.ts";
import { dsr } from "../routes/dsr.ts";
import { _setConfigForTest } from "../_shared/config.ts";
import { HttpError } from "../_shared/database.ts";
import type { AppEnv } from "../_shared/types.ts";

const SECRET = "synthetic-pr194-routes-secret-32-bytes";
const FACILITY_A = "00000000-0000-0000-0000-0000000000a1";
const FACILITY_B = "00000000-0000-0000-0000-0000000000b2";
const USER_ID = "00000000-0000-0000-0000-000000000011";
const OTHER_USER = "00000000-0000-0000-0000-000000000022";

function initConfig(dataRetentionDays = 30) {
  _setConfigForTest({
    supabaseUrl: "https://example.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: SECRET,
    supabaseServiceRoleKey: "service",
    environment: "production",
    corsAllowedOrigins: "",
    frontendUrl: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 0,
    csrfToken: "vitalnet-spa",
    externalPatientTextEnabled: false,
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: "mailto:admin@example.com",
    dataRetentionDays,
  });
}

async function makeToken(sub = USER_ID): Promise<string> {
  return await new SignJWT({ sub })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience("authenticated")
    .setExpirationTime("5m")
    .sign(new TextEncoder().encode(SECRET));
}

function makeApp(router: Hono<AppEnv>): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ detail: err.message }, err.status as 400 | 403 | 404 | 502);
    throw err;
  });
  app.route("/", router);
  return app;
}

Deno.test("P192-H5: supervisor receives 403 on /api/analytics/export and 200 on aggregate /api/analytics/summary", async () => {
  initConfig();
  const token = await makeToken();
  const app = makeApp(analytics);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/fn_rate_limit")) return Promise.resolve(Response.json(true));
    if (url.pathname.endsWith("/profiles")) {
      return Promise.resolve(Response.json([{ role: "supervisor", facility_id: null, is_active: true }]));
    }
    if (url.pathname.endsWith("/case_records")) {
      return Promise.resolve(Response.json([], { headers: { "Content-Range": "0-0/0" } }));
    }
    throw new Error(`Unexpected fetch: ${url.pathname}`);
  };
  try {
    const exportRes = await app.request(
      "/api/analytics/export?date_from=2026-01-01T00:00:00Z&date_to=2026-01-02T00:00:00Z",
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assertEquals(exportRes.status, 403);

    const summaryRes = await app.request("/api/analytics/summary", {
      headers: { Authorization: `Bearer ${token}` },
    });
    assertEquals(summaryRes.status, 200);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("P192-M7: erase returns already_revoked without logging duplicate PHI_ERASURE", async () => {
  initConfig();
  const caseId = "01234567-0000-4000-8000-000000000010";
  const token = await makeToken();
  const app = makeApp(dsr);
  const originalFetch = globalThis.fetch;
  let auditCalls = 0;
  globalThis.fetch = (input) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.endsWith("/fn_rate_limit")) return Promise.resolve(Response.json(true));
    if (url.pathname.endsWith("/profiles")) {
      return Promise.resolve(Response.json([{ role: "admin", facility_id: FACILITY_A, is_active: true }]));
    }
    if (url.pathname.endsWith("/case_records")) {
      return Promise.resolve(Response.json([{ id: caseId, facility_id: FACILITY_A, deleted_at: null }]));
    }
    if (url.pathname.endsWith("/rpc/fn_erase_case_pii")) {
      return Promise.resolve(Response.json({ status: "already_revoked", case_id: caseId }));
    }
    if (url.pathname.endsWith("/phi_audit_log")) {
      auditCalls++;
      return Promise.resolve(Response.json([]));
    }
    throw new Error(`Unexpected fetch: ${url.pathname}`);
  };
  try {
    const res = await app.request(`/api/admin/cases/${caseId}/erase`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assertEquals(res.status, 200);
    assertEquals(await res.json(), { status: "already_revoked", case_id: caseId });
    assertEquals(auditCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("P192-M8: purge-expired bounds batch to 200 and reports per-row failures", async () => {
  initConfig(30);
  const okId = "01234567-0000-4000-8000-000000000021";
  const failId = "01234567-0000-4000-8000-000000000022";
  const token = await makeToken();
  const app = makeApp(dsr);
  const originalFetch = globalThis.fetch;
  let queryLimit: string | null = null;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname.endsWith("/fn_rate_limit")) return Response.json(true);
    if (url.pathname.endsWith("/profiles")) {
      return Response.json([{ role: "admin", facility_id: FACILITY_A, is_active: true }]);
    }
    if (url.pathname.endsWith("/case_records")) {
      queryLimit = url.searchParams.get("limit");
      return Response.json([
        { id: failId, facility_id: FACILITY_A, deleted_at: null },
        { id: okId, facility_id: FACILITY_A, deleted_at: null },
      ]);
    }
    if (url.pathname.endsWith("/rpc/fn_erase_case_pii")) {
      const body = await req.json() as { p_case_id: string };
      if (body.p_case_id === failId) {
        return Response.json({ code: "42501", message: "denied" }, { status: 403 });
      }
      return Response.json({ status: "erased", case_id: okId });
    }
    if (url.pathname.endsWith("/phi_audit_log")) return Response.json([]);
    throw new Error(`Unexpected fetch: ${url.pathname}`);
  };
  try {
    const res = await app.request("/api/admin/cases/purge-expired", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assertEquals(res.status, 200);
    assertEquals(queryLimit, "200");
    assertEquals(await res.json(), {
      enabled: true,
      checked: 2,
      purged: 1,
      purged_ids: [okId],
      failed: [{ id: failId, detail: "Erasure denied" }],
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("P192-L5: revoke-consent checks id match when client_id match is unauthorized", async () => {
  initConfig();
  const targetUuid = "01234567-0000-4000-8000-000000000033";
  const token = await makeToken(USER_ID);
  const app = makeApp(dsr);
  const originalFetch = globalThis.fetch;
  let erasedCaseId: string | null = null;
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname.endsWith("/fn_rate_limit")) return Response.json(true);
    if (url.pathname.endsWith("/profiles")) {
      return Response.json([{ role: "asha_worker", facility_id: FACILITY_A, is_active: true }]);
    }
    if (url.pathname.endsWith("/case_records")) {
      if (url.searchParams.has("client_id")) {
        return Response.json([{ id: "other-row-id", submitted_by: OTHER_USER, facility_id: FACILITY_B }]);
      }
      if (url.searchParams.has("id")) {
        return Response.json([{ id: targetUuid, submitted_by: USER_ID, facility_id: FACILITY_A }]);
      }
    }
    if (url.pathname.endsWith("/rpc/fn_erase_case_pii")) {
      const body = await req.json() as { p_case_id: string };
      erasedCaseId = body.p_case_id;
      return Response.json({ status: "erased", case_id: targetUuid });
    }
    if (url.pathname.endsWith("/phi_audit_log")) return Response.json([]);
    throw new Error(`Unexpected fetch: ${url.pathname}`);
  };
  try {
    const res = await app.request(`/api/security/cases/${targetUuid}/revoke-consent`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    assertEquals(res.status, 200);
    assertEquals(erasedCaseId, targetUuid);
    assertEquals(await res.json(), { status: "consent_revoked", client_id: targetUuid, case_id: targetUuid });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
