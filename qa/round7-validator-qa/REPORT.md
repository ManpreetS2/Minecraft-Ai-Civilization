# QA Round 7, Mission 3 — validator and integration security review (#163, #174, post-#173 successor)

QA-only. Windows 11, Node 22.17.1, offline; no Paper, paid calls, keys, merges or acceptance change. Each source was frozen at its exact head, installed from its lockfile, and tested from `qa-indep/` overlays; real offline 1v1/2v2 artifacts were generated from each clean tree **before** any overlay.

| Item | Exact source | Verdict |
| --- | --- | --- |
| #163 direct hash-verifier containment | `11dfd16fdf459d75b849328be17fbc7a829e8141` (descendant of independently approved #150 `e31bcb4ec055bace24e29bb4d0346bc932057930`) | **PASS FOR PROVISIONAL OFFLINE INTEGRATION** |
| #174 exact-head evidence ledger (frozen #168 `146bdf44f40aed864b98bdbe38b501a8992d0d69`) | `130285f660a721af173642068936ce567dcda92f` | **Ledger verified accurate**; the tested runtime is not approved by it. #174's head has since moved to `f8b0eebf2…` (not reviewed) |
| Post-#173 successor runtime (#180, frozen by #182) | `432ceecafbb4c99928c3a7ea52a55478958750cc` | Chest QA verdicts of Missions 1–2 apply unchanged (chest sources byte-identical to #173); **#163 is not in it** |

## #163 against #150

The change is one file, `hash-chain-verifier.ts` (+13/−7): a non-object root returns an invalid audit instead of throwing; the serialization is wrapped; diagnostics stopped coercing attacker values with `String()`; the chain's running hash is the computed one.

