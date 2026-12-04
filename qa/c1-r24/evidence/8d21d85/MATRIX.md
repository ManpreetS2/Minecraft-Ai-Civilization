# Acceptance matrix

Candidate `8d21d85be3878526ea72487a53697ededc8ef4e8`  QA `f67e8ddc72a70ab960fee63295fb780a904d7cf1`

**Verdict: CHANGES REQUIRED** (host darwin; offline, simulated bodies; not live acceptance)

| suite | passed/ran | required total | origin |
|---|---|---|---|
| r17 | 19/23 | 23 | original food review |
| r18 | 17/21 | 21 | round 18 probes |
| r21 | 33/33 | 33 | round 21 acceptance |
| r22 | 20/23 | 23 | round 22 acceptance |
| r24 | 29/30 | 30 | round 24 cross-feature, hunting and cooking acceptance |

## Commands

| step | exit | kind | command |
|---|---|---|---|
| install | 0 | env | pnpm install --frozen-lockfile |
| native-sqlite | 0 | env | <home>/.local/share/fnm/node-versions/v22.12.0/installation/bin/node -e const D=require('better-sqlite3'); new D(':memory:').close() |
| typecheck | 0 | gate | pnpm typecheck |
| lint | 0 | gate | pnpm lint |
| test | 0 | gate | pnpm test --maxWorkers=2 |
| test-security | 0 | gate | pnpm test:security |
| action-audit | 1 | gate | pnpm exec vitest run --config qa/action-audit/vitest.config.ts |
| r17 | 1 | suite | pnpm exec vitest run --config qa/c1-r17-food/vitest.config.ts --reporter=default --reporter=json --outputFile.json=<scratch>/r24/out-8d21d85/r17.json |
| r18 | 1 | suite | pnpm exec vitest run --config qa/c1-r18-food/vitest.config.ts --reporter=default --reporter=json --outputFile.json=<scratch>/r24/out-8d21d85/r18.json |
| r21 | 0 | suite | pnpm exec vitest run --config qa/c1-r21-food/vitest.config.ts --reporter=default --reporter=json --outputFile.json=<scratch>/r24/out-8d21d85/r21.json |
| r22 | 1 | suite | pnpm exec vitest run --config qa/c1-r22-food/vitest.config.ts --reporter=default --reporter=json --outputFile.json=<scratch>/r24/out-8d21d85/r22.json |
| r24 | 1 | suite | pnpm exec vitest run --config qa/c1-r24/vitest.config.ts --reporter=default --reporter=json --outputFile.json=<scratch>/r24/out-8d21d85/r24.json |

## Adjudicated or waived reds

| test | disposition | class | modern evidence |
|---|---|---|---|
| r17 A3 | accepted historical red | intentionally changed contract (fixture body cannot attribute drops, so a safe candidate refuses before attacking) | r24:H24-7, r24:H24-3, r22:HUNT-8 |
| r17 B4 | accepted historical red | intentionally changed contract (the control line) | r22:HUNT-2, r22:B4-SUB |
| r17 C1 | accepted historical red | intentionally changed contract (same fixture: refusal precedes the abort) | r24:H24-8 |
| r17 D1 | accepted historical red | invalid fixture (output appears while the input is never consumed) | r22:W22-1, r21:REACH-D1e |
| r18 O-a | accepted historical red | intentionally changed contract (pre-existing output is refused) | r21:OWN-3a, r22:W22-5 |
| r18 H3 | accepted historical red | intentionally changed contract (fixture drop carries no provenance) | r22:HUNT-1, r22:HUNT-3, r24:H24-5 |
| r18 K1 | accepted historical red | invalid fixture (same inconsistent furnace as D1) | r21:REACH-L1, r21:REACH-C1, r21:REACH-C2, r22:W22-2 |
| r18 K4 | accepted historical red | invalid fixture for the current record format (hand-built outcomes discard the persisted failure memory) | r21:BO-2, r21:BO-3, r21:BO-4, r22:BO22-2, r24:CK-2, r24:CK-3 |
| r22 HUNT-7 | accepted historical red | invalid assertion in this reviewer's own suite (requires one attack from the same setup in which HUNT-8 requires zero) | r22:HUNT-8, r24:H24-1, r24:H24-2, r24:H24-3 |
| r22 HUNT-PROD-1 | DEFERRED / NOT IMPLEMENTED (excluded from the V1 gate, not a pass) | owner scope adjudication sha256 728b3e3a1ed2544e3b9bda0966271822a276112e481334a5b6e0b339b5541b8d | HUNT-8 stays required |
| r22 HUNT-PROD-2 | DEFERRED / NOT IMPLEMENTED (excluded from the V1 gate, not a pass) | owner scope adjudication sha256 728b3e3a1ed2544e3b9bda0966271822a276112e481334a5b6e0b339b5541b8d | HUNT-8 stays required |

## Release blockers (2)

- r24 XS-4 an owned shelter that keeps failing does not permanently override the citizen's model-chosen alternative: required assertion failed
- gate action-audit exit 1: pnpm exec vitest run --config qa/action-audit/vitest.config.ts
