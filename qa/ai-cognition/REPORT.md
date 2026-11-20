# AI-Driven Citizen Decisions & Cognition Autonomy Report

**Repository:** `ManpreetS2/Minecraft-Ai-Civilization-windows-backup`  
**Exact Candidate Baseline:** `94a6b662d3ee6170b66c96bfde7feacc84776efc`  
**Security Foundation:** `e3cb55e72e160c50acc9a067aee51786b1b7c424`  
**Tracking Issues:** #51, #181  
**Test Suite:** `qa/ai-cognition/ai-driven-decisions.test.ts`  
**Runner Config:** `qa/ai-cognition/vitest.config.ts`  
**Verification Date:** 2026-11-20  

---

## 1. Executive Summary

This independent QA audit determines whether legitimate AI-chosen goals can actually steer citizen actions in the V1 offline Minecraft civilization runtime, or whether citizens are solely driven by canned scripts, hardcoded survival reflexes, and deterministic planner state machines.

Using controlled simulated model transports returning distinct valid allowlisted goals based on world observations (without network calls, paid API consumption, or live Paper launches), we proved that:
1. **Model steering is authentic for allowlisted goals:** When survival reflexes are inactive and no construction project is open, a model proposal directly steers citizen execution (`source: "llm"`, `modelProvenance: { kind: "accepted", goal }`).
2. **Survival reflexes strictly dominate model choices:** When hunger drops below threshold (<= 7 with food, <= 8 without food), the planner forces survival reflexes (`eatFood`, `gatherFood`, `source: "reflex"`), discarding the model proposal and recording `modelProvenance: { kind: "displaced_by_safety" }`.
3. **Active construction locks out AI autonomy:** Once a construction project is initiated, `plannedTaskForConstructionProject` in `planner.ts:257` preempts all subsequent model proposals. The citizen is trapped in a deterministic state machine until the project completes, is cancelled, or fails.
4. **Failure feedback is absent from the model prompt:** When an action fails in the simulated world (e.g. `BLOCK_NOT_FOUND`), the model prompt receives zero structured error or outcome information. Repeated identical failures accumulate streaks in `citizen.lastOutcome` until deterministic backoff (`shouldBackoffModelProposal` at streak >= 3) forces `observeNearby`.
5. **Private memory & community audience isolation are strictly preserved:** Multi-citizen execution (2v2) with distinct GPT and Claude model assignments concurrently executes independent plans while completely isolating private memories (`store.getMemories()`) and community bulletin feeds (`audience: "community:north"` vs `"community:south"`).

---

## 2. Test Execution Results (5/5 Passing)

All tests execute deterministically against the candidate baseline without network access or live Minecraft dependencies:

```bash
pnpm exec vitest run --config qa/ai-cognition/vitest.config.ts
```

| Scenario | Objective | Status | Duration |
| :--- | :--- | :---: | :---: |
| **Scenario A** | Hungry citizen with available food safely prioritizes survival over model choice | **PASS** | 2,693 ms |
| **Scenario B** | Fed citizen without shelter routes supported model goals to planner and rejects unsupported goals | **PASS** | 1,748 ms |
| **Scenario C** | Model initiates construction, but active construction project preempts subsequent model choices | **PASS** | 1,772 ms |
| **Scenario D** | Citizen unable to complete goal lacks structured error feedback in prompt, but planner backoff intervenes | **PASS** | 1,672 ms |
| **Scenario E** | Four citizens execute distinct model-chosen goals while preserving private memory, community scope and authorization | **PASS** | 6,295 ms |

**Total:** 5 tests passed (14,182 ms test duration, 18.52 s total).

---

## 3. Model-Goal-to-Action Evidence Matrix

| Model Proposed Goal | World & Citizen State | Resolved Action | Plan Source | Provenance Annotation | Execution Outcome / Mechanism |
| :--- | :--- | :--- | :---: | :--- | :--- |
| `gather_wood` | Hunger 6, 2 sweet berries in inventory | `eatFood` | `reflex` | `displaced_by_safety` (reason: `hunger <= 7 with edible food`) | Survival reflex preempts model goal; food increases 6 -> 8. |
| `build_shelter` | Hunger 20, 0 shelter, night = false | `buildShelter` | `llm` | `accepted` (goal: `build_shelter`) | Valid allowlisted goal maps to builder executor action. |
| `gather_wood` | Hunger 20, shelter complete or unneeded | `mineBlock` | `llm` | `accepted` (goal: `gather_wood`) | Valid allowlisted goal maps to lumberjack executor action. |
| `rest` | Hunger 20, day time | `deferCapability` | `llm` | `accepted` (goal: `rest`) | Cognition allows goal; executor defers with `UNSUPPORTED_ACTION`. |
| `teleport_to_base` | Any | `deferCapability` | `planner` | Fail-closed (`unsupported: true`, `task: "unsupported_goal"`) | Unallowlisted string refused at cognition schema/planner boundary. |
| `contribute_to_project` | No active construction project | `buildStructure` | `llm` | `accepted` (goal: `contribute_to_project`) | Initiates workshop cabin structure project; status -> `PROCURING`. |
| `gather_wood` | Active construction project with shortfall | `obtainItem` | `planner` | `undefined` (preempted by `plannedTaskForConstructionProject`) | **Priority Inversion:** Active project state machine preempts model choice. |
| `gather_wood` (3x fail) | No wood blocks within 72 blocks | `observeNearby` | `planner` | `backoff_fallback` (goal: `gather_wood`, streak >= 3) | Bounded failure backoff intercepts spinning model proposals. |
| `explore` | Post-backoff, model changes goal | `observeNearby` | `llm` | `accepted` (goal: `explore`) | Model pivots to supported exploration; provenance restored. |
| 4-way distinct (`gpt-a: gather_wood`, `gpt-b: mine_stone`, `claude-a: explore`, `claude-b: craft_tools`) | 2v2 North vs South communities | Distinct per citizen (`mineBlock`, `observeNearby`, etc.) | `llm` (4/4) | `accepted` (4/4 distinct goals) | Zero cross-community memory leakage, exact gate request accounting (4/4). |