* **My original suites, unchanged, give identical results on #150 and #163** (so nothing regressed and nothing was newly accepted): QA94 27/27, QA94 defects 7/7, QA86 71/71 and defects 7/7, QA75 40/51, QA67 106/150 (the originals' intentional `it.fails` structure; identical to #150), QA94FC 40/41 (the one red is the FC-3 `JSON.stringify` stack limit of the QA helper on this Windows/Node build, already analysed in QA PR #167), provenance controls 24/26 and defects 2/9 pass, `repair-reviews` 11/11 (text-built deep-metadata test passes).
* **The author's portable hostile-data controls: 13/13 on #163.**
* **New independent hash-verifier suite** (`qa/round7-validator-qa`, 40 tests; `old-verifier.ts` is a byte copy of #150's file so both run in one process): hostile roots (`null`, `[]`, primitives, malformed text, `__proto__`/`constructor` keys, BOM/NUL, lone surrogate, `hash`/`seq` as objects with a `toString` key, `seq` as `1e999`/`-0`), a hostile row in the middle of a valid chain, raw-text depth 1 000 / 2 500 / 10 000 / 100 000 / 1 000 000, 200 000 keys in one row, a 20 000-row chain in bounded time, 500 random binary/base64 garbage lines, and a **3 000-case differential fuzz** against #150. **Red on #150 (10 failures: `TypeError` on `null` and on `toString`-keyed fields, `RangeError` from depth 2 500) and green 40/40 on #163.** The fuzz found no new acceptance, no false rejection of a chain #150 accepted, and no throw.
* **No authenticity escalation:** the audit has no signer/attestation/authenticity field; a fully re-sealed chain is valid in both (hash chains are unkeyed), unchanged from #150.
* Signed-field binding and bounded metadata are in `validator.ts`/`recorder-adapter.ts`, which #163 does not touch; the unchanged QA94/QA86/QA94FC results above cover them.

**QA163-L1 (Low, pre-existing, not fixed):** a *string* `hash` is still echoed verbatim into the diagnostic: a 1 MB recorded hash yields a ~1 MB error string (`defects/echo-bound.test.ts`, red on #150 and #163). #163 only stopped echoing non-strings. Bound or truncate the echo.

Practical reach: the only production caller of the exported `verifyHashChain` is `validator.ts`, which already contained the failure at the top level (#150's `VALIDATOR_INTERNAL_ERROR`, which hid the specific resource diagnostic). #163 therefore matters for direct callers of the exported function and for diagnostics quality.

## #174's exact-head ledger

I verified the ledger mechanically instead of trusting its prose: for all **40** commands in `LEDGER.json` and `RERUNS.json`, the SHA-256 of the committed log blob equals the recorded hash and the pass/fail counts parsed from the raw log equal the recorded counts (**0 problems**). A caveat for Windows readers: with `core.autocrlf` the working-tree bytes differ and every hash mismatches; hash the Git blobs (`git show HEAD:path`), not the checked-out files. The tested source `146bdf44…` exists and is #168's head.

Classification of what the ledger shows, with my independent confirmation:

| Category | What | Independent check |
| --- | --- | --- |
| **Historical failing assertions** | QA103 five wrapper/duplicate selectors (15/20 on rerun), QA78 bread-zero, provenance defects 7 red | Same on my runs; adjudicated in Mission 2 |
| **Timing-related interrupted runs** | One QA103 case, five QA120 cases, one P0 case failed on "multi-minute/multi-hour scheduling gaps"; reruns: QA103 15/20, QA120 81/81, P0 49/49 | I reproduce QA120 81/81 and P0 49/49 on my host; the host-suspension cause is **their** hypothesis and I could not verify it, but the reruns are on unchanged source and the original failed logs are preserved |
| **Genuine production regressions** | None claimed. #168 inherits #163, then unreviewed; it is now reviewed (PASS) | No regression found at #163 |
| **New Round 7 contract failures** | Withdrawal 7 failed/2 passed, receipt contract 10 failed on #168 (unresolved-after-wait suppression, field parity, correlation) | **Resolved by #172/#173** as shown in the Mission 1 report; not resolved on #168 itself |
| **Unimplemented provenance controls** | Provenance defects 2 pass / 7 fail; default 24 pass / 2 fail | Identical on my runs of #150, #163 and #180. The "2 failing" default tests and the 2 "passing" defect tests are the same two G8 scenarios: they are rejected only because an unknown `join` row kind is downgraded, **not** because UUID mapping is enforced (hollow G8, as the ledger says). The other seven defenses remain unimplemented |

## Post-#173 successor, independently tested at its exact source (#180 `432ceeca…`, runtime of #179 `5bf64334…` + interface tests)

Chest sources identical to #173; validator source identical to #150 except `v1-bridge.ts` (the #120 identity glue). Overlays run from clean artifacts generated on that tree:

| Suite | Result on #180 |
| --- | --- |
| QA154-M1 reproduction + parity (#167 originals) | 4/4 pass (the 7 `echo-denylist` reds are the disclosed Low unknown-name echo policy) |
| Round 7 chest matrix (Mission 1) | 29/40; the 11 reds are exactly QA173-M1 (10) and QA173-M2 (1), identical to #173 |
| Strict adjudicated replacements (Mission 2) | 9/9; Codex's round6-contract 6/6 |
| QA103 / QA78 originals | 13/20 and 47/51: the documented selector/tripwire/bread-zero/result-clause reds plus the Windows timer test |
| QA94 27/27, defects 7/7; QA86 71/71, defects 7/7; QA75 40/51; QA67 106/150; QA94FC 40/41; provenance 24/26 and defects 2/9 | Identical to #150/#163 |
| P0 knowledge isolation | 49/49 |
| CI identity and validator glue (QA PR #137) | 67/67 |
| Direct hash-verifier suite (Mission 3) | **10 red, 30 pass**, as on #150: **#163 is not in the successor**, so the exported-verifier throws remain there (only reachable by direct callers) |
| Lease and event ownership (QA PR #142) | 31/31 |

So the successor inherits the chest verdict (CHANGES REQUIRED for QA173-M1/M2, M1 itself fixed) and does not contain the #163 containment.

## Unresolved gaps

* QA163-L1 (Low) unbounded string-hash echo.
* The two hollow G8 results and seven unimplemented provenance defenses remain (no server witness, session registry, world binding, model-receipt join, seal/checkpoints; see QA PR #139).
* `echo-denylist` unknown-name echo (Low, disclosed since Round 5).
* #174's moved head and the Round 8 PRs (#177–#182) were not reviewed beyond testing the #180 source.

Reproduce: `qa/round7-validator-qa` (`pnpm exec vitest run -c qa-indep/round7-validator-qa/vitest.config.ts`, defects with `vitest.defects.config.ts`) after copying #150's `hash-chain-verifier.ts` to `test/old-verifier.ts` (already included).
