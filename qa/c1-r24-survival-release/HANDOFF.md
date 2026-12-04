# Release completion handoff (Cursor → #51 / #181)

**Branch:** `agents/cursor-v1-survival-release-r24`  
**Base:** `integration/v1-round24` @ `42a0faff8df78bd3fd0477c7b6666b44e3c031b4`

## Windows-only acceptance (owner directive)

- **Required:** native Windows 11 / `windows-latest` CI + owner PC [`scripts/verify-windows-v1.ps1`](../../scripts/verify-windows-v1.ps1) (includes R24 survival + hunt gate).
- **Optional:** macOS dev runs (informational only).
- **Codex:** [docs/ci/WINDOWS_REQUIRED_CI_PROPOSAL.md](../../docs/ci/WINDOWS_REQUIRED_CI_PROPOSAL.md) + draft [`.github/workflows/windows-v1-required.yml`](../../.github/workflows/windows-v1-required.yml).

## Phase 1 — Independent QA integrity

- `qa/c1-r22-food` restored from `8c6e984` (**byte match** on `hunt22.test.ts`).
- **HUNT-8** passes unchanged with pre-attack refuse in skills.
- **HUNT-7** / **HUNT-PROD-*** remain historical reds (not `it.fails`).
- Additive contract: `qa/c1-r24-survival-release/test/hunt-r24-contract.test.ts`.

## Phase 2 — Hunt selection loops

- `BodyObservation.supportsAttributedHunt` (false on stock `MinecraftBody`).
- `LastOutcome.huntAttributionBlocked` persists across successful `observeNearby`.
- Planner skips animal hunt/gather when suppressed; 24-tick loop test in `hunt-capability-loop.test.ts`.
- **Codex:** wire `supportsAttributedHunt` from manager observations (field already on type + offline demo).

## Codex interface (narrow)

```ts
// packages/shared BodyObservation
supportsAttributedHunt?: boolean; // false = do not plan hunt_animal / animal-only gatherFood

// packages/skills SkillContext.body
collectHuntDrop?: (...) => Promise<number>; // required for attributed hunt execution
```

## Hunting scope

See [docs/HUNTING_V1_SCOPE.md](../../docs/HUNTING_V1_SCOPE.md) — options A (defer) / B (Paper attribution).

## Verify

```bash
pnpm exec vitest run --config qa/c1-r22-food/vitest.config.ts qa/c1-r22-food/test/hunt22.test.ts
pnpm exec vitest run --config qa/c1-r24-survival-release/vitest.config.ts
pnpm exec vitest run packages/agent-core/src/hunt-capability-loop.test.ts
pnpm test --maxWorkers=2
pnpm typecheck && pnpm lint && pnpm test:security
```

## Owner V1 adjudication (2026-12-03)

Production hunting **deferred** ([#51 comment](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/51#issuecomment-7401557890)).

| Probe | V1 gate |
|-------|---------|
| HUNT-8 | **Mandatory PASS** |
| HUNT-PROD-1/2 | **DEFERRED** — run unchanged; never scored PASS |
| HUNT-7 | Historical red (unchanged file) |

```bash
node qa/c1-r24-survival-release/scripts/v1-hunt-gate-report.mjs
```

See [V1_ACCEPTANCE_CONTRACT.md](./V1_ACCEPTANCE_CONTRACT.md) and [docs/HUNTING_V1_SCOPE.md](../../docs/HUNTING_V1_SCOPE.md).