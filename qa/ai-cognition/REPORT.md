# V1 Adaptive Cognition & Structured Feedback Report

**Repository:** `ManpreetS2/Minecraft-Ai-Civilization-windows-backup`  
**Base Commit:** `integration/v1-round20 @ 8d960757c755a25337fed054df55521b52d7ec25`  
**Previous QA Baseline Commit:** `qa/ai-cognition @ 235f1098c37d98c36dc45c3de6f1af3fe0a70c1d`  
**Active Working Branch:** `feat/v1-adaptive-cognition`  
**Tracking Issues:** #51, #181  
**Verification Date:** 2026-11-20  
**Offline Simulation Proof:** Zero live provider requests, zero paid inference tokens, zero Paper server launches.

---

## 1. Executive Summary

This report documents the implementation and verification of **V1 Adaptive Cognition** on top of the `integration/v1-round20` baseline.

Previously, citizens in the civilization runtime operated without feedback on the success or failure of their actions. When an environmental obstacle was encountered (such as harvesting wood in an area where trees were absent), the model continued to receive identical prompts lacking failure context. This forced citizens to either repeat the failing action or be overridden by deterministic planner backoff (`streak >= 3`) without cognitive autonomy.

With this implementation:
1. **Citizens are aware of their previous action outcomes:** `CognitionPrompt` and the canonical prompt serializer `formatPrompt` now include a minimal, bounded, and sanitized record of the citizen's previous action (`action`, `task`, `success`, `code`, `retryable`).
2. **Models adapt their goals based on verified failure:** Simulated models receiving `BLOCK_NOT_FOUND` dynamically adapt their goal from `gather_wood` to `explore`. The planner accepts the adaptive goal (`observeNearby`, `source: "llm"`, `modelProvenance: { kind: "accepted", goal: "explore" }`), and the citizen executes useful work.
3. **Strict Information Boundaries:** Action feedback is strictly citizen-scoped. No cross-citizen leakage occurs in 1v1 trials, and no cross-community leakage occurs in 2v2 trials. Untrusted world text, error stack traces, credentials, and model instruction injections are completely excluded.
4. **Safety & Authority Invariants Preserved:** Emergency survival reflexes (`eatFood`, `gatherFood`) continue to strictly override unsafe model decisions. Active community construction projects remain protected from unauthorized model cancellation.

---

## 2. Test Execution & Evidence (13/13 Passing)

All tests execute deterministically against the candidate baseline in offline simulation mode:

```bash
pnpm exec vitest run --config qa/ai-cognition/vitest.config.ts
```

### Test Results Summary

| Suite / File | Scenario | Status | Duration |
| :--- | :--- | :---: | :---: |
| `ai-driven-decisions.test.ts` | **Scenario A:** Hungry citizen with available food safely prioritizes survival | **PASS** | 2,633 ms |
| `ai-driven-decisions.test.ts` | **Scenario B:** Fed citizen without shelter routes supported model goals to planner | **PASS** | 1,702 ms |
| `ai-driven-decisions.test.ts` | **Scenario C:** Model initiates construction; active project preempts subsequent choices | **PASS** | 1,650 ms |
| `ai-driven-decisions.test.ts` | **Scenario D:** Citizen unable to complete goal lacks structured feedback on baseline | **PASS** | 1,690 ms |
| `ai-driven-decisions.test.ts` | **Scenario E:** Four citizens execute distinct model-chosen goals concurrently | **PASS** | 6,224 ms |
| `adaptive-cognition.test.ts` | **Phase 2 Core:** Citizen receives verified failure and adapts goal from `gather_wood` to `explore` | **PASS** | 1,957 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Successful action feedback is correctly rendered in subsequent prompt | **PASS** | 1,612 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Zero cross-citizen information leakage in 1v1 trial | **PASS** | 3,353 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Zero cross-community information leakage in 2v2 demo | **PASS** | 6,397 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Action history survives restart and accurately reports cancellations | **PASS** | 1,571 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Four citizens maintain distinct concurrent action histories | **PASS** | 6,473 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Survival reflexes continue to strictly override unsafe model decisions | **PASS** | 2,392 ms |
| `adaptive-cognition.test.ts` | **Phase 2:** Existing construction projects remain protected from unauthorized model cancellation | **PASS** | 1,665 ms |

