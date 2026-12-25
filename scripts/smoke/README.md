# Gate A smoke-test driver

Controlled fixture for the house-building smoke test (shelter, 46 cells) on a **throwaway local Paper server**.
It issues the goals itself (gather wood, build the shelter, and so on), so it is **not** evidence of autonomous
decisions. Each goal then goes through the solo demo's own planner and executor. It starts and stops its own Paper
process; `AUTO_START_PAPER` is untouched.

After the build it runs steps 3 to 7 of `docs/SMOKE-7-PLAN.md` (crafting side by side, food, sleep, one zombie, one death
and respawn). Read the `smoke_step` rows. Console commands set those steps up; the plan lists them.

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

It takes about 6 minutes when it stalls and up to 45 minutes when it builds. Then read
`$WORK/fixture-events.jsonl`: `step` rows (one per action), `result` (built or not) and `verify_blocks`
(the cells of the shelter in Atlas's own project, and which builder made it). The `[diag terrain|path|craft ...]` lines are in `fixture-stdout.log`.

For a one-page summary (result of every step, unplanned deaths, blocks placed, evidence for #114 and #115, failures grouped by reason, time in each step):

```bash
npx tsx apps/orchestrator/src/smoke-report.ts "$WORK/fixture-events.jsonl"
```

## Known quirks

- The setup step runs `locate biome minecraft:forest` then `spreadplayers <x> <z> 3 8 false @a`. The last argument is
  a single selector: smoke test 5 passed two names and the server rejected it ("Incorrect argument"). Every setup
  command is logged as `setup_command`; a rejected or unconfirmed one also prints `!!! SETUP COMMAND ...` and a
  `SETUP_FAILED` row, and the run continues at spawn. The corrected command has not been run on a server yet.
- Without a torch in hand none is planned: a full build verifies as `match` 46 of 46, where the 46th cell is the upper
  half of the door. `builder` must say `scoped`; `legacy` means the run did not test what the demos use.
- Run only one copy at a time; a second copy collides on `data/locks/atlas.body.lock` (`DUPLICATE_BODY`).
