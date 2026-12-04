# Historical failure adjudications (Round 24/25)

No historical file is edited. `matrix.json` accepts a red only when it fails with the recorded message AND every successor passes; otherwise the evaluator reports a blocker.

| id | exact failing assertion | original protected property | current contract | classification | modern positive / negative evidence | disposition |
|---|---|---|---|---|---|---|
| B4 (R17 `food-r17.test.ts:143`) | `expect(bread).toBe(1)` "control: the unrelated item was in fact taken" | unrelated loot is never reported as hunt food | unrelated loot is not even picked up | intentionally changed contract (the control line) | HUNT-2, B4-SUB | non-blocking |
| D1 (R17 `:205`) | `expect(r.success).toBe(true)` | a legitimate cook yields cooked food | output must be attributable: output + remaining input <= loaded count | invalid fixture (stub shows output and never consumes input) | W22-1, REACH-D1e (positive); OWN-3a (negative) | non-blocking |
| H3 (R18 `r18.test.ts:116`) | `expect(r.success).toBe(true)` | the prey's own drop is collected and credited | credit needs body-reported provenance | intentionally changed contract | HUNT-1, HUNT-3, H24-5 (positive); HUNT-2 (negative) | non-blocking |
| K1 (R18 `:126`) | `expect(r.success).toBe(true)` | a successful cook is reusable by the settlement | community furnaces are owned and granted | invalid fixture (same inconsistent furnace as D1) | REACH-L1, REACH-C1, W22-2 (positive); REACH-C2 (negative) | non-blocking |
| K4 (R18 `:151`) | `expect(failures).toBeLessThanOrEqual(3)`, observed 9/12 | an unusable furnace is not retried every tick | failure memory persists in `cookingFailures` | invalid fixture: it hand-builds each outcome and discards that memory, so no record-keyed repair can satisfy it (still 9/12 under a temporary working repair) | BO-2, BO-3, BO-4, BO22-2, CK-2 (negative); BO22-3, CK-1, CK-3, CK-4 (positive) | non-blocking only while all successors pass |
| O-a (R18 `dup-r18.test.ts:69`) | `expect(produced).toBe(1)`, received undefined | another party's waiting output is never credited | a furnace with pre-existing contents is refused | intentionally changed contract | OWN-3a, W22-5 | non-blocking |
| HUNT-7 (R22, this reviewer) | expects `FOOD_NOT_ACQUIRED` and exactly 1 attack | characterised the unsafe behaviour | refusal before any attack | invalid assertion in this reviewer's own suite: HUNT-8 requires 0 attacks from the identical setup | HUNT-8, H24-1..3 | non-blocking |
| A3 (R17 `:99`) | `expect(attacks).toEqual([7])` | model gather_food hunts only an observed animal | a body that cannot attribute drops never attacks | intentionally changed contract (fixture lacks the capability) | H24-7 (positive and negative), H24-3 | non-blocking |
| C1 (R17 `:154`) | `expect(code).toBe("CANCELLED")` | no attack after an abort | refusal precedes the abort | intentionally changed contract | H24-8 | non-blocking |

**Vacuous passes.** R17 C2 and C3 stay green on a refusing candidate only because no attack ever starts. Their properties are carried on a capable body by HUNT-5 / H24-6 (C2) and H24-9 (C3).

**Correction to this reviewer's Round 22 criteria.** `qa/c1-r22-food/ACCEPTANCE.md` required R22 23/23 and required K4 to turn green. Both are impossible (HUNT-7 vs HUNT-8; K4's records). That file is preserved; `qa/c1-r24/ACCEPTANCE.md` supersedes it.

## HUNT-PROD-1 / HUNT-PROD-2

DEFERRED / NOT IMPLEMENTED, excluded from the V1 gate by the written owner decision in `evidence/owner-scope-adjudication-hunting.md` (confirmed directly by the owner). They still fail and are never counted as passes. A candidate copy that converts them to `it.fails` is not evidence: the runner replaces all `qa/c1-*` suite directories with the pinned originals. HUNT-8 stays mandatory.

## Action-audit (`qa/action-audit`, candidate-owned) — reds

Five are introduced by the food-ownership change `0027517`, not by the Round 23 cognition commits: at `8d96075` 76/77 pass (only AUD-F1 fails); at `0027517` all five below are red. This reviewer's Round 22 report did not run this suite; that was a gap. Hosted `windows-latest` run 47266375037 (`6a5860c`) shows the same five. Later candidates may add reds; see REPORT.md.

| red | assertion | property | classification | evidence here | disposition |
|---|---|---|---|---|---|
| coverage table | `furnace.ts` expected 8 literal call sites, found 4 | every mutating call site is inventoried | stale table after rewrite | none (inventory work belongs to the audit owner) | blocking while the gate is red |
| smelts when not cancelled | `success === true` | legitimate smelt works | invalid fixture: `FakeFurnace` consumes neither input nor inventory | W22-1, REACH-D1e | blocking while the gate is red |
| late ingot after takeOutput | `success === true` | a moved item is not silently lost | same invalid fixture | not covered by this reviewer's suites | blocking until a replacement is published |
| hunts when attack removes animal | `success === true` | hunting success is real | contract change (no capability) | HUNT-1, H24-5 | blocking while the gate is red |
| source fact: smeltItem string | source contains "smelting cancelled before taking output" | cancellation checked before taking output | source-text assertion outlived the code | OWN-1b, W22-6 (behavioural) | blocking while the gate is red |

Repair owners: Antigravity (reconciliation), Codex (integration). A reconciliation with a replacement suite existed only as unpublished local work (`qa/round24-audit-reconciliation`, `27d5654`) when this was written.
