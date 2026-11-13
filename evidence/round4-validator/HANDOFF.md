# Round 4 validator implementation — NOT ACCEPTED

Baseline: PR #94 da0e1ff9e7e84647467ac335a7ded698f5f8fdc3. QA source: PR #113 5f57bb15a0744c0b4caf6eca96f64726e2a8d3fc.

QA94FC: red 26 failed / 15 passed; green 41/41. Windows default fork worker overflows inside QA JSON.stringify clone on the 5000-deep case before production is called. Unchanged tests run with --pool=threads --poolOptions.threads.singleThread.

Known-field projection derives from the single strict schema; raw known rows are validated/quarantined before semantic use. Authenticated metadata is inert and bounded (32 keys, 4096 bytes, depth 8), reported with counts. Metadata supplied by library callers is still compared canonically. Unknown kinds retain authenticated bytes but cannot contribute semantic evidence. Malformed kinds fail closed. Whole-validator exception containment returns an ERROR and offline mode.

Acceptance blockers (assertions unchanged): QA94 22/27 and QA86 68/78. Rich signed controls contain action=deposit, which the schema rejects; accepting it would bypass the requested strict schema or expand the validator's unsupported-action contract. QA94's 1338-mutation fuzz still detects every unexpected mutation. QA67 149/150: original assertion forbids reporting the unknown key isGenuineModel, while QA94FC explicitly requires unknown keys be named. QA75 51/51. These requirements cannot all be met unchanged; no acceptance is claimed.

Own validator suite 167/167 (includes exact serialized 4096-byte boundary). Workspace 2262 passed / 2 skipped; V1 100/100. All three typechecks, lint, build passed. Initial workspace/V1 failures were missing better-sqlite3 native binding after ignore-scripts installation; installed prebuild and reran. Imported QA helper any annotations changed to unknown with a narrow inventory cast solely for lint; assertions untouched.

Artifacts used for reproduction: separately generated clean exact-baseline scenario-2/4 in C:/Users/sh1ft/codex-round4-base/artifacts/v1. Offline only, NOT_PROVEN, no real Paper or API calls. Evidence logs may include synthetic QA controls classified real_minecraft by synthetic signatures; these are not real-world proof.

No protected branch merge, acceptance ledger change, world write or paid inference. Independent review and resolution of contradictory old controls required before integration eligibility.
