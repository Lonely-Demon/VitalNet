import { assertEquals } from "@std/assert";
import { SignJWT } from "jose";
import { Hono } from "hono";
import { admin } from "../routes/admin.ts";
import { _setConfigForTest } from "../_shared/config.ts";
import { HttpError } from "../_shared/database.ts";
import type { AppEnv } from "../_shared/types.ts";

const secret = "synthetic-secret-for-offline-tests-only";
const facility = "00000000-0000-0000-0000-000000000001";
const target = "00000000-0000-0000-0000-000000000002";
const caller = "00000000-0000-0000-0000-000000000003";
const other = "00000000-0000-0000-0000-000000000004";
const testAccount = { email: "staff@example.org", full_name: "Staff", password: "Example123!secure" };

Deno.test("management enforces PHC staff scope, supervisor target role and facility lifecycle", async () => {
  _setConfigForTest({
    supabaseUrl: "https://synthetic-project.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: secret,
    supabaseServiceRoleKey: "service",
    environment: "staging",
    frontendUrl: "",
    corsAllowedOrigins: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 0,
    csrfToken: "test",
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: "",
    dataRetentionDays: 0,
  });
  const token = await new SignJWT({ sub: caller }).setProtectedHeader({ alg: "HS256" }).setAudience("authenticated")
    .setExpirationTime("5m").sign(new TextEncoder().encode(secret));
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ detail: err.message }, err.status as 403);
    throw err;
  });
  app.route("/", admin);
  const request = (method: string, path: string, body?: unknown) =>
    app.request("/api/" + path, {
      method,
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const originalFetch = globalThis.fetch;
  let role = "admin";
  let targetRole = "doctor";
  let targetFacility = facility;
  let active = true;
  let assignedStaff = true;
  let failMetadata = false;
  const writes: Array<Record<string, unknown>> = [];
  const profileReads: URLSearchParams[] = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const params = url.searchParams;
    if (url.pathname.endsWith("/rpc/fn_rate_limit")) return Response.json(true);
    if (url.pathname.endsWith("/profiles")) {
      if (req.method === "PATCH") {
        writes.push(await req.json());
        return Response.json([{ id: target }]);
      }
      if (params.get("id") === "eq." + caller) return Response.json([{ role, facility_id: facility, is_active: true }]);
      if (params.get("is_active")) return Response.json(assignedStaff ? [{ id: target }] : []);
      if (!params.has("id")) {
        profileReads.push(params);
        return Response.json([]);
      }
      return Response.json([{
        id: target,
        role: targetRole,
        facility_id: targetFacility,
        full_name: "Original",
        is_active: true,
      }]);
    }
    if (url.pathname.endsWith("/facilities")) {
      if (req.method === "PATCH") writes.push(await req.json());
      return Response.json([{ id: facility, is_active: active }]);
    }
    if (url.pathname.endsWith("/phi_audit_log")) return Response.json([]);
    if (url.pathname.endsWith("/auth/v1/admin/users") && req.method === "POST") {
      return Response.json({ id: target, email: testAccount.email });
    }
    if (url.pathname.endsWith("/auth/v1/admin/users/" + target) && req.method === "PUT") {
      return failMetadata ? Response.json({ message: "Rejected" }, { status: 400 }) : Response.json({ id: target });
    }
    throw new Error("Unexpected request " + req.method + " " + url.pathname);
  };
  try {
    const users = "admin/users";
    const admins = "supervisor/management/admins";
    const toggle = "supervisor/management/facilities/" + facility + "/toggle";
    assertEquals((await request("GET", users)).status, 200);
    assertEquals(profileReads[0]?.get("facility_id"), "eq." + facility);
    assertEquals(profileReads[0]?.get("role"), "in.(doctor,asha_worker)");
    assertEquals((await request("GET", admins)).status, 403);
    assertEquals((await request("GET", "admin/stats")).status, 403);
    assertEquals((await request("POST", users, { ...testAccount, role: "supervisor" })).status, 403);
    assertEquals((await request("POST", users, { ...testAccount, role: "doctor", facility_id: other })).status, 403);
    assertEquals((await request("PATCH", users + "/" + target, { role: "admin" })).status, 403);
    targetFacility = other;
    assertEquals((await request("DELETE", users + "/" + target)).status, 403);
    targetFacility = facility;
    assertEquals(writes, []);
    const bulk = await request("POST", users + "/bulk", {
      users: [{ ...testAccount, role: "admin" }, { ...testAccount, role: "doctor" }],
    });
    assertEquals((await bulk.json()).succeeded, 1);
    assertEquals(writes.pop()?.facility_id, facility);
    failMetadata = true;
    assertEquals((await request("PATCH", users + "/" + target, { full_name: "Changed" })).status, 502);
    assertEquals(writes.splice(0), [{ full_name: "Changed" }, { full_name: "Original" }]);
    role = "supervisor";
    assertEquals((await request("GET", admins)).status, 200);
    assertEquals(profileReads[1]?.get("role"), "eq.admin");
    assertEquals((await request("PATCH", toggle)).status, 409);
    assertEquals((await request("POST", admins + "/" + target + "/deactivate")).status, 403);
    targetRole = "admin";
    active = false;
    assertEquals((await request("POST", admins + "/" + target + "/reactivate")).status, 409);
    assertEquals((await request("POST", admins, { ...testAccount, facility_id: facility })).status, 409);
    assertEquals(writes, []);
    active = true;
    assignedStaff = false;
    assertEquals((await request("PATCH", toggle)).status, 200);
    assertEquals((await request("POST", admins + "/" + target + "/deactivate")).status, 200);
    assertEquals(writes, [{ is_active: false }, { is_active: false }]);
    assertEquals((await request("PATCH", "supervisor/management/facilities/not-a-uuid/toggle")).status, 400);
    role = "admin";
    assertEquals((await request("PATCH", users + "/not-a-uuid", { full_name: "Rejected" })).status, 400);
    role = "supervisor";
    assertEquals((await request("POST", admins, { ...testAccount, facility_id: "not-a-uuid" })).status, 400);
    assertEquals((await request("PATCH", admins + "/" + target, { facility_id: "not-a-uuid" })).status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

Deno.test("listAccounts degrades per-row auth metadata failures instead of aborting the page", async () => {
  _setConfigForTest({
    supabaseUrl: "https://synthetic-project.supabase.co",
    supabaseAnonKey: "anon",
    supabaseJwtSecret: secret,
    supabaseServiceRoleKey: "service",
    environment: "staging",
    frontendUrl: "",
    corsAllowedOrigins: "",
    jwtLocalVerification: true,
    revocationRecheckSeconds: 0,
    csrfToken: "test",
    groqApiKey: "",
    geminiApiKey: "",
    sarvamApiKey: "",
    vapidPublicKey: "",
    vapidPrivateKey: "",
    vapidSubject: "",
    dataRetentionDays: 0,
  });
  const token = await new SignJWT({ sub: caller }).setProtectedHeader({ alg: "HS256" }).setAudience("authenticated")
    .setExpirationTime("5m").sign(new TextEncoder().encode(secret));
  const app = new Hono<AppEnv>();
  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ detail: err.message }, err.status as 400 | 403 | 502);
    throw err;
  });
  app.route("/", admin);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const params = url.searchParams;
    if (url.pathname.endsWith("/rpc/fn_rate_limit")) return Promise.resolve(Response.json(true));
    if (url.pathname.endsWith("/profiles")) {
      if (params.get("id") === "eq." + caller) {
        return Promise.resolve(Response.json([{ role: "supervisor", facility_id: null, is_active: true }]));
      }
      return Promise.resolve(Response.json([
        {
          id: target,
          full_name: "Degraded Admin",
          role: "admin",
          facility_id: facility,
          asha_id: null,
          is_active: true,
          created_at: "2026-01-01T00:00:00Z",
          facilities: { name: "PHC A", district: "D1" },
        },
        {
          id: other,
          full_name: "Healthy Admin",
          role: "admin",
          facility_id: facility,
          asha_id: null,
          is_active: true,
          created_at: "2026-01-02T00:00:00Z",
          facilities: { name: "PHC A", district: "D1" },
        },
      ]));
    }
    if (url.pathname.endsWith("/auth/v1/admin/users/" + target)) {
      return Promise.resolve(Response.json({ message: "upstream timeout" }, { status: 500 }));
    }
    if (url.pathname.endsWith("/auth/v1/admin/users/" + other)) {
      return Promise.resolve(Response.json({
        user: { id: other, email: "healthy@example.org", created_at: "2026-01-02T00:00:00Z", last_sign_in_at: null },
      }));
    }
    if (url.pathname.endsWith("/phi_audit_log")) return Promise.resolve(Response.json([]));
    throw new Error("Unexpected request " + req.method + " " + url.pathname);
  };
  try {
    const res = await app.request("/api/supervisor/management/admins", {
      method: "GET",
      headers: { Authorization: "Bearer " + token },
    });
    assertEquals(res.status, 200);
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    assertEquals(body.data.length, 2);
    assertEquals(body.data[0]?.id, target);
    assertEquals(body.data[0]?.email, null);
    assertEquals(body.data[0]?.created_at, "2026-01-01T00:00:00Z");
    assertEquals(body.data[1]?.email, "healthy@example.org");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
