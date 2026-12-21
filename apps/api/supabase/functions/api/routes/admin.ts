// Service-role account management. Scope every operation to the caller's
// authority before querying or mutating user data.
import { type Context, Hono } from "hono";
import { z } from "zod";
import { requireRole } from "../_shared/auth.ts";
import { rateLimit } from "../_shared/rateLimit.ts";
import { getSupabaseAdmin, HttpError } from "../_shared/database.ts";
import { parseUuid } from "../_shared/cases.ts";
import { AuditEventType, getClientIp, logPhiAccess } from "../_shared/audit.ts";
import type { AppEnv } from "../_shared/types.ts";

export const admin = new Hono<AppEnv>();

// Uppercase + lowercase + digit + symbol, 12-128 chars.
const PASSWORD_POLICY_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z\d]).{12,128}$/;

function validatePassword(password: string): void {
  if (!PASSWORD_POLICY_RE.test(password || "")) {
    throw new HttpError(
      400,
      "Password must be 12-128 characters and include an uppercase letter, " +
        "a lowercase letter, a number, and a symbol",
    );
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const facilityUuidSchema = z.string().regex(UUID_RE, "Invalid facility_id UUID");

const ROLE_ENUM = z.enum(["asha_worker", "doctor", "admin", "supervisor"]);

const createUserSchema = z.object({
  email: z.string().email(),
  password: z.string().min(12).max(128),
  full_name: z.string().min(1).max(100),
  role: ROLE_ENUM,
  facility_id: facilityUuidSchema.nullish(),
  asha_id: z.string().max(50).nullish(),
});
type CreateUserInput = z.infer<typeof createUserSchema>;

const bulkCreateUsersSchema = z.object({
  users: z.array(createUserSchema).min(1).max(100),
});

const updateUserSchema = z.object({
  full_name: createUserSchema.shape.full_name.nullish(),
  role: ROLE_ENUM.nullish(),
  facility_id: facilityUuidSchema.nullish(),
  asha_id: z.string().max(50).nullish(),
  is_active: z.boolean().nullish(),
});

const createFacilitySchema = z.object({
  name: z.string().min(1).max(200),
  type: z.string().max(50).default("PHC"),
  address: z.string().max(300).nullish(),
  district: z.string().max(100).nullish(),
  state: z.string().max(100).default("Tamil Nadu"),
  pincode: z.string().max(10).nullish(),
  phone: z.string().max(20).nullish(),
});

async function readJsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw new HttpError(400, "Invalid JSON body");
  }
}

function parseBody<T extends z.ZodTypeAny>(schema: T, raw: unknown): z.infer<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues.map((i) => i.message).join("; "));
  }
  return parsed.data;
}

// ── User management ────────────────────────────────────────────────────────

interface ProfileRow {
  id: string;
  full_name: string | null;
  role: string | null;
  facility_id: string | null;
  asha_id: string | null;
  is_active: boolean | null;
  created_at: string;
  facilities: { name: string | null; district: string | null } | null;
}

const staffRoles = ["doctor", "asha_worker"];

function requireFacility(c: Context<AppEnv>): string {
  const facility = c.get("user").resolvedFacilityId;
  if (!facility) throw new HttpError(400, "Account has no facility assigned.");
  return facility;
}

async function checkActiveFacility(facility: string) {
  const { data, error } = await getSupabaseAdmin().from("facilities").select("is_active").eq("id", facility)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new HttpError(404, "Facility not found.");
  if (data.is_active !== true) throw new HttpError(409, "Assigned facility is inactive.");
}

function scopeStaff(input: CreateUserInput, facility: string) {
  if (!staffRoles.includes(input.role)) {
    throw new HttpError(403, "PHC Administrators can only create Doctor and ASHA Worker accounts.");
  }
  if (input.facility_id && input.facility_id !== facility) {
    throw new HttpError(403, "Cannot create staff for another facility.");
  }
  return { ...input, facility_id: facility };
}

