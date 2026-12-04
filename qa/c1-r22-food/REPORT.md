# c1-r22-food: independent acceptance of the Round 22 food-ownership repair (`00275171216fb103b66454006cb571092a0cca2f`)

Exact tested SHA `00275171216fb103b66454006cb571092a0cca2f` (3 commits on `8d96075`). QA baseline `qa/c1-r21-food-acceptance` @ `33cb0d2`; this QA-only branch is `qa/c1-r22-food-acceptance`. Tracking #51, #181.
Mac only (macOS 26.6.2 arm64, Node 22.12.0). Fixture bots, stateful stub furnace, every furnace click through the **real** `createActionBoundary` packet guard and `runBoundedCleanup` permits. No Paper, real provider, paid call, production edit or Windows claim.

**Verdict: CHANGES REQUIRED.** The ownership repair is real and substantial (furnace authorization, slot ownership, bounded recovery all verified). Two release-blocking items remain: the cooking failure memory is still re-armed by unrelated inventory changes (Round 21 suite 31/33), and attributed hunting exists only in test fixtures: no production body implements the new `collectHuntDrop` capability, so on a real body every hunt kills the animal and keeps nothing.

## Counts (runner `qa/c1-r21-food/run-acceptance.sh` against the candidate, plus the new Round 22 suite)
| Suite | Result | Reds |
|---|---|---|
| R17 original (23), blobs byte-identical | **21/23** | B4, D1 |
| R18 probes (21) | **17/21** | H3, K1, K4, O-a |
| R21 acceptance (33) | **31/33** | BO-3, BO-4 |
| R22 acceptance (23, new) | **19/23** | HUNT-8, HUNT-PROD-1, HUNT-PROD-2, BO22-2 |
| Workspace, pristine, `pnpm test --maxWorkers=2` | **233 files, 2795 passed, 1 skipped, exit 0** | |
| `test:security` / typecheck / eslint (6 touched files) | 359/359 / 0 / 0 | |
| Codex's own `food-ownership.test.ts` + `v1-offline-demo.test.ts` (1/2/4-citizen hunt, cook, eat) | **11/11 pass** (reproduced) | |
All 10 historical test/config files (R17, R18, R21) are byte-identical to the baseline (`BYTE-MANIFEST.txt`, checked by `run-acceptance.sh`). The 21/23 and 17/21 figures match Codex's report.

