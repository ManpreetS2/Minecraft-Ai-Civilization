# Provider Integration Readiness Package for Codex (Mission 4)

> [!IMPORTANT]
> **GATE REQUIREMENT: MANDATORY CLAUDE 1 AUDIT**  
> As of commit `ad909fa`, Claude 1 has **not** yet published their independent review of frozen PR #98 (`2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99`).  
> **Claude 1's independent audit and approval is an absolute requirement before merging PR #98 into any staging branch.** Do not bypass this gate.

---

## 1. Executive Summary & Purpose

This package provides **Codex** with a structured, verified integration handoff of the GPT/Claude provider infrastructure. It specifies the exact commits, configuration, compatibility audit across active PRs, post-integration verification commands, and a strict classification of approved versus provisional components in alignment with the authoritative **Minecraft AI Civilization Charter** (`project.md`).

---

## 2. Component Classification Matrix

| Component | Branch / PR | Head SHA | Status | Audit Authority | Notes |
|:---|:---|:---|:---:|:---:|:---|
| **Evidence Validator** | `fix/evidence-validator-complete-journal-binding` (PR #94) | `da0e1ff9e7e84647467ac335a7ded698f5f8fdc3` | **APPROVED (Offline Only)** | Claude 2 (PR #101) | Canonical offline evidence validator. Do NOT duplicate or merge PR #100. |
| **Provider Safety Baseline** | `fix/gate-a-provider-safety` (PR #98) | `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99` | **FROZEN / PROVISIONAL** | Pending Claude 1 Review | Implements RR-1 to RR-5, unified `PaidRequestGate`, session continuity, and Luna pricing. |
| **Provider Hardening & Trial Plan** | `fix/gate-a-provider-hardening` (PR #106) | `e5c10c24c25f4bf390f70db2bdf1be710a300d89` | **PROVISIONAL** | Gemini High | 11 hardening edge-case tests, charter sequence realignment, and verification matrix. |
| **Offline Preflight CLI** | `fix/gate-a-offline-preflight` (PR #114) | `d7659074b88d8b9ba5791c6e1ff6aa628d05260d` | **PROVISIONAL** | Gemini High | Fail-closed preflight checker (`pnpm provider:preflight`) with exit codes 0/1/2. |
| **Offline Rehearsal Suite** | `fix/gate-a-offline-rehearsal` (PR #117) | `ad909fa8fc030588667a4a9ea267e727e4d8fb84` | **PROVISIONAL** | Gemini High | 9-phase 2-citizen offline rehearsal runner and machine-readable receipts. |
| **Validator Redundancy** | `fix/evidence-validator-residual-repairs` (PR #100) | `80306c55889133376e252ad0ac819cbe85ce798c` | **REDUNDANT (Unmerged)** | Gemini High | Kept draft and unmerged; 0 production diff to PR #94. |

---

## 3. Exact Provider Implementation Commits Required

To integrate the complete provider readiness stack, cherry-pick or merge the following commit lineage in order:

1. **Base Provider Safety Implementation (PR #98)**:
   - `2b7f1e1dc4eb4f1b250f15b766f9da0b87d53f99` — `fix(cognition): gate-a provider safety, emergency stop, and model accounting`
2. **Provider Hardening & Charter Alignment (PR #106)**:
   - `ced132b` — `test(qa): add provider safety hardening and edge-case regressions`
   - `9a35dd0` — `docs: add operational readiness plan for controlled GPT/Claude technical trial`
   - `e5c10c2` — `docs: align technical trial plan with project charter and implementation matrix`
3. **Fail-Closed Offline Preflight Check (PR #114)**:
   - `d765907` — `feat(cognition): add fail-closed offline provider readiness preflight check and CLI`
4. **Two-Citizen Offline Rehearsal Suite (PR #117)**:
   - `ad909fa` — `feat(cognition): two-citizen offline rehearsal suite, CLI, and machine-readable receipts`

---

## 4. Multi-PR Compatibility Audit

### A. PR #84 (`integration/v1-staging-with-pr80`)
- **Status**: Compatible.
- **Audit**: PR #84 combined earlier action cancellation fixes and initial provider scaffolding. PR #98 builds upon and refines that cognition infrastructure without touching the action cancellation code in `packages/agent-core/src/skills/`.

### B. PR #88 (`fix/chest-transfer-abandonment`)
- **Status**: Fully Compatible (No Conflicts).
- **Audit**: PR #88 modifies chest interaction and item withdrawal cancellation in `packages/agent-core/src/skills/chest.ts`. PR #98 modifies cognition routing in `packages/cognition/src/routing/` and `openai-responses.ts`. Their codebases are strictly orthogonal.

### C. PR #94 (`fix/evidence-validator-complete-journal-binding`)
- **Status**: Fully Compatible (No Overlap).
- **Audit**: PR #94 is contained strictly inside `experiments/evidence-validator/` and `tools/tsconfig.json`. PR #98 does not touch `experiments/evidence-validator/`. The validator operates on completed signed journals post-run, while PR #98 governs runtime request dispatch.

### D. Paper Smoke Implementation (PR #97 / PR #105 / PR #111 / PR #115)
- **Status**: Structurally Compatible with Enforced Charter Isolation.
- **Audit**: Paper smoke validates **Step 1** of the charter (solo Atlas Minecraft bot connecting to a local Paper server with local/heuristic decision making). Provider technical trial is **Step 2** of the charter. The two share the `AgentManager` and `MinecraftBody` contracts, but Step 1 runs with `LLM_PROVIDER=none` or local heuristic, never touching paid endpoints or requiring `PaidRequestApproval`.

---

## 5. Potential Integration Conflicts & Resolution Guide

### 1. Decision Attribution in `LLMDecisionMade` Events
- **Contract**: When a citizen uses local heuristic fallback, `LLMDecisionMade.payload.provider` is `'heuristic'`. When primary models decide, the provider is `'openai-responses'` or `'anthropic-messages'`.
- **Resolution**: Do NOT assume `payload.provider` always matches the assigned cloud provider name. Event consumers must handle `'heuristic'`.

### 2. Mandatory `PaidRequestGate` in `CitizenProviderRegistry`
- **Contract**: The registry constructor now requires `gate: PaidRequestGate`.
- **Resolution**: For offline testing, pass `PaidRequestGate.denyAll()` or use `PaidRequestGate.fromApproval(...)`. If the gate is absent or unapproved, all cloud admissions immediately fail closed.

### 3. Session Store Lifetime & Multi-Run Accounting
- **Contract**: `CitizenProviderRegistry` loads and flushes cumulative accounting to `CitizenSessionStore`.
- **Resolution**: Do NOT recreate new session files per tick or per run if continuity is desired. Point `sessionStore` to a stable JSON path (`createJsonFileCitizenSessionStore`) to prevent budget resets across agent restarts.

### 4. Explicit Model Identity & Reasoning Effort
- **Contract**: `gpt-6-luna` requires explicit `effort: 'low' | 'medium' | 'high'`, Structured Outputs (`json_schema`), and strict model identity verification on settled replies. Swapped model aliases fail closed.
- **Resolution**: Ensure Luna configurations specify `effort` and do not pass `temperature`.

---

## 6. Required Configuration, Fixtures, and Mocks

### A. Environment Variables
```bash
# Authorization Gate (matches approval.runId; unset = fail-closed)
CIV_APPROVE_PAID_RUN="trial-run-id"

# Separate Credentials (never shared across citizens)
KEY_GPT_A="sk-proj-..."
KEY_CLAUDE_A="sk-ant-api03-..."
```

### B. Offline Simulation Fixtures
When running integration tests offline, use the verified simulated harnesses:
- `GateAOfflineHarness` in `experiments/gate-a-provider-readiness/src/provider-harness.ts`
- `SimulatedOpenAiTransport` & `SimulatedClaudeTransport` in `experiments/gate-a-provider-readiness/src/simulated-transports.ts`
- `openaiWire()` and `claudeWire()` wire format helpers

---

## 7. Post-Integration Verification Commands for Codex

After integrating the commits into the target branch, Codex should execute this exact test sequence to verify monorepo health:

```bash
# 1. Complete workspace typecheck (all 14 projects)
pnpm typecheck

# 2. Workspace linting
pnpm lint

# 3. Workspace build
pnpm build

# 4. Live-Readiness Regression suite (36 RR assertions) & Hardening suite (11 assertions)
pnpm exec vitest run --config qa/gate-a-provider/vitest.config.ts \
  qa/gate-a-provider/test/live-readiness-regressions.test.ts \
  qa/gate-a-provider/test/provider-safety-hardening.test.ts

# 5. Core Cognition & Preflight test suite (36 tests)
pnpm exec vitest run packages/cognition/src/routing/preflight.test.ts

# 6. Two-Citizen Offline Rehearsal Vitest suite (9 tests)
pnpm exec vitest run --config experiments/gate-a-provider-readiness/vitest.config.ts \
  experiments/gate-a-provider-readiness/test/two-citizen-offline-rehearsal.test.ts

# 7. Fail-closed Preflight CLI checks
pnpm provider:preflight             # MUST exit with code 1 (NOT_APPROVED)
pnpm provider:preflight --fake-live # MUST exit with code 0 (READY)

# 8. Two-Citizen Offline Rehearsal CLI run
pnpm provider:rehearsal             # MUST exit with code 0 (9/9 phases PASS)
```