async function listAccounts(c: Context<AppEnv>) {
  const user = c.get("user");
  const managingAdmins = user.resolvedRole === "supervisor";
  const limit = Math.max(1, Math.min(Number.parseInt(c.req.query("limit") ?? "100", 10) || 100, 200));
  const page = Math.max(1, Number.parseInt(c.req.query("page") ?? "1", 10) || 1);
  const start = (page - 1) * limit;
  const end = start + limit - 1;

  const svc = getSupabaseAdmin();
  const profiles = svc.from("profiles")
    .select("id, full_name, role, facility_id, asha_id, is_active, created_at, facilities(name, district)");
  if (managingAdmins) profiles.eq("role", "admin");
  else profiles.eq("facility_id", requireFacility(c)).in("role", staffRoles);
  const { data: profileRows, error: profilesError } = await profiles
    // Deterministic order before paginating — Postgres does not guarantee a
    // stable row order across .range() calls without one, so an admin could
    // otherwise see the same user twice or miss one across pages. created_at
    // then id (tie-breaker for identical timestamps) is fully deterministic.
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(start, end);
  if (profilesError) throw profilesError;

  // Page profiles first. Auth-system pages have no corresponding role or PHC
  // filter, so intersecting two independent pages would hide valid accounts.
  const rows = (profileRows ?? []) as unknown as ProfileRow[];
  const result = [];
  let authLookupWarned = false;
  for (let i = 0; i < rows.length; i += 10) {
    const batch = await Promise.all(
      rows.slice(i, i + 10).map(async (profile) => {
        try {
          const { data, error } = await svc.auth.admin.getUserById(profile.id);
          if (error?.status === 404) return null;
          if (error || !data?.user) {
            throw error ?? new Error("Missing auth user record");
          }
          const au = data.user;
          const email = au.email ?? null;
          return {
            id: au.id,
            email: managingAdmins && email && /^[=+@\t\r\n-]/.test(email) ? "'" + email : email,
            full_name: profile.full_name ?? "",
            role: profile.role,
            facility_id: profile.facility_id,
            facility_name: profile.facilities?.name ?? null,
            ...(managingAdmins ? {} : { asha_id: profile.asha_id }),
            is_active: profile.is_active,
            created_at: au.created_at,
            last_sign_in: au.last_sign_in_at ?? null,
          };
        } catch (err) {
          if (!authLookupWarned) {
            authLookupWarned = true;
            console.warn("Unable to retrieve auth user metadata for one or more accounts:", err);
          }
          return {
            id: profile.id,
            email: null,
            full_name: profile.full_name ?? "",
            role: profile.role,
            facility_id: profile.facility_id,
            facility_name: profile.facilities?.name ?? null,
            ...(managingAdmins ? {} : { asha_id: profile.asha_id }),
            is_active: profile.is_active,
            created_at: profile.created_at,
            last_sign_in: null,
          };
        }
      }),
    );
    result.push(...batch.filter((row) => row !== null));
  }
  await logPhiAccess({
    eventType: AuditEventType.PHI_READ,
    userId: user.sub ?? "unknown",
    userRole: user.resolvedRole,
    resourceType: "profiles",
    resourceId: managingAdmins ? `admins:page:${page}` : `facility:${requireFacility(c)}:page:${page}`,
    ipAddress: getClientIp(c),
    details: { count: result.length },
  });

  return c.json({ data: result, page, limit });
}
admin.get("/api/admin/users", rateLimit(60, 60), requireRole("admin"), listAccounts);
admin.get("/api/supervisor/management/admins", rateLimit(60, 60), requireRole("supervisor"), listAccounts);

/**
 * Core create-user logic shared by create_user (single) and
 * bulk_create_users. Raises HttpError exactly as the single-user endpoint
 * always has — bulk creation catches it per-row so one bad row can't fail
 * the batch.
 */
