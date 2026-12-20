import { TRIAGE_MODE, TRIAGE_MODEL_VERSION } from "../_shared/model.ts";
import { Hono } from "hono";
import { getCurrentUser } from "../_shared/auth.ts";
import { rateLimit } from "../_shared/rateLimit.ts";
import { getSupabaseAnon } from "../_shared/database.ts";
import { isEdgeContractReady } from "../_shared/readiness.ts";

export const health = new Hono();

const VERSION = "0.4.0"; // apps/api — tracks the Tranche A/B port, independent of the legacy backend's version.

health.get("/api/health", rateLimit(120, 60), async (c) => {
  const contractReady = await isEdgeContractReady();

  let dbStatus: "connected" | "error" = "connected";
  try {
    const { error } = await getSupabaseAnon().from("facilities").select("id").limit(1);
    if (error) throw error;
  } catch (e) {
    console.warn("Health check DB connectivity failed:", e);
    dbStatus = "error";
  }

  const isHealthy = dbStatus === "connected" && contractReady;
  if (!contractReady) {
    c.header("Retry-After", "5");
  }

  let showDiagnostics = false;
  const authorization = c.req.header("authorization");
  if (authorization) {
    try {
      const user = await getCurrentUser(authorization);
      if (user.resolvedRole === "doctor" || user.resolvedRole === "admin") {
        showDiagnostics = true;
      }
    } catch {
      // Fall back to the anonymous (basic) response on auth failure.
    }
  }

  const body = showDiagnostics
    ? {
      status: isHealthy ? "ok" : "degraded",
      database: dbStatus,
      ...(contractReady ? {} : { contract_ready: false }),
      triage: `clinical-core ${TRIAGE_MODE}`,
      model_version: TRIAGE_MODEL_VERSION,
      version: VERSION,
    }
    : { status: isHealthy ? "ok" : "degraded", version: VERSION };

  return c.json(body, isHealthy ? 200 : 503);
});
