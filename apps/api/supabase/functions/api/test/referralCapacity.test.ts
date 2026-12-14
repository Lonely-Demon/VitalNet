import { assertReferralCapacityConfirmation } from "../routes/referral.ts";
import { HttpError } from "../_shared/database.ts";

Deno.test("referral to a full facility requires explicit fresh confirmation", () => {
  try {
    assertReferralCapacityConfirmation("full", "full", false);
    throw new Error("expected confirmation error");
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 409 || !error.message.includes("explicit confirmation")) {
      throw error;
    }
  }
  assertReferralCapacityConfirmation("full", "full", true);
});

Deno.test("referral creation rejects stale picker capacity", () => {
  const stalePairs: Array<[string, string]> = [["full", "available"], ["available", "full"]];
  for (const [current, seen] of stalePairs) {
    try {
      assertReferralCapacityConfirmation(current, seen, true);
      throw new Error("expected stale capacity error");
    } catch (error) {
      if (!(error instanceof HttpError) || error.status !== 409 || !error.message.includes("capacity changed")) {
        throw error;
      }
    }
  }
  assertReferralCapacityConfirmation("available", "available", false);
});
