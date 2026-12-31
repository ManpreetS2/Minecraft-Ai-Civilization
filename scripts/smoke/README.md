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
- Both scripts turn off Paper's update check and its bStats statistics (`local-only.sh`). Not covered: Paper fetching
  Mojang's own server jar the first time a new `paper.jar` starts, and the game's own look-ups at Mojang.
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

# Demo rehearsal on a real server

`run-demo-rehearsal.sh` runs the demo itself (`runDemo`: manager, planner, memory, run record, report, stop and resume)
with real bodies on a throwaway Paper server. Fixed choices stand in for the models: they show that the path works, never
what a model would do. Nothing is sent to a provider and no key is read. The rules above hold here too.

```bash
scripts/smoke/run-demo-rehearsal.sh solo /path/to/paper.jar   # one citizen, 12 minutes with dusk and a restart
scripts/smoke/run-demo-rehearsal.sh duel /path/to/paper.jar   # two citizens in two groups
```

- Citizens are placed as in `docs/DEMO-RUNBOOK.md`, but close together. Later console help is written to the run as a note.
- 10 seconds between decisions where the demo has 60 (`DEMO_REHEARSAL_COOLDOWN`). Other settings are in the script.
- Output in `data/demo-rehearsal/`, never commit it: `summary.json` (every choice and how it ended, stops, leaks, the
  server's own statistics), `report.txt` (the run report), `facts.jsonl` (prompts, events, and position, health and
  inventory as the server gives them after each action).
- It ends with 0 when every stop was clean, no private words reached another citizen and nothing tried to reach the
  network. That says nothing about the choices: compare the summary with the report yourself.
- One server on 127.0.0.1, port 25637, dashboard on 3987. It stops that server and deletes the world, also after Ctrl+C.

# Body test course

`run-body-course.sh` tests the body, not the citizen: one body goes through 25 small stations (walking, steps, a gap, a
ditch, a ladder, a door, drops, a tunnel, water, leaves, being pushed, wood, crafting, placing, a chest, eating, a bed,
a furnace, planting, a fight, and death with respawn). Console commands build the stations and give the items; the
walking, crafting and so on is the production code, with the demos' threat watch. No model is used and nothing is paid. The rules above
hold here too: only run it when a run is authorized.

```bash
pnpm install --frozen-lockfile
scripts/smoke/run-body-course.sh /path/to/paper.jar                    # all stations, under 20 minutes
scripts/smoke/run-body-course.sh /path/to/paper.jar pond deep_water    # only these
scripts/smoke/run-body-course.sh --list                                # their names; starts nothing
```

- `stone` runs only when it is named (`... paper.jar stone wood`), because the whole course has no time left for it. A
  citizen mines 3 stones, and it passes only if all three are reported as his own, the server counts 3 cobblestone and no
  fourth stone is gone. The dig takes the server's block-break effect (event 2001) as proof that somebody else broke the
  block. Both `stone` and `wood` say for how many of his blocks that effect came, and fail when it came for any,
  also shortly after the block went. (`wood` only while nobody else is on the server, who could have broken the log.)
- Every station starts on fresh ground by day, with full health, food and air and empty hands. It has its own time limit.
  A failure, a death or a lost connection ends that station only.
- "Not reached" means that the station never started, with the reason. After 17.5 minutes no station starts.
- The result is `data/body-course/<time>.md`, made to be posted as it is: one table, then position, air, health and
  terrain for each failure. The table shows each time against its limit, and "close" when a pass needed over 80% of it.
  It is written after every station. The full log is next to it.
- The script ends with 0 when all passed, 1 when some did not, and 2 when the course could not run.
- It starts one server on 127.0.0.1, port 25631 (`BODY_COURSE_PORT`), and refuses a port that is in use. At the end, or
  after Ctrl+C, it stops that server and deletes the world and the server copy.
- Without a server, the movement stations can be tried on Mineflayer's own physics (about, not exactly, what a server does):
  `COURSE_TRY=pond,deep_water npx vitest run packages/agent-core/src/testing/body-course-run.test.ts`
- The ladder station only climbs up. Swimming skill, flying, boats and minecarts have no station.