**Total:** 13/13 tests passed (31.62 s total duration).

### Full Workspace Verification
- **Typecheck:** `pnpm run typecheck` across all 14 workspace projects: **0 errors** (all passed in 35.4 s).
- **Linter:** `pnpm run lint`: **0 errors, 0 warnings** (clean).
- **Security Test Suite:** `pnpm test:security`: **21 test files passed, 359 tests passed** (100% green).
- **Cognition Package Tests:** `pnpm vitest run packages/cognition`: **21 test files passed, 540 tests passed** (100% green).

---

## 3. Red-Before vs Green-After Verification

| Capability / Check | Before (Baseline `8d96075`) | After (`feat/v1-adaptive-cognition`) | Verification Test |
| :--- | :--- | :--- | :--- |
| **Action Outcome in Prompt** | `CognitionPrompt` had no fields for action outcomes; prompt serialized `Previous action: undefined` (omitted). | `CognitionPrompt.lastAction` and `lastOutcome` serialize e.g. `Previous action: mineBlock [gather_wood] (failed: BLOCK_NOT_FOUND, retryable)`. | `adaptive-cognition.test.ts` (Test 1, 2) |
| **Model Failure Adaptation** | Model continued selecting `gather_wood`; forced into deterministic planner backoff at streak >= 3 (`observeNearby`). | Model detects `BLOCK_NOT_FOUND` in prompt, adapts goal to `explore`, planner accepts proposal (`observeNearby`), citizen succeeds. | `adaptive-cognition.test.ts` (Test 1) |
| **Success Feedback** | No success record delivered to prompt. | Prompt explicitly reports `Previous action: observeNearby [explore] (succeeded)`. | `adaptive-cognition.test.ts` (Test 2) |
| **Cross-Citizen Boundary** | Untested for action feedback. | Verified in 1v1: citizen A failure `ATLAS_PRIVATE_FAIL` is not present in citizen B's prompt. | `adaptive-cognition.test.ts` (Test 3) |
| **Cross-Community Boundary** | Untested for action feedback. | Verified in 2v2: North citizen failure `NORTH_CONFIDENTIAL_FAIL` never leaks to South citizens. | `adaptive-cognition.test.ts` (Test 4) |
| **Durable Persistence Across Restart** | Untested across SQLite restarts. | Last action outcome and streak reload cleanly from SQLite meta keys (`last_outcome:<id>`); cancellation records `CANCELLED (not retryable)`. | `adaptive-cognition.test.ts` (Test 5) |
| **Concurrent Execution** | Untested for heterogeneous histories. | 4 concurrent citizens (failed, successful, fresh, cancelled) receive strictly their own sanitized histories. | `adaptive-cognition.test.ts` (Test 6) |
| **Reflex Safety Priority** | Verified on baseline. | Maintained: starvation reflex (`hunger <= 7`) forces `eatFood` (`source: "reflex"`), overriding model choice. | `adaptive-cognition.test.ts` (Test 7) |
| **Construction Integrity** | Verified on baseline. | Maintained: active community construction projects cannot be cancelled or preempted by model choice. | `adaptive-cognition.test.ts` (Test 8) |

---

## 4. Model-Goal-to-Action Evidence Matrix

