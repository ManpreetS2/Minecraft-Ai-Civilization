import { describe, expect, it } from "vitest";
import { runFourCitizenOfflineRehearsal } from "../src/rehearsal-2v2-runner.js";

describe("Four-Citizen (2v2) Offline Provider Integration Rehearsal (Mission 4)", () => {
  it("executes all 9 deterministic 2v2 offline phases successfully", async () => {
    const receipt = await runFourCitizenOfflineRehearsal();

    if (receipt.status !== "PASS") {
      console.log("Failed phases:", receipt.phases.filter(p => p.status !== "PASS"));
    }

    expect(receipt.status).toBe("PASS");
    expect(receipt.summary.totalPhases).toBe(9);
    expect(receipt.summary.passed).toBe(9);
    expect(receipt.summary.failed).toBe(0);

    // Provenance and simulation markers
    expect(receipt.environment).toBe("offline-simulated");
    expect(receipt.mode).toBe("offline-simulated");
    expect(receipt.syntheticFixtures).toBe(true);
    expect(receipt.sourceSha).toMatch(/^[0-9a-f]{40}$/);

    // Paid traffic guarantees: zero real paid vendor traffic
    expect(receipt.summary.totalPaidRequestsSent).toBe(0);
    expect(receipt.summary.totalSpendUsd).toBe(0);
    expect(receipt.summary.actualPaidRequestsSent).toBe(0);
    expect(receipt.summary.actualPaidSpendUsd).toBe(0);
    expect(receipt.summary.simulatedRequestsExecuted).toBeGreaterThan(0);
    expect(receipt.summary.simulatedSpendUsd).toBeGreaterThanOrEqual(0);

    // All phases carry simulated transport markers
    for (const phase of receipt.phases) {
      expect(phase.status).toBe("PASS");
      expect(phase.receipts.transport).toBe("simulated_mock");
    }

    // Phase-specific receipts
    const p1 = receipt.phases.find((p) => p.phase === 1)!;
    expect(p1.receipts.openaiCalls).toBe(2);
    expect(p1.receipts.claudeCalls).toBe(2);

    const p2 = receipt.phases.find((p) => p.phase === 2)!;
    expect(p2.receipts.gptAIsolated).toBe(true);
    expect(p2.receipts.gptBIsolated).toBe(true);
    expect(p2.receipts.claudeAIsolated).toBe(true);
    expect(p2.receipts.claudeBIsolated).toBe(true);

    const p3 = receipt.phases.find((p) => p.phase === 3)!;
    expect(p3.receipts.distinctKeyCount).toBe(4);

    const p4 = receipt.phases.find((p) => p.phase === 4)!;
    expect(p4.receipts.persistedDecisionsCount).toBe(4);
    expect(p4.receipts.evidenceCount).toBe(4);

    const p5 = receipt.phases.find((p) => p.phase === 5)!;
    expect(p5.receipts.paidCallsSent).toBe(0);

    const p6 = receipt.phases.find((p) => p.phase === 6)!;
    expect(p6.receipts.tamperRefused).toBe(true);

    const p7 = receipt.phases.find((p) => p.phase === 7)!;
    expect(p7.receipts.revocationReason).toBe("4-citizen emergency operator shutdown drill");

    const p8 = receipt.phases.find((p) => p.phase === 8)!;
    expect(p8.receipts.claudeCallsAfterClosure).toBe(0);

    const p9 = receipt.phases.find((p) => p.phase === 9)!;
    expect(p9.receipts.persistedDecisionsCount).toBe(4);
    expect(p9.receipts.finalPendingOps).toBe(0);
  }, 120_000);
});
