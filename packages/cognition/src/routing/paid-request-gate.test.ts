import { expect, it } from "vitest";
import { PAID_RUN_APPROVAL_ENV, PaidRequestGate } from "./paid-request-gate.js";

const gate = (maxRequests: number) =>
  PaidRequestGate.fromApproval(
    {
      ownerApprovalReference: "test",
      runId: "run-1",
      maxRequests,
      expiresAt: "2026-01-01T01:00:00Z",
    },
    { env: { [PAID_RUN_APPROVAL_ENV]: "run-1" }, now: () => new Date("2026-01-01T00:00:00Z") },
  );

it("goes on with a saved count", () => {
  const paid = gate(3);
  paid.persistTo(2, () => true);
  expect(paid.take()).toBeUndefined();
  expect(paid.take()).toContain("used up");
});

it.each([Number.NaN, -1, 0.5, Number.POSITIVE_INFINITY])(
  "sends nothing when the saved count is %s",
  (count) => {
    const paid = gate(3);
    paid.persistTo(count, () => true);
    expect(paid.take()).toContain("the saved request count cannot be read");
    expect(paid.requestsTaken).toBe(0);
  },
);
