import { createHash } from "node:crypto";
import { it, expect } from "vitest";
import { adaptRecorderJournal, validateExperimentEvidence, verifyHashChain } from "../../experiments/evidence-validator/src/index.js";
function hostileLine(depth: number, width = 0) {
  const fields = Array.from({ length: width }, (_, i) => `"key${i}":${i}`).join(",");
  const body = `{"kind":"start","experimentId":"portable","seq":1,"at":"2026-11-01T00:00:00.000Z","previousHash":"","recordingAudience":"operator_only","mode":"offline","deep":${"[".repeat(depth)}0${"]".repeat(depth)}${fields ? `,${fields}` : ""}}`;
  const hash = createHash("sha256").update(body).digest("hex");
  return `${body.slice(0, -1)},"hash":"${hash}"}`;
}
for (const depth of [100, 1000, 2500, 5000, 20000, 100000]) {
  it(`default-stack signed-byte construction contains depth ${depth}`, () => {
    const line = hostileLine(depth);
    expect(() => verifyHashChain([line])).not.toThrow();
    const adapted = adaptRecorderJournal([line]);
    const result = validateExperimentEvidence({ rawJournalLines: [line], journalRows: adapted.journalRows });
    expect(result.violations.map(v => v.code)).toContain("RAW_JOURNAL_RESOURCE_LIMIT");
    expect(result.overallStatus).not.toBe("VERIFIED");
  });
}
it("contains the original 10000-key plus 5000-deep shape without recursive fixture serialization", () => {
  const line = hostileLine(5000, 10000);
  const started = performance.now();
  const adapted = adaptRecorderJournal([line]);
  const result = validateExperimentEvidence({ rawJournalLines: [line], journalRows: adapted.journalRows });
  expect(result.violations.map(v => v.code)).toContain("RAW_JOURNAL_RESOURCE_LIMIT");
  expect(result.overallStatus).not.toBe("VERIFIED");
  expect(performance.now() - started).toBeLessThan(3000);
});
for (const line of ["null", "[]", "1", '"x"', "{", "{}"] ) {
  it(`malformed raw root ${line} fails closed without throwing`, () => {
    expect(() => verifyHashChain([line])).not.toThrow();
    const adapted = adaptRecorderJournal([line]);
    const result = validateExperimentEvidence({ rawJournalLines: [line], journalRows: adapted.journalRows });
    expect(result.overallStatus).not.toBe("VERIFIED");
    expect(result.violations.length + result.notProven.length).toBeGreaterThan(0);
  });
}
