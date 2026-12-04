# Acceptance criteria for the next food-ownership candidate (supersedes the R21 list where stated)

Run `bash qa/c1-r22-food/run-acceptance.sh <sha>` (checks the byte manifest of every historical test file, then runs the four suites). Do not edit any file under `qa/c1-r17-food`, `qa/c1-r18-food`, `qa/c1-r21-food`, `qa/c1-r22-food`.

## Must pass
1. **R21 acceptance 33/33** (needs the backoff fix: BO-3, BO-4).
2. **R22 acceptance 23/23**: HUNT-1…HUNT-8, B4-SUB, W22-1…W22-9 (informational W22-9 only prints), BO22-1…BO22-3, HUNT-PROD-1/2.
   - HUNT-PROD-1/2 may be waived **only** by a written owner adjudication that hunting is out of V1 scope; HUNT-8 (no attack on a body that cannot collect) is required in either case.
3. **Historical reds, expected and accepted as classified in `REPORT.md`:** R17 B4 (control line) and D1 (invalid fixture); R18 H3, K1 (invalid fixture / pre-provenance), O-a (contract change). Any *new* red among the R17/R18 tests is a regression. R18 K4 must turn green once item 1 is fixed (its record model remains stale, but the real property is covered by BO-3/BO-4/BO22-2); report it either way.
4. **Workspace:** `pnpm test --maxWorkers=2`, `pnpm test:security`, `pnpm typecheck`, eslint on touched files: exit 0.
5. Codex's own `food-ownership.test.ts` and `v1-offline-demo.test.ts` stay green.

## Reporting
Exact SHA; counts for the four suites; any preserved red with its class; whether production bodies provide `collectHuntDrop`; whether a furnace asset can be registered by production code.
