# Smoke test 7 — plan only

This is not an authorization. A real Paper run needs the owner's go-ahead for that one run.

## When

After smoke test 6 has run on main and the reviewed two-day fixes are merged. Read smoke test 6 first: if the shelter
did not build, repeat that test on the merged code and leave the steps below for later.

## Setup

Same throwaway local server and rules as `scripts/smoke/README.md`: `127.0.0.1`, no paid model, delete the world after.
A fresh database. The script issues the goals, so this shows the body works, not that citizens choose well.

Steps 3 to 6 run after the build, from `apps/orchestrator/src/smoke-steps.ts` (tested offline, never on a server). Each
logs a `smoke_step` row: passed, failed or not reached. The fixture helps them with console commands: it summons the cow,
sets day and peaceful
before each step, makes Atlas hungry, lays a floor with two beds and teleports both citizens beside them, sets the time to
night and kills Bravo.

## What it should show, in order (stop the list at 45 minutes)

1. Both citizens connect on dry ground. The setup commands are all accepted.
2. Atlas gathers wood and builds the shelter: 45 blocks plus the torch stand-in, checked block by block.
3. Both citizens craft at the same time, each beside the other's crafting table.
4. One citizen gets food from an animal or a ripe berry bush and eats it.
5. At night, both go to bed. Does the server skip the night, and do both get up?
6. Kill one citizen once with a console command. It respawns, and the other keeps working.

## What to log

- Every `step` row with its code, time, position and inventory (already logged).
- Deaths: cause, where the cause came from, what was lost, time to respawn, respawn requests sent.
- The server console: kick, `moved wrongly`, `moved too quickly`, and any error line.
- Time to open the database and to connect each body.
- At the end: blueprint check, both inventories, and the bed positions.

## Stop at once if

- anything is broken or placed by a citizen outside the build site, apart from natural logs, leaves and bushes;
- a citizen dies from water, lava, a fall or suffocation, or dies twice;
- the same action fails the same way 20 times in a row;
- the server kicks a body, or a body stays disconnected for a minute;
- 45 minutes pass. Keep the logs, stop Paper, delete the world.

## Pass

Steps 1 and 2 are required. Steps 3 to 6 are reported one by one as passed, failed or not reached; one failure there
does not hide the others. No unexplained death, and no block broken that should not have been.

Run the report afterwards: `npx tsx apps/orchestrator/src/smoke-report.ts <work>/fixture-events.jsonl`.
