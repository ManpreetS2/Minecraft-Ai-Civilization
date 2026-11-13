// QA163-L1 (Low), DESIRED behaviour, red on #163 (and on #150): diagnostics must not echo an attacker-controlled hash string verbatim (1 MB in, 1 MB out).
import { expect, it } from "vitest";
import { verifyHashChain } from "../../../experiments/evidence-validator/src/hash-chain-verifier.js";
it("QA163-L1: a 1 MB recorded hash is not copied into the audit error", () => {
  const evil = "A".repeat(1_000_000); const r = verifyHashChain([JSON.stringify({ seq: 1, previousHash: "", hash: evil })]);
  expect(r.valid).toBe(false); expect((r.error ?? "").length).toBeLessThan(2_000); expect(r.error ?? "").not.toContain("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
});
