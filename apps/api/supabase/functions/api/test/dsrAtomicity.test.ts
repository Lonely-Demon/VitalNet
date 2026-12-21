import { assertEquals, assertRejects } from "@std/assert";
import { createClient } from "@supabase/supabase-js";
import { eraseCaseRow } from "../routes/dsr.ts";
import { HttpError } from "../_shared/database.ts";

const caseId = "01234567-0000-4000-8000-000000000001";

function fakeClient(body: unknown, status: number) {
  const calls: string[] = [];
  const client = createClient("https://synthetic.invalid", "synthetic-key", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: async (url, init) => {
        calls.push(new URL(String(url)).pathname);
        assertEquals(JSON.parse(String(init?.body)), { p_case_id: caseId });
        return await Promise.resolve(Response.json(body, { status }));
      },
    },
  });
  return { client, calls };
}

Deno.test("DSR erasure only accepts confirmed responses for the requested case", async () => {
  for (const status of ["erased", "already_revoked"]) {
    const { client, calls } = fakeClient({ status, case_id: caseId }, 200);
    assertEquals(await eraseCaseRow(caseId, client), status);
    assertEquals(calls, ["/rest/v1/rpc/fn_erase_case_pii"]);
  }
});

Deno.test("DSR RPC denials and ambiguous responses fail closed without fallback writes", async () => {
  for (
    const [body, httpStatus, expected] of [
      [{ code: "42501", message: "denied" }, 403, 403],
      [{ code: "P0002", message: "missing" }, 404, 404],
      [{ code: "P0001", message: "unavailable" }, 400, 502],
      [null, 200, 502],
      [{ status: "erased", case_id: "other" }, 200, 502],
      [{ status: "unknown", case_id: caseId }, 200, 502],
    ] as const
  ) {
    const { client, calls } = fakeClient(body, httpStatus);
    const error = await assertRejects(() => eraseCaseRow(caseId, client), HttpError);
    assertEquals(error.status, expected);
    assertEquals(calls, ["/rest/v1/rpc/fn_erase_case_pii"]);
  }
});
