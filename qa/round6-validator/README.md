# Portable validator follow-up (QA only)

Frozen implementation #150 e31bcb4ec055bace24e29bb4d0346bc932057930 is unchanged. The production-code diff is empty.

QA94FC recursively serializes a 5000-level object in its fixture helper. On this host the default fork overflows before validation. The separate portable.test.ts constructs the exact authenticated raw byte shape iteratively, hashes those bytes, then invokes the real adapter and validator on the default stack. It preserves the 10000-key/5000-depth challenge, adds depths through 100000, requires explicit resource-limit rejection of the correctly hashed raw bytes, and retains the original 3-second bound. The hash verifier may also reject over-depth serialization; these inputs already exceed the metadata depth limit and must not be accepted. Byte-chain validity is not server authenticity; all inputs are synthetic offline controls.

Run pnpm exec vitest run -c qa/round6-validator/vitest.config.ts with ordinary Node stack settings. Original QA94FC and the five historical QA families remain untouched. To rerun its fixture unchanged, give the actual Vitest fork execArgv ["--stack-size=8192"] as disclosed in #150; this does not strengthen runtime evidence. The new test is a proposed portable companion, not unilateral replacement of independent QA.

No runtime defect has been established by the fixture overflow. No accepted Paper evidence or integration permission is created. Claude 2 exact-source QA is still required. Model/authority-looking extra metadata is inert; legitimate deposit/withdraw, complete known-field binding and malformed authenticated rows remain covered by the unchanged QA94/86/67/75/94FC suites. Offline scenario output must remain offline_simulated / NOT_PROVEN.
