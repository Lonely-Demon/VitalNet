import { renderHttpMetrics } from "../_shared/httpMetrics.ts";
import { Hono } from "hono";
import { requireRole } from "../_shared/auth.ts";
import { rateLimit } from "../_shared/rateLimit.ts";
import { getSupabaseForUser, HttpError } from "../_shared/database.ts";
import { type CounterSample, PROMETHEUS_CONTENT_TYPE, renderCounter } from "../_shared/prometheus.ts";
import type { AppEnv } from "../_shared/types.ts";

export const metrics = new Hono<AppEnv>();

interface TriageMetricsRow {
  triage_level: string;
  count: number;
}

metrics.get("/api/metrics", rateLimit(60, 60), requireRole("admin"), async (c) => {
  const user = c.get("user");
  const db = getSupabaseForUser(user.token);

  const { data, error } = await db.rpc("fn_triage_metrics", {});
  if (error) {
    console.warn("Triage metrics query failed:", error);
    throw new HttpError(502, "Metrics query failed — try again");
  }

  const samples: CounterSample[] = ((data ?? []) as TriageMetricsRow[]).map((row) => ({
    labels: { triage_level: row.triage_level },
    value: row.count,
  }));

  const body = renderCounter(
    "vitalnet_triage_classifications_total",
    "Triage classifications produced, by level",
    samples,
  );

  return c.body(body + renderHttpMetrics(), 200, {
    "Cache-Control": "no-store",
    "Content-Type": PROMETHEUS_CONTENT_TYPE,
  });
});