async function provisionUser(body: CreateUserInput): Promise<{ id: string; email: string }> {
  validatePassword(body.password);

  if (!body.facility_id) {
    throw new HttpError(400, "facility_id is required for this role");
  }

  const svc = getSupabaseAdmin();
  const { data: created, error: createError } = await svc.auth.admin.createUser({
    email: body.email,
    password: body.password,
    email_confirm: true,
    user_metadata: {
      full_name: body.full_name,
      role: body.role,
      facility_id: body.facility_id || "",
    },
  });
  if (createError || !created?.user) {
    throw new HttpError(400, "Failed to create user");
  }
  const newUserId = created.user.id;

  try {
    const { data: profileData, error: profileError } = await svc
      .from("profiles")
      .update({
        role: body.role,
        full_name: body.full_name,
        facility_id: body.facility_id,
        asha_id: body.asha_id ?? null,
      })
      .eq("id", newUserId)
      .select();
    if (profileError) throw profileError;
    if (!profileData || profileData.length === 0) {
      throw new Error("Profile update returned no data");
    }
  } catch {
    try {
      const { error } = await svc.auth.admin.deleteUser(newUserId);
      if (error) throw error;
    } catch {
      console.error("Account creation rollback failed. Operator reconciliation required.");
      throw new HttpError(500, "Profile setup failed. Account reconciliation required.");
    }
    throw new HttpError(500, "Failed to initialize user profile. The created account was rolled back.");
  }

  return { id: newUserId, email: body.email };
}

const createAdminSchema = createUserSchema.pick({ email: true, password: true, full_name: true }).extend({
  facility_id: facilityUuidSchema,
}).strict();
async function createAccount(c: Context<AppEnv>) {
  const user = c.get("user");
  const raw = await readJsonBody(c);
  const body = user.resolvedRole === "supervisor"
    ? { ...parseBody(createAdminSchema, raw), role: "admin" as const }
    : scopeStaff(parseBody(createUserSchema, raw), requireFacility(c));
  await checkActiveFacility(body.facility_id);
  const result = await provisionUser(body);

  await logPhiAccess({
    eventType: AuditEventType.PHI_CREATE,
    userId: user.sub ?? "unknown",
    userRole: user.resolvedRole,
    resourceType: "profiles",
    resourceId: result.id,
    facilityId: body.facility_id ?? null,
    ipAddress: getClientIp(c),
    details: { created_role: body.role },
  });

  return c.json(result);
}
admin.post("/api/admin/users", rateLimit(10, 60), requireRole("admin"), createAccount);
admin.post("/api/supervisor/management/admins", rateLimit(10, 60), requireRole("supervisor"), createAccount);

admin.post("/api/admin/users/bulk", rateLimit(3, 60), requireRole("admin"), async (c) => {
  const user = c.get("user");
  const body = parseBody(bulkCreateUsersSchema, await readJsonBody(c));

  const facility = requireFacility(c);
  await checkActiveFacility(facility);
  const results: Array<Record<string, unknown>> = [];
  for (let i = 0; i < body.users.length; i++) {
    const row = body.users[i]!;
    let created: { id: string; email: string };
    try {
      created = await provisionUser(scopeStaff(row, facility));
    } catch (e) {
      const detail = e instanceof HttpError ? e.message : "Unexpected error creating this user";

      results.push({ row: i, email: row.email, status: "error", detail });
      continue;
    }

    await logPhiAccess({
      eventType: AuditEventType.PHI_CREATE,
      userId: user.sub ?? "unknown",
      userRole: user.resolvedRole,
      resourceType: "profiles",
      resourceId: created.id,
      facilityId: facility,
      ipAddress: getClientIp(c),
      details: { created_role: row.role, bulk: true },
    });
    results.push({ row: i, email: row.email, status: "created", id: created.id });
  }

  const succeeded = results.filter((r) => r.status === "created").length;
  return c.json({ results, succeeded, failed: results.length - succeeded });
});

const updateAdminSchema = updateUserSchema.pick({ full_name: true, is_active: true }).extend({
  facility_id: facilityUuidSchema.nullish(),
}).strict();

type AccountAction = "updated" | "deactivated" | "reactivated";

