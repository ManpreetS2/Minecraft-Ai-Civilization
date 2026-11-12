import { describe, it } from "vitest";
import { createInMemoryCitizenSessionStore, PAID_RUN_APPROVAL_ENV } from "@civ/cognition/routing";
import { DEFAULT_1V1_ASSIGNMENTS, claudeWire, expect, install, openaiWire, ready } from "../../gate-a-provider/test/support.js";

/**
 * Ordinary-assertion replacements for the 7 #87 tests that fail on #98 BECAUSE the vulnerable behaviour they documented is gone.
 * The originals stay untouched in qa/gate-a-provider. See SUPERSEDED.md for the mapping and why each failure is obsolete, not a regression.
 */
install();
const both = (h: Awaited<ReturnType<typeof ready>>) => {
  h.openaiTransport.setResponder(() => ({ rawBody: openaiWire() }));
  h.claudeTransport.setResponder(() => ({ rawBody: claudeWire() }));
};
const total = (h: Awaited<ReturnType<typeof ready>>) => h.openaiTransport.calls.length + h.claudeTransport.calls.length;

describe("replacements for obsolete #87 characterizations", () => {
  it("S1/S2 (was: OpenAI path not consulted by the approval gate) an unset approval variable sends nothing from either family", async () => {
    const h = await ready({ envOverrides: {} });
    const env = (h.gate as unknown as { env: Record<string, string | undefined> }).env;
    delete env[PAID_RUN_APPROVAL_ENV];
    both(h);
    await h.tickBoth();
    expect(total(h)).toBe(0);
  });

  it("S3/S4 (was: revoke stops Claude but not GPT; it.fails GAP-MED) after gate.revoke() no paid request leaves the process", async () => {
    const h = await ready();
    both(h);
    h.gate.revoke("operator emergency stop");
    await h.tickBoth();
    expect(total(h)).toBe(0);
  });

  it("S5/S6 (was: it.fails FALLBACK-ATTRIBUTION-1 and its characterization) a heuristic decision with zero requests is stored as 'heuristic'", async () => {
    const h = await ready({ assignments: DEFAULT_1V1_ASSIGNMENTS.map((a) => ({ ...a, fallback: { kind: "heuristic" as const } })), spendAllowanceUsd: 0.00005 });
    await h.tickCitizen("gpt-a");
    await h.tickCitizen("claude-a");
    expect(total(h)).toBe(0);
    const providers = h.decisions().map((d) => d.provider);
    expect(providers).toHaveLength(2);
    expect(providers.every((p) => p === "heuristic")).toBe(true);
  });

  it("S7 (was: a different run id silently resets spend) a different run id carries the prior spend and request count", async () => {
    const store = createInMemoryCitizenSessionStore();
    const a = await ready({ runId: "sup-A", sessionStore: store });
    both(a);
    await a.tickBoth();
    const before = a.registry.accounting().experiment;
    expect(before.requestsUsed).toBe(2);
    await a.stop();
    const b = await ready({ runId: "sup-B", sessionStore: store });
    const after = b.registry.accounting().experiment;
    expect(after.requestsUsed).toBe(before.requestsUsed);
    expect(after.spendUsd).toBeCloseTo(before.spendUsd, 12);
  });
});
