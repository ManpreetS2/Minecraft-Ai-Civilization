# Retiring the 7 obsolete #87 tests (owner decision)

The seven tests listed in README.md encoded vulnerabilities that #98 removed. I did not edit or delete them (originals preserved). To keep the suite green the owner can delete exactly these and rely on the 36 regression assertions plus `test/superseded-expectations.test.ts`:

| Old test (file: line at #98) | Replacement |
|---|---|
| routing-auth-network.test.ts:125 OpenAI no key-format check (JWT sent) | none; the live gap it hid is now D1 in `verify-pr98.test.ts` (red). Delete only after D1 is fixed. |
| routing-auth-network.test.ts:147 OpenAI not consulted by gate | S1/S2 |
| routing-auth-network.test.ts:161 revoke stops Claude not GPT | S3/S4 |
| routing-auth-network.test.ts:171 `it.fails` GAP-MED | S3/S4 |
| accounting-retry-fallback.test.ts:319 `it.fails` FALLBACK-ATTRIBUTION-1 | S5/S6 |
| accounting-retry-fallback.test.ts:328 labelled-paid characterization | S5/S6 |
| lifecycle-and-restart.test.ts:214 different run id resets spend | S7 |

Keep `routing-auth-network.test.ts:139` `it.fails` GAP-LOW until D1 is fixed; then convert it to an ordinary assertion.