function changeAccount(action: AccountAction) {
  return async (c: Context<AppEnv>) => {
    const user = c.get("user");
    const managingAdmins = user.resolvedRole === "supervisor";
    const userId = parseUuid(c.req.param("user_id")!, "user_id");
    if (userId === user.sub) throw new HttpError(403, "Self-management is prohibited.");
    const svc = getSupabaseAdmin();
    const { data: target, error } = await svc.from("profiles").select("id,role,facility_id,is_active,full_name,asha_id")
      .eq("id", userId).maybeSingle();
    if (error) throw error;
    if (!target) throw new HttpError(404, "User not found.");
    const permitted = managingAdmins
      ? target.role === "admin"
      : staffRoles.includes(target.role) && target.facility_id === requireFacility(c);
    if (!permitted) throw new HttpError(403, "Account is outside your management scope.");
    const body: z.infer<typeof updateUserSchema> = action === "updated"
      ? parseBody(managingAdmins ? updateAdminSchema : updateUserSchema, await readJsonBody(c))
      : { is_active: action === "reactivated" };
    if (body.role != null) throw new HttpError(403, "Account role changes are prohibited.");
    if (!managingAdmins && body.facility_id != null && body.facility_id !== target.facility_id) {
      throw new HttpError(403, "Staff cannot be reassigned across facilities.");
    }
    const facility = body.facility_id ?? target.facility_id;
    if (body.is_active === true || (managingAdmins && body.facility_id != null)) {
      if (!facility) throw new HttpError(409, "Assign an active facility first.");
      await checkActiveFacility(facility);
    }
    const metadata: Record<string, string> = {};
    if (body.full_name != null) metadata.full_name = body.full_name;
    if (managingAdmins && body.facility_id != null) metadata.facility_id = body.facility_id;
    const changes: Record<string, string | boolean> = { ...metadata };
    if (target.role === "asha_worker" && body.asha_id != null) changes.asha_id = body.asha_id;
    if (body.is_active != null) changes.is_active = body.is_active;
    const fields = Object.keys(changes);
    if (fields.length) {
      // Compare the authority and edited fields again on mutation, and on
      // compensation if the separate Auth metadata operation fails.
      const before = Object.fromEntries(fields.map((field) => [field, target[field as keyof typeof target]]));
      const writeProfile = async (values: Record<string, unknown>, expected: Record<string, unknown>) => {
        const write = svc.from("profiles").update(values).eq("id", userId).eq("role", target.role);
        for (const [key, value] of Object.entries({ facility_id: target.facility_id, ...expected })) {
          if (value === null) write.is(key, null);
          else write.eq(key, value);
        }
        const result = await write.select("id");
        if (result.error) throw result.error;
        if (!result.data?.length) throw new HttpError(409, "Account changed concurrently. Refresh and retry.");
      };
      await writeProfile(changes, before);
      if (Object.keys(metadata).length) {
        try {
          const { error } = await svc.auth.admin.updateUserById(userId, { user_metadata: metadata });
          if (error) throw error;
        } catch {
          await writeProfile(before, changes);
          throw new HttpError(502, "Unable to update account metadata. Profile changes rolled back.");
        }
      }
    }
    await logPhiAccess({
      eventType: AuditEventType.PHI_UPDATE,
      userId: user.sub ?? "unknown",
      userRole: user.resolvedRole,
      resourceType: "profiles",
      resourceId: userId,
      facilityId: facility,
      ipAddress: getClientIp(c),
      details: { fields_updated: fields.sort(), target_role: target.role },
    });
    return c.json({ status: action });
  };
}
admin.patch("/api/admin/users/:user_id", rateLimit(30, 60), requireRole("admin"), changeAccount("updated"));
admin.delete("/api/admin/users/:user_id", rateLimit(30, 60), requireRole("admin"), changeAccount("deactivated"));
admin.post(
  "/api/admin/users/:user_id/reactivate",
  rateLimit(30, 60),
  requireRole("admin"),
  changeAccount("reactivated"),
);
admin.patch(
  "/api/supervisor/management/admins/:user_id",
  rateLimit(30, 60),
  requireRole("supervisor"),
  changeAccount("updated"),
);
admin.delete(
  "/api/supervisor/management/admins/:user_id",
  rateLimit(30, 60),
  requireRole("supervisor"),
  changeAccount("deactivated"),
);
admin.post(
  "/api/supervisor/management/admins/:user_id/deactivate",
  rateLimit(30, 60),
  requireRole("supervisor"),
  changeAccount("deactivated"),
);
admin.post(
  "/api/supervisor/management/admins/:user_id/reactivate",
  rateLimit(30, 60),
  requireRole("supervisor"),
  changeAccount("reactivated"),
);

