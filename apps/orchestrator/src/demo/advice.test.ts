import { describe, expect, it } from "vitest";
import { adviceFor } from "./advice.js";

describe("what the person running a paid demo should do", () => {
  it.each([
    ["Claude HTTP 401 (authentication_error)", /key is wrong, expired or turned off/],
    ["Claude HTTP 400 (credit_balance_too_low)", /no credit left/],
    ["Claude HTTP 400 (own_spend_limit_reached)", /limit you set yourself/],
    ["Claude HTTP 402 (billing_error)", /Billing/],
    ["Claude HTTP 400 (key_has_no_workspace)", /one workspace/],
    ["Claude HTTP 403 (permission_error)", /may not/],
    ["Claude HTTP 404 (not_found_error)", /model/],
    ["Claude HTTP 429 (enforced_spend_limit_reached)", /monthly/],
    ["Claude HTTP 429 (rate_limit_error)", /Nothing/],
    ["Claude HTTP 529 (overloaded_error)", /Nothing/],
    ["Claude request failed with no response", /internet/],
    ["citizen spend allowance cannot cover the required reservation", /dollar limit/],
    ["cloud spend allowance cannot cover the required reservation ($0.1 needed)", /dollar limit/],
    ["citizen request budget exhausted", /request limit/],
    ["cloud request budget exhausted", /request limit/],
    ["Claude request not sent: the approved request ceiling is used up", /request limit/],
    ["Claude request not sent: the approval has expired", /expiresAt/],
    [
      "cloud admissions closed for this run: Claude HTTP 200 response could not be read, so its usage is unknown",
      /new runId/,
    ],
  ])("for %s", (reason, advice) => {
    expect(adviceFor(reason)).toMatch(advice);
  });

  it("says nothing about a reply that was only unusable", () => {
    expect(adviceFor("model output failed decision validation (goal)")).toBeUndefined();
  });
});