---

## 4. Architectural Gaps Blocking Meaningful AI Autonomy

### Gap 1 — Construction State Machine Preempts Ongoing Model Steering (Priority Inversion)
- **Location:** `packages/agent-core/src/planner.ts:257`
- **Mechanism:** In `planCitizen`, `plannedTaskForConstructionProject` is evaluated at line 257, whereas `resolveModelProposal` is evaluated at line 305. Once a construction project is registered (either via model initiation or human directive), the citizen's cognitive decision is discarded every tick without provenance annotation (`modelProvenance: undefined`).
- **Consequence:** The citizen cannot change goals, adapt to new world conditions, or abandon an unworkable build project until the state machine finishes or aborts.

### Gap 2 — Missing Structured Error / Failure Feedback in Cognition Prompt
- **Location:** `packages/agent-core/src/manager.ts:618-634` (`CognitionPrompt`)
- **Mechanism:** When a citizen's action fails (e.g. `mineBlock` fails with `BLOCK_NOT_FOUND` or `buildStructure` fails with `ITEM_NOT_FOUND`), the failure code and error details are stored in `citizen.lastOutcome`. However, `buildCitizenContextPack` and `manager.ts` do not pass `lastOutcome`, `lastError`, or recent failed actions into `CognitionPrompt`.
- **Consequence:** The model has no structured awareness of why its prior action failed. It is forced to guess or repeat identical failing actions until the planner's hardcoded backoff streak (streak >= 3) silences it.

### Gap 3 — Failure Recovery Preempts Cognition Before Fallback Deliberation
- **Location:** `packages/agent-core/src/planner.ts:299` (`correctiveFromFailure`)
- **Mechanism:** If consecutive failures accumulate from environmental obstacles (e.g. unreachable tree blocks or blocked paths), `correctiveFromFailure` at line 299 intercepts the tick before `resolveModelProposal` at line 305. In particular, `shouldBackoffToObserve` forces `observeNearby` with `source: "planner"`.
- **Consequence:** The model is not given a chance to inspect the failure and propose an alternative strategy (e.g., exploring elsewhere); instead, hardcoded deterministic planner routines seize control of the body.

### Gap 4 — Wire Schema Rejection Drops Novel Goals Instead of Soft Deferral
- **Location:** `packages/cognition/src/goals.ts` & `CognitionDecisionSchema` in provider drivers.
- **Mechanism:** The provider drivers validate raw model responses against the static `GOALS` allowlist using Zod. If a model suggests an intelligible goal outside the static array (e.g. `retreat`, `scout_water`, `trade`), the driver throws a validation error, emits `LLMSkipped`, and discards the decision entirely.
- **Consequence:** The planner's safe `deferCapability` fail-closed mechanism in `resolveModelGoalForPlanner` is never reached for open-ended model goals; they fail at the wire schema layer.

### Gap 5 — Hardcoded Food Thresholds Overrule Strategic Coordination
- **Location:** `packages/agent-core/src/planner.ts:227-248`
- **Mechanism:** As soon as hunger drops to <= 8, `planCitizen` unconditionally overrides any model proposal with `gatherFood` (or `eatFood` at <= 7).
- **Consequence:** Even in a cooperative 2v2 demo where a teammate is carrying food to share, the starving citizen cannot choose to coordinate, hold position, or wait for delivery; reflex code seizes control.

---

## 5. Smallest Recommended Production Fixes

1. **Allow Model to Cancel or Pivot from Active Projects:**
   - In `planner.ts:257`, check if the incoming model decision has an explicit pivot or cancel intention (e.g., `modelProposal.goal !== "contribute_to_project"` when status is `PROCURING`). If so, defer or suspend the project rather than silently dropping the model decision.
2. **Inject Last Action Outcome into `CognitionPrompt`:**
   - In `manager.ts:618`, add:
     ```ts
     lastActionOutcome: citizen.lastOutcome ? {
       action: citizen.lastOutcome.action,
       code: citizen.lastOutcome.code,
       success: citizen.lastOutcome.success,
     } : undefined,
     ```
   - This enables the model to reason: "My previous `gather_wood` failed with `BLOCK_NOT_FOUND`, so I should `explore` to find a forest."
3. **Soft-Fail Novel Goals to `deferCapability` Instead of Dropping:**
   - Relax `CognitionDecisionSchema` to accept any string for `goal`, allowing `resolveModelGoalForPlanner` to record `unsupported: true` and execute `deferCapability` with full audit provenance.
4. **Coordinate Food Sharing Before Forcing Solo Foraging:**
   - In `planner.ts`, check if a teammate is currently executing `shareItem` or in transit before preempting collaborative goals with emergency `gatherFood`.

---

## 6. Exact Verification Artifacts

- Test File: `qa/ai-cognition/ai-driven-decisions.test.ts`
- Vitest Config: `qa/ai-cognition/vitest.config.ts`
- Branch: `qa/ai-driven-decisions`
- Tested Commit Baseline: `94a6b662d3ee6170b66c96bfde7feacc84776efc`