function denyGlobalAccess(): never {
  throw new HttpError(403, "Global management is unavailable to PHC administrators.");
}
admin.post("/api/admin/facilities", rateLimit(10, 60), requireRole("admin"), denyGlobalAccess);
admin.patch("/api/admin/facilities/:facility_id/toggle", rateLimit(30, 60), requireRole("admin"), denyGlobalAccess);
admin.get("/api/admin/stats", rateLimit(60, 60), requireRole("admin"), denyGlobalAccess);
admin.get("/api/admin/audit-log", rateLimit(60, 60), requireRole("admin"), denyGlobalAccess);
admin.get("/api/admin/facilities", rateLimit(60, 60), requireRole("admin"), async (c) => {
  const { data, error } = await getSupabaseAdmin().from("facilities").select("*").eq("id", requireFacility(c));
  if (error) throw error;
  return c.json(data ?? []);
});

admin.get("/api/supervisor/management/facilities", rateLimit(60, 60), requireRole("supervisor"), async (c) => {
  const { data, error } = await getSupabaseAdmin().from("facilities").select("*").order("name");
  if (error) throw error;
  return c.json(data ?? []);
});

admin.post("/api/supervisor/management/facilities", rateLimit(10, 60), requireRole("supervisor"), async (c) => {
  const user = c.get("user");
  const body = parseBody(createFacilitySchema, await readJsonBody(c));

  const { data, error } = await getSupabaseAdmin().from("facilities").insert(body).select();
  if (error) throw error;
  if (!data || data.length === 0) throw new HttpError(500, "Failed to create facility");

  await logPhiAccess({
    eventType: AuditEventType.PHI_CREATE,
    userId: user.sub ?? "unknown",
    userRole: user.resolvedRole,
    resourceType: "facilities",
    resourceId: (data[0] as { id?: string }).id ?? null,
    ipAddress: getClientIp(c),
    details: { name: body.name },
  });
  return c.json(data[0]);
});

admin.patch(
  "/api/supervisor/management/facilities/:facility_id/toggle",
  rateLimit(30, 60),
  requireRole("supervisor"),
  async (c) => {
    const user = c.get("user");
    const facilityId = parseUuid(c.req.param("facility_id")!, "facility_id");
    const svc = getSupabaseAdmin();

    const { data: current, error: fetchError } = await svc
      .from("facilities")
      .select("is_active")
      .eq("id", facilityId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    if (!current) throw new HttpError(404, "Facility not found");

    const currentState = Boolean((current as { is_active: boolean }).is_active);
    const newState = !currentState;
    if (currentState) {
      const { data, error } = await svc.from("profiles").select("id").eq("facility_id", facilityId).eq(
        "is_active",
        true,
      ).limit(1);
      if (error) throw error;
      if (data?.length) throw new HttpError(409, "Reassign or deactivate active staff before closing this facility.");
    }

    // Optimistic concurrency: only flip if the state hasn't changed since we
    // read it, so two concurrent toggles can't race into an inconsistent result.
    const { data: updated, error } = await svc
      .from("facilities")
      .update({ is_active: newState })
      .eq("id", facilityId)
      .eq("is_active", currentState)
      .select();
    if (error) throw error;
    if (!updated || updated.length === 0) {
      throw new HttpError(409, "Facility was modified concurrently. Please retry.");
    }

    await logPhiAccess({
      eventType: AuditEventType.PHI_UPDATE,
      userId: user.sub ?? "unknown",
      userRole: user.resolvedRole,
      resourceType: "facilities",
      resourceId: facilityId,
      ipAddress: getClientIp(c),
      details: { is_active: newState },
    });
    return c.json({ is_active: newState });
  },
);
