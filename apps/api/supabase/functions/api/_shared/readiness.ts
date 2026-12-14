import type { Context, Next } from "hono";
import { getSupabaseAnon } from "./database.ts";

// Cache only successes. Concurrent requests share the cold-start check.
let validUntil = 0;
let pending: Promise<boolean> | undefined;
async function checkContract(): Promise<boolean> {
  try {
    const { data, error } = await getSupabaseAnon().rpc("edge_contract_ready")
      .abortSignal(AbortSignal.timeout(5000));
    if (error || data !== true) return false;
    validUntil = Date.now() + 60_000;
    return true;
  } catch {
    return false;
  }
}

export async function requireEdgeContract(c: Context, next: Next) {
  if (Date.now() >= validUntil) {
    pending ??= checkContract().finally(() => {
      pending = undefined;
    });
    if (!(await pending)) {
      c.header("Retry-After", "5");
      return c.json({ detail: "Database contract unavailable" }, 503);
    }
  }
  await next();
}
