# c1-r17-food: independent review of Cursor's food-survival wiring

Candidate `dfaaa4c1806bdc292b375468ca04b6f52b293e63` (`agents/cursor-empty-start-food-survival`), parent `de8af2ed0d1d36b21fd154d0efa091459b0c8d73`. Tracking #51, #181.
Mac only (macOS 26.6.2 arm64, Node 22.12.0). Fixture bot, stub furnace, stub attack; the repo socket guard stayed installed. No Paper, credential, paid call, production edit, new PR or protected merge. No Windows claim. Reviewer branch `qa/c1-r17-food-survival` adds only `qa/c1-r17-food/**` on top of the candidate.

**Verdict: CHANGES REQUIRED.** Authorization, chest permissions, observed-target checks and cancellation of the hunt loop all hold. Two defects are introduced by this commit (R1, R2). Several smaller gaps are listed below with their reachability.

## Required before integration

**R1. An existing test regresses and the handoff does not say so.** `packages/agent-core/src/autonomous-survival-cycle.test.ts:134` ("Mission 018M … scenario 2 — environment improves: animals appear after food-search backoff") expects `gatherFood` and now receives `huntAnimal`. It passes on the parent. Full `pnpm test` on the candidate: **2751 passed, 1 failed, 1 skipped** (229 files; the one failure is this test); the parent's packages run is clean (140 files, 1418 passed). Cursor edited the sibling assertion in `planner-food-backoff.test.ts` (`gatherFood` to `huntAnimal`) but not this one, and `green-after.json` lists "86 passed" for a hand-picked set of suites that omits it. The behaviour change itself looks intended; the test needs the same adjudicated update, or the planner needs to keep the old result. I did not edit it.

**R2. The new cook step loops on failure, and planner and executor disagree about fuel.** `planner.ts` (`planCookHeldRaw`, selected whenever food <= 14 and any food is held) never consults the failure streak, a furnace, or the executor's fuel list.
- `qa/c1-r17-food` E2: with beef + coal and no furnace, the planner returns `smeltItem` on **8 of 8** ticks after `WORKSTATION_UNAVAILABLE`, `MISSING_FUEL` and `SMELT_FAILED` (streak 1..8). On the parent the planner moves to `mineBlock`/`observeNearby`. An empty-start citizen has no furnace yet, so right after a successful hunt (raw beef + sticks/planks) it would retry a failing cook every tick until hunger reaches 7, when the eat reflex takes over and eats the meat raw.
- E1: `planner.ts` `SMELT_FUEL_ITEMS` counts jungle, acacia, dark_oak, mangrove, cherry and bamboo planks; `packages/skills/src/furnace.ts` `FUELS` does not. The planner picks `smeltItem`, the executor returns `MISSING_FUEL` (retryable) every time.
- Fix direction (not tested here): require an observed/known furnace and a fuel the skill accepts before planning the cook, and honour the failure streak.

## Checked and holding (all offline, counters observed)

| Question | Result |
|---|---|
| Model/planner bypass of skill authorization | A1: `source:"llm"` plans naming `huntAnimal`, `smeltItem`, `fishShore`, `HuntAnimal`, ` huntAnimal`, `huntAnimal\u0000`, `hunt_animal`, `smelt_item` all return `UNSUPPORTED_ACTION` (`dispatchIntegrity: rewritten_fail_closed`): 0 attacks, 0 furnace opens, 0 fish calls, inventory unchanged. A2: neither action is in `GOAL_ACTION_MAP`. A3: a model `gather_food` goal attacks only an observed cow; with none it attacks nothing |
| Chest permissions | A4: with no authorized chest `fishAtShore` is asked for `depositCaught:false` and no destination/permitted storage; a citizen with a claimed home gets only its own chest; a second citizen in the same store without a home gets none |
| Observed targets | B1: animal beyond reach, 0 attacks. B2: a player named `Cow` (real mineflayer shape `name:"player"`), wolf, villager, iron golem are never hunted. D2: no furnace, `WORKSTATION_UNAVAILABLE`, nothing consumed |
| Cancellation | C1: abort mid-hunt gives `CANCELLED` and no further attack. C2: abort after the kill gives `CANCELLED`, nothing picked up |
| Planner gates | E4: no hunt or cook when not hungry; the eat reflex outranks cooking at food 5. E5: player/wolf/zombie in sight never become prey |
| Fishing, hunger recovery | the fishing change does not reach any chest it was not entitled to; `eatFood` (unchanged) still verifies the hunger increase |
| Control | D1: beef + coal + furnace gives `cooked_beef` |

