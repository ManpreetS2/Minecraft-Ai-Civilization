#!/usr/bin/env node
// QA integration gate (read-only). Usage: node integration-gate.mjs <git-repo-dir> <exact-40-hex-sha>
// Checks, against git blobs only (never the working tree, so Windows autocrlf cannot change a hash), that a candidate integration source:
//  1. is a fetchable exact commit; 2. contains the independently approved #163 hash verifier and the #150 validator blobs; 3. carries the chest repair blobs of the approved #173 head;
//  4. preserves the ORIGINAL QA103 call-site test bytes somewhere in the tree (history evidence); 5. includes the independently authored QA suites; 6. has no gate-bypassing marker.
// Exit code 1 if any REQUIRED check fails. It proves source composition only: no behaviour, no Paper, no evidence-grade claim.
import { execFileSync } from "node:child_process";
const [repo, sha] = process.argv.slice(2);
if (!repo || !/^[0-9a-f]{40}$/.test(sha ?? "")) { console.error("usage: integration-gate.mjs <repo> <40-hex sha>"); process.exit(2); }
const git = (...a) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28 }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return undefined; } };
const blobAt = (rev, path) => tryGit("rev-parse", `${rev}:${path}`);
const REF = {
  p150: "e31bcb4ec055bace24e29bb4d0346bc932057930", p163: "11dfd16fdf459d75b849328be17fbc7a829e8141", p173: "44506b34c321bcbe9f6349ce5ae8249375d998cb",
  p118: "pr/118", /* original QA103 bytes live in QA PR #118 */
};
const results = []; const check = (name, ok, detail = "", required = true) => results.push({ name, ok, detail, required });
const commit = tryGit("cat-file", "-t", sha); check("candidate is a fetchable commit", commit === "commit", commit ?? "NOT FETCHABLE (local-only or wrong sha)");
if (commit === "commit") {
  for (const [label, rev] of [["#150 validator", REF.p150], ["#163 hash verifier", REF.p163], ["#173 chest repair", REF.p173]]) check(`reference ${label} is available to compare`, !!tryGit("cat-file", "-t", rev), rev, false);
  const same = (path, rev) => { const a = blobAt(sha, path), b = blobAt(rev, path); return a && b && a === b; };
  for (const f of ["action-verifier", "recorder-adapter", "schemas", "validator"]) check(`validator ${f}.ts equals #150`, same(`experiments/evidence-validator/src/${f}.ts`, REF.p150));
  check("hash-chain-verifier.ts equals independently approved #163 (direct-call containment)", same("experiments/evidence-validator/src/hash-chain-verifier.ts", REF.p163), "equals #150 instead means #163 is NOT included");
  for (const f of ["packages/skills/src/inventory-service.ts", "packages/agent-core/src/operation-tracker.ts"]) check(`${f} equals #173 ${REF.p173.slice(0, 8)}`, same(f, REF.p173));
  const origQa103 = blobAt(REF.p118, "qa/v103/test/qa103-callsites.test.ts");
  const files = (tryGit("ls-tree", "-r", "--name-only", sha) ?? "").split("\n");
  let preserved = false;
  for (const f of files.filter((x) => /qa103|QA103|history/i.test(x))) if (origQa103 && blobAt(sha, f) === origQa103) { preserved = true; break; }
  check("ORIGINAL qa103-callsites.test.ts bytes exist unchanged in the tree (history evidence)", preserved, origQa103 ? `looking for blob ${origQa103.slice(0, 10)}` : "pr/118 not fetched locally");
  for (const d of ["qa/round7-chest-qa", "qa/round7-contract-qa", "qa/round8-qa", "qa/round9-qa", "qa/round7-validator-qa", "qa/p0-isolation", "qa/provenance-controls"]) check(`independent suite present: ${d}`, files.some((x) => x.startsWith(`${d}/`)), "", d !== "qa/round9-qa");
  const text = (p) => tryGit("show", `${sha}:${p}`) ?? "";
  const manager = text("packages/agent-core/src/manager.ts"); check("manager registers the shutdown drain tracker", /registerEventOperationTracker/.test(manager));
  const registry = text("packages/cognition/src/routing/citizen-registry.ts"); check("provider registry has a shared owner gate input (#171 integrated)", /PaidRequestGate|options\.gate|gate\?:/.test(registry), "pending #171 review", false);
  check("decision correlation stamped by the manager", /decisionCorrelationId/.test(manager), "pending", false);
  const bad = files.filter((f) => /\.(only|skip)\./.test(f)); check("no .only/.skip test files", bad.length === 0, bad.join(","));
}
let failed = 0; for (const r of results) { const tag = r.ok ? "PASS " : r.required ? "FAIL " : "NOTE "; if (!r.ok && r.required) failed++; console.log(`${tag}${r.name}${r.detail ? "  [" + r.detail + "]" : ""}`); }
console.log(failed ? `RESULT ${failed} required check(s) failed for ${sha}` : `RESULT required composition checks pass for ${sha} (source composition only; not a behaviour or Paper/evidence approval)`);
process.exit(failed ? 1 : 0);
