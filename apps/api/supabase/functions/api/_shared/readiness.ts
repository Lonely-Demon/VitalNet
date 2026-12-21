import type { Context, Next } from "hono";
import { getSupabaseAnon } from "./database.ts";

const POSITIVE_TTL_MS = 60_000;
const NEGATIVE_TTL_MS = 5_000;

// Cache positive and short-lived negative readiness probes; concurrent requests share the cold check.
let validUntil = 0;
let negativeUntil = 0;
let pending: Promise<boolean> | undefined;

async function checkContract(): Promise<boolean> {
  try {
    const { data, error } = await getSupabaseAnon().rpc("edge_contract_ready")
      .abortSignal(AbortSignal.timeout(5000));
    if (error || data !== true) {
      validUntil = 0;
      negativeUntil = Date.now() + NEGATIVE_TTL_MS;
      return false;
    }
    negativeUntil = 0;
    validUntil = Date.now() + POSITIVE_TTL_MS;
    return true;
  } catch {
    validUntil = 0;
    negativeUntil = Date.now() + NEGATIVE_TTL_MS;
    return false;
  }
}

export function _resetReadinessForTest(): void {
  validUntil = 0;
  negativeUntil = 0;
  pending = undefined;
}

export async function isEdgeContractReady(): Promise<boolean> {
  const now = Date.now();
  if (now < validUntil) return true;
  if (now < negativeUntil) return false;
  pending ??= checkContract().finally(() => {
    pending = undefined;
  });
  return await pending;
}

export async function requireEdgeContract(c: Context, next: Next) {
  if (c.req.path === "/api/health") {
    await next();
    return;
  }
  if (!(await isEdgeContractReady())) {
    c.header("Retry-After", "5");
    return c.json({ detail: "Database contract unavailable" }, 503);
  }
  await next();
}
