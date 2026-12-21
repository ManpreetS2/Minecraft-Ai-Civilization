# Gate A smoke-test driver

Controlled fixture for the house-building smoke test (shelter, 46 blocks) on a **throwaway local Paper server**.
It issues the goals itself (observe, gather wood, craft a crafting table, build the shelter), so it is **not**
evidence of autonomous decisions. It starts and stops its own Paper process; `AUTO_START_PAPER` is untouched.

## Rules

- Only run it when a run is authorized (issue #81). One run per authorization, local `127.0.0.1` only, nothing paid.
- Delete the world and the server copy afterwards. Never commit the output, the world, `smoke.sqlite` or logs.
- The fixture is kept as `gate-a-fixture.ts.txt` so lint, typecheck and CI ignore it. The script copies it to
  `apps/orchestrator/src/zz-gate-a-fixture.tmp.ts` for the run and removes it again when it ends.

## Run (Windows Git Bash, macOS or Linux)

```bash
pnpm install --frozen-lockfile
scripts/smoke/run-smoke.sh /path/to/paper.jar 25621 /tmp/smoke5   # Paper 1.21.11; Java 21 on PATH
```

It takes about 6 minutes when it stalls and up to 35 minutes when it builds. Then read
`$WORK/fixture-events.jsonl`: `step` rows (one per action), `result` (built or not) and `verify_blocks`
(blocks matching the blueprint). The `[diag terrain|path|craft ...]` lines are in `fixture-stdout.log`.

## Known quirks

- The setup step runs `locate biome minecraft:forest` then `spreadplayers ... Atlas Bravo`. On Paper 1.21.11 the
  `spreadplayers` call was rejected ("Incorrect argument") in smoke test 5, so the citizens stayed at spawn.
- Run only one copy at a time; a second copy collides on `data/locks/atlas.lock` (`DUPLICATE_BODY`).
