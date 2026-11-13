import { it, expect } from "vitest";
import { verifyOfflineScenario } from "../../../tools/ci/offline-acceptance-verifier.js";
const ROOT = process.env.EV182 ?? ""; // dir holding scenario-2/ and scenario-4/ extracted from PR #182 evidence/round8-freeze/offline const SHA = "432ceecafbb4c99928c3a7ea52a55478958750cc";
for (const [n, dir] of [[2, "scenario-2"], [4, "scenario-4"]] as const) it(`#182 evidence ${dir} verifies against runtime ${SHA.slice(0, 8)} (source-bound)`, () => {
  const r = verifyOfflineScenario({ artifactDir: `${ROOT}/${dir}`, expectedCount: n, expectedSha: SHA });
  console.log(dir, JSON.stringify({ passed: r.passed, errors: r.errors.slice(0, 3), contradictions: r.contradictions.slice(0, 3), verdict: r.validatorVerdict, paperAttestationProven: r.paperAttestationProven, live: r.acceptance?.live }));
  expect(r.passed).toBe(true); expect(r.paperAttestationProven).toBe(false);
  const wrong = verifyOfflineScenario({ artifactDir: `${ROOT}/${dir}`, expectedCount: n, expectedSha: "1d9967f0020840fe091cbbc77fe27234a577381f" }); expect(wrong.passed, "the publication/other SHA must not verify").toBe(false);
});