| Model Proposed Goal | Prior Action Outcome | World State | Resolved Action | Plan Source | Provenance Annotation | Execution Outcome / Mechanism |
| :--- | :--- | :--- | :--- | :---: | :--- | :--- |
| `gather_wood` | None | Trees absent | `mineBlock` | `llm` | `accepted` (goal: `gather_wood`) | Fails with `BLOCK_NOT_FOUND`; records `lastOutcome` with `streak: 1`. |
| `explore` (adapted) | `mineBlock` (failed: `BLOCK_NOT_FOUND`) | Trees absent | `observeNearby` | `llm` | `accepted` (goal: `explore`) | Model adapted based on prompt feedback; planner accepts; action succeeds (`streak: 0`). |
| `gather_wood` | `observeNearby` (succeeded) | Trees absent | `mineBlock` | `llm` | `accepted` (goal: `gather_wood`) | Prompt displays `Previous action: observeNearby [explore] (succeeded)`. |
| `explore` | Any | Hunger 6, food in bag | `eatFood` | `reflex` | `undefined` (reflex early-exit) | Hunger <= 7 reflex unconditionally overrides model goal for survival. |
| `explore` | Any | Active community project | `obtainItem` / `buildStructure` | `planner` | `undefined` (project lock) | Active project state machine protects construction from model disruption. |
| `gather_wood` (spinning) | `mineBlock` (failed 3x) | Trees absent | `observeNearby` | `planner` | `backoff_fallback` (streak >= 3) | Repeated identical failure triggers bounded deterministic fallback. |

---

## 5. Architectural & Autonomy Limitations

### 1. Construction Priority Inversion
- **Behavior:** Once a community construction project is initiated (`status: "PROCURING"` or `"BUILDING"`), `planCitizen` in `planner.ts:257` unconditionally defers to the construction state machine.
- **Autonomy Limitation:** Even if a citizen receives failure feedback during material procurement (e.g. inability to find cobblestone), model goals proposing alternative settlement priorities or project pauses cannot bypass the project lock.
- **Proposed Future Contract:** Introduce a formal `project_action` schema permitting authorized project managers or contributors to submit a structured pivot (`pause_project`, `cancel_project`, or `change_spec`) through community consensus rather than ad-hoc goal overrides.

### 2. Reflex Early-Return vs Provenance Recording
- **Behavior:** Survival reflexes (`eatFood` when hunger <= 7 with food, `flee` when hostile is immediately adjacent) return early from `planTask` before `resolveModelProposal` is invoked.
- **Observation:** In these early-return reflex branches, `modelProvenance` is `undefined` rather than annotated with `{ kind: "displaced_by_safety" }`. Model proposal resolution is only annotated when the hostile check occurs at line 355 of `planner.ts`.

---

## 6. Codex Integration Instructions

To merge `feat/v1-adaptive-cognition` into `integration/v1-round20`:

1. **Production Code Changes:**
   - `packages/cognition/src/schema.ts`: Defines `LastActionFeedback` interface and adds `lastAction` and `lastOutcome` fields to `CognitionPrompt`.
   - `packages/cognition/src/index.ts`: Exports `type LastActionFeedback`.
   - `packages/cognition/src/ollama.ts`: Implements `sanitizePromptToken` and `formatLastAction`. Integrates `formatLastAction` into canonical `formatPrompt(prompt)` between inventory and settlement needs.
   - `packages/agent-core/src/manager.ts`: Injects `lastActionFeedback` from `citizen.lastOutcome` into `prompt.lastAction` and `prompt.lastOutcome`.
   - `apps/orchestrator/src/independent-offline-runtime.ts`: Adds `ScriptedReplyContext` with `promptText` to `args.script` in offline test harnesses (`createScriptedOpenAiFetch` and `createScriptedClaudeTransport`).

2. **Integration Git Command:**
   ```bash
   git checkout integration/v1-round20
   git merge feat/v1-adaptive-cognition --no-ff -m "feat(cognition): merge adaptive cognition and structured feedback"
   ```

3. **Verification Command:**
   ```bash
   pnpm run typecheck
   pnpm run lint
   pnpm exec vitest run --config qa/ai-cognition/vitest.config.ts
   ```
