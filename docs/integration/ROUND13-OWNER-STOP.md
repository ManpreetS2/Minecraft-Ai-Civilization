# Round 13 owner-stop integration (provisional)

The composition root may create `ownerControlledRouter` with its existing provider options and one shared `PaidRequestGate`, then pass the returned hooks to AgentManager. Config SIM_RUN_ID, registry runId and approved gate runId must agree. A denyAll gate may be injected but never authorizes dispatch. Credentials and owner approval creation remain outside the manager.

Manager stop and stopCitizen revoke that shared gate before cancellation/drain. A shared gate means stopping one citizen closes paid dispatch for all citizens in the run. Gate abort invalidates all pending decision epochs. Subsequent ticks and late replies are refused. Existing runtime-generated correlation and physical receipt code remain intact; no usage is settled or refunded by manager code.

Durable revoke/session accounting is still owned by provider #171. This manager wiring does not implement or claim persistent revocation. Reusing a fresh gate after restart is unsafe until that provider defect is repaired and independently reviewed. No provider source beyond248d977 is approved here; no promotion to integration/windows-v1. A composition helper is available, not silently enabled in a live launcher. Stop-gate persistence failure handling must be verified against the corrected provider API before release.

Chest timeout reproduction: under measured load52 on10 logical CPUs, fresh child imports took6.7s, SQLite open67–158ms and CAS write9–53ms; exactly one writer won. Original focused test timed out five times at5s. Its assertions are preserved. Subprocess integration allowance30s, child lifetime20s, and kill/close cleanup bound children before deleting the database. This is a fixture lifecycle/deadline repair, not a change to CAS semantics.

Earlier independent command exit143 establishes termination consistent with SIGTERM (128+15). Its sender is absent from retained logs; no evidence establishes OOM or external timeout as the origin. Incomplete suites are run separately and Windows-only tests are reported skipped on Mac.