## Smaller findings (not blocking on their own; reachability noted)

- **B4, attribution and isolation.** After a kill, `huntAnimal` calls `pickupDroppedItem(ctx, undefined, 10)` for any dropped item within 10 blocks. With no animal drop and someone else's dropped bread nearby, the hunt returns `success`, `source:"hunt:cow"`, `foodGained:1`, and the bread is in inventory (beef 0). The same unfiltered pickup exists in the parent's `gatherFood` attack path; the new action and the new `gatherFood` hunt branch extend it. Suggest restricting pickup to the animal's drop table near the kill.
- **B3, invalid `plan.item` is replaced, not refused.** `villager`, `wolf`, `iron_golem`, `player`, `horse`, `""`, `constructor`, `__proto__` with a cow in sight each attack the cow (executor `asHuntableAnimal(plan.item) ?? nearest huntable`). The planner always passes an observed animal, so this needs a non-planner caller.
- **D3, `plan.item` of `constructor` (and `__proto__`, `toString`, `valueOf`, `hasOwnProperty`, all five observed, resolve through the plain-object `COOK_OUTPUT`)** makes `executePlan` throw `TypeError: name.trim is not a function` instead of returning a refusal (`executor.ts` `COOK_OUTPUT[inputName]`, same pattern in `planner.ts` `COOKABLE_RAW`). Item names come from the planner/observation, so not reachable from model output in this build.
- **D4, `plan.count` is unvalidated.** `-1`, `0`, `0.5` and `NaN` reach `putInput`/`putFuel` and the action reports success with a fixture window; `Infinity`, `1e9`, `"2"` are refused as `MISSING_INGREDIENT`. The planner never sets `count`.
- **C3/C4/D6, stale-action gap in the skills.** `huntAnimal` and `smeltItem` check `ctx.signal` but not `ctx.isActionCurrent` (the chest skills check both). A hunt whose action was superseded without an abort kept attacking (2 to 6 attacks in 1.5 s); a stale smelt still loaded the furnace. In production `manager.ts` runs actions inside `actionBoundaryFor(...).run` with an abort signal and a 22 s timeout, and C1/C2 show the signal path works, so I did not find a production route; this is a hardening gap. The skills are unchanged by this commit.
- **D5.** Abort while cooking returns `CANCELLED` but leaves the input and fuel inside the furnace (`takeInput`/`takeFuel` never called); the cooked output then completes for whoever opens it. Skill unchanged by this commit.
- **E3, hunt/gather retry loop.** With an animal in sight, `gatherFood` is re-selected on 8 of 8 ticks after `ENTITY_ESCAPED`, `ATTACK_FAILED`, `ENTITY_NOT_FOUND`, `FOOD_NOT_ACQUIRED`, whether recorded as `hunt_animal` or `gatherFood`. **Identical on the parent**, so not introduced here.
- **Evidence artefacts.** `qa/empty-start-food-survival/evidence/red-before.json` is written by Cursor's test on every run (a fixed description of the earlier state, not a captured failing run); `green-after.json` is hand-written. Re-running the tests leaves the tree clean. Several of Cursor's new tests are weak: tests 6 and 7 abort before any work starts, test 5 passes mainly because the fixture has no shore, and the model-source test only asserts `success === false`.

## Results

| Run | Candidate `dfaaa4c` | Parent `de8af2e` |
|---|---|---|
| `qa/c1-r17-food` (23 tests) | 12 pass / 11 red (B3, B4, C3, C4, D3, D4, D5, D6, E1, E2, E3) | 15 pass / 8 red (hunt/smelt unsupported there, so most are trivial) |
| Cursor's own new tests (`empty-start-food-survival`, `planner-food-backoff`) | 13 + 3 pass | n/a |
| `packages/agent-core`, `packages/skills`, `packages/minecraft-adapter` | 1430 pass / 1 red (R1) | 1418 pass / 0 red |
| `pnpm test` (workspace) | 2751 pass / 1 red (R1) / 1 skipped | not rerun here |

The 11 candidate reds are my deliberately strict controls; the classification above says which are introduced by the commit (R1, R2, B3), which are old skill gaps now reachable (B4, C3, C4, D5, D6), and which are unchanged or defensive (E3, D3, D4).

## Not covered
Live Paper, Windows, real mineflayer entity/furnace behaviour (fixture only), the manager end-to-end, any paid model. I will review Codex's Round 17 security repairs on an exact SHA when given one.
