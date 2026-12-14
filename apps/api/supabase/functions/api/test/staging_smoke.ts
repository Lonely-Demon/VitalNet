// Explicitly invoked deployed smoke. No write methods or payloads are used.
// Required operator assertions are intentionally awkward to prevent accidental
// use against a production project or a real user account.
export function stagingHealthEndpoint(origin: string, projectRef: string): URL {
  let base: URL;
  try {
    base = new URL(origin);
  } catch {
    throw new Error("Origin must be an https://<project-ref>.supabase.co URL");
  }
  if (
    base.protocol !== "https:" || base.hostname !== `${projectRef}.supabase.co` || base.port ||
    /:\/\/[^/]*:\d+(?:\/|$)/.test(origin) ||
    base.username || base.password || (base.pathname !== "" && base.pathname !== "/") || base.search || base.hash
  ) {
    throw new Error(
      "Origin must exactly match the declared staging project ref on *.supabase.co without credentials or port",
    );
  }
  return new URL("/functions/v1/api/api/health", base);
}

export async function performStagingSmoke(
  endpoint: URL,
  bearer: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const response = await fetcher(endpoint, {
    method: "GET",
    redirect: "error",
    headers: { Authorization: `Bearer ${bearer}`, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const result: unknown = await response.json();
  if (!result || typeof result !== "object") throw new Error("Health response was not an object");
  const body = result as Record<string, unknown>;
  if (body.status !== "ok" || body.database !== "connected" || body.triage !== "clinical-core hybrid") {
    throw new Error("Authenticated diagnostics did not report healthy database and triage");
  }
}

if (import.meta.main) {
  const flags = new Set(Deno.args);
  if (!flags.has("--confirm-staging-read-only")) {
    console.error("Refusing to run without --confirm-staging-read-only");
    Deno.exit(2);
  }
  const origin = Deno.env.get("VITALNET_STAGING_ORIGIN") ?? "";
  const projectRef = Deno.env.get("VITALNET_STAGING_PROJECT_REF") ?? "";
  const account = Deno.env.get("VITALNET_STAGING_ACCOUNT") ?? "";
  const bearer = Deno.env.get("VITALNET_STAGING_BEARER_TOKEN") ?? "";
  if (!origin || !projectRef || !account || !bearer) {
    console.error(
      "Set VITALNET_STAGING_ORIGIN, VITALNET_STAGING_PROJECT_REF, VITALNET_STAGING_ACCOUNT, and VITALNET_STAGING_BEARER_TOKEN",
    );
    Deno.exit(2);
  }
  if (!/^synthetic-[a-z0-9-]+$/.test(account)) {
    console.error("VITALNET_STAGING_ACCOUNT must identify a synthetic staging account (synthetic-...)");
    Deno.exit(2);
  }
  try {
    const endpoint = stagingHealthEndpoint(origin, projectRef);
    await performStagingSmoke(endpoint, bearer);
    console.log(`Authenticated read-only staging health check passed for ${projectRef}; account label: ${account}`);
  } catch (error) {
    console.error(`Staging smoke failed: ${error instanceof Error ? error.message : "request error"}`);
    Deno.exit(1);
  }
}