## Resolved since `8d96075` (verified, not taken from the author's evidence)
- **S1 executor furnace authorization:** REACH-D1a-d now refused (teammate-owned without a grant, rival-owned, unregistered, nearest-furnace search); D1e/C1 authorized use still works. W22-2: a granted teammate cooks, the same call after the revoke is `ACCESS_DENIED`. W22-3: no target given uses the citizen's own authorized furnace, never a rival's.
- **S2 slot ownership:** OWN-1a/1b/1c, 2a, 3a, 4 ×3, 6a, 6b all pass: the actor no longer takes B's ingredients, fuel or finished output, and is no longer credited for it. A furnace holding anyone else's input, fuel or output is refused `CONTAINER_BUSY` with **zero** window clicks (W22-5, five attempts).
- **Concurrency:** two granted teammates starting at the same instant: one cooks, the other gets `CONTAINER_BUSY` without a click, ledger conserved (W22-4).
- **R1 recovery under the real boundary:** OWN-5b passes; **abort sweep W22-6: 8 abort moments (100-1300 ms), own beef and coal back every time, ledger conserved.** A recovery click too slow for the cleanup deadline (W22-7) is *reported* (`cleanupFailures`: "cleanup deadline expired", "left in the furnace…"), the item stays accounted for in the furnace, and no write lands after the action returned (a late click is refused).
- **K3 legacy stale furnace** (BO-8) and K2 (furnace inside another citizen's home, legacy store) pass.
- **H1/H2 hunting pickup** (with a provenance-capable body, below): unrelated drops are never collected or credited.
- A legitimate authorized cook still succeeds under the real boundary with a physically consistent furnace: W22-1 (success, `produced: 1`, cooked beef in inventory, furnace empty, own fuel returned, ledger conserved).

## Hunting drop provenance (R22 `HUNT-*`, provenance-capable body = the candidate's own `fixture.collectHuntDrop`)
Verified: HUNT-1 the animal's own drop is collected and credited as `hunt:cow`; HUNT-2 with the cow dropping nothing, other beef, beef from another prey id, bread tagged with this prey id, and beef tagged with this prey id but already present **before** the first attack are all left alone and nothing is credited (`FOOD_NOT_ACQUIRED`); HUNT-3 own and unrelated drops side by side: only the attributed beef is taken (the 2 beef and 1 bread stay on the ground); HUNT-4 a body that over-reports (claims 99) is credited only with what entered the inventory, and one that reports a pickup that never happened yields no credit; HUNT-5 cancellation between kill and collection picks up nothing; HUNT-6 two hunters, two cows, one world, concurrent: each gets exactly its own beef; B4-SUB (the substance of original B4) holds.
**Open: production capability.** The skill refuses unless `ctx.body.collectHuntDrop` exists, and nothing implements it outside the fixture:
- HUNT-PROD-1: `MinecraftBody.prototype.collectHuntDrop` is `undefined`.
- HUNT-PROD-2: the V1 offline demo composition root builds four bodies, none has the method. Codex's 1/2/4 demo tests pass only because the test assigns `collectHuntDrop: fixture.collectHuntDrop` into the body and registers the furnace asset itself.
- HUNT-7: on such a body the hunt **attacks and kills the animal**, then returns `FOOD_NOT_ACQUIRED` (retryable) with the drop left on the ground. HUNT-8 (red): it should refuse *before* the first attack. So on every real body the repair turns hunting into "kill prey for nothing, up to three times per backoff window"; refusing every action is not a repair.
The mechanism's skill-side logic is sound; whether a real transport can supply per-prey drop provenance is unproven and cannot be shown offline.

## Adjudication of every historical red (all original tests left unchanged)
| Test | Red because | Class | Substantive property and where it is checked |
|---|---|---|---|
| **B4** (R17) | its **control** line asserts the unrelated bread **was taken** (`expect(bread).toBe(1)`); it is 0 now | **Intentionally changed contract** (the old behaviour is the defect H2) | "no credit, no unrelated pickup" holds: F17 B4 prints `success=false beef=0 bread=0`; B4-SUB and HUNT-2/3 assert it directly and pass |
| **D1** (R17) | its stub reports an output **while leaving the input intact** (`cooked=0`, `VERIFY_FAILED`): output 1 + input 1 > 1 loaded | **Invalid fixture** (physically impossible: smelting consumes input) | the new attribution check (`output + remaining input ≤ loaded`) matches real furnace behaviour; a consistent furnace cooks: W22-1, REACH-C1, REACH-L1 pass |
| **K1** (R18) | same invalid stub: cook fails so nothing is remembered (`cook=false remembered=[]`) | **Invalid fixture** | REACH-L1 (same scenario, consistent furnace): cook succeeds, furnace remembered, planner cooks with it |
| **H3** (R18) | its own-drop fixture has **no drop provenance** (`preyId`), which the new contract requires | **Intentionally changed contract / fixture predates it** | HUNT-1 (drop tagged to the prey) passes, credit `hunt:cow` |
| **O-a** (R18) | asserts the cook **proceeds** with another party's output already waiting; the furnace is now refused `CONTAINER_BUSY` | **Intentionally changed contract** (refusing is the safer behaviour) | OWN-3a passes: nothing of B's is taken or credited |
| **K4** (R18) | simulates unrelated successes with hand-built outcomes that **drop the persisted `cookingFailures`**, so it models pre-Round-20 records | **Invalid fixture for the new record format, but it exposes a genuine unresolved defect** | with real records BO-2 (static inventory) passes, **BO-3, BO-4, BO22-2 still fail: 18 of 24 ticks cooking** when the plank or raw-beef count changes (Round 20's failure key embeds item counts; unchanged by this commit) |
None is a silent dismissal: B4's control, H3 and O-a are contract changes I accept, D1/K1 are fixture errors proven by a consistent furnace, and K4 is partly stale but its property is still violated by the real mechanism, so it stays a finding.

## Release-blocking
1. **Cook failure memory re-armed by inventory changes** (BO-3, BO-4, BO22-2; Round 21 acceptance requires 33/33). Same at every code tested (`CONTAINER_BUSY`, `WORKSTATION_UNAVAILABLE`, `PATH_BLOCKED`), also with a restart each tick. A one-line scratch change (failure key = dimension + furnace position, no item counts) makes R21 backoff 8/8 and R22 BO 3/3 (`evidence/scratch-bo-demonstration-NOT-A-PROPOSED-PATCH.diff`, throwaway worktree, discarded). Changed furnaces are still tried at once (BO22-3 passes).
2. **Attributed hunting is fixture-only** (HUNT-PROD-1, HUNT-PROD-2, HUNT-8). Either implement per-prey drop provenance in the real body (and wire it in the offline demo composition root) or record an explicit owner adjudication that hunting is out of scope for V1 and make the executor refuse before attacking; in every case never kill prey that cannot be collected.

## Non-blocking (recorded)
- The exported skill `smeltItem` still cooks at any furnace when called without the executor's authorization callback (W22-9); its only production caller is the executor; scripted live-mechanics tools pass fixed coordinates.
- A grant revoked mid-cook leaves the teammate's own beef and fuel in the owner's furnace (W22-8: `VERIFY_FAILED`, owner's output and fuel stay, ledger conserved): a fail-safe, not a transfer to the actor.
- The per-furnace lock is in-process only (fine for one manager process; not a cross-process guarantee).
- Cooking remains unreachable in the shipped four-citizen composition unless a furnace asset is registered; no production code registers one (unchanged since Round 21).

## Not covered
Live Paper, real mineflayer window/entity behaviour, real drop provenance, a full `AgentManager` hunt on a real body, Windows, paid models.

## Runner validation
`run-acceptance.sh 00275171…` run from the pushed branch (`d309448`) in a fresh detached worktree reproduced every count above (R17 21/23, R18 17/21, R21 31/33, R22 19/23) and confirmed the byte manifest (`evidence/0027517-runner-validation-from-pushed-branch.txt`).
