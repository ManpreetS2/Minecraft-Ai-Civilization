# Smoke test 7 — plan only

This is not an authorization. A real Paper run needs the owner's go-ahead for that one run.

## When

When the owner has authorized this version on issue #81. Smoke test 6 was never run; this test takes its place.

## Setup

Same throwaway local server and rules as `scripts/smoke/README.md`: `127.0.0.1`, no paid model, delete the world after.
A fresh database. Nothing else may use port 25621, and no demo may be running.

On Windows, open **Git Bash** (it comes with Git) in the project folder. Java 21 must work there (`java -version`):

```bash
pnpm install --frozen-lockfile
scripts/smoke/run-smoke.sh server/paper.jar 25621 /tmp/smoke7
```

`server/paper.jar` is the Paper file from section 0 of `docs/DEMO-RUNBOOK.md`; the script works on a copy of it. The script
accepts the Minecraft EULA for that copy, so run it only if you agree to the EULA. It prints nothing until it ends, at most
about 50 minutes later. In Git Bash, `/tmp/smoke7` is the work folder; `explorer "$(cygpath -w /tmp/smoke7)"` opens it.
Delete it when the results are saved.

The script issues the goals, so this shows the body works, not that citizens choose well.

Atlas and Bravo are set up as in the solo demo: private ownership, no community, normal respawning. The script only names
a goal; the demo's own planner and executor turn it into an action, and a citizen in danger flees first, as in the demo.
The 2v2 demo uses the same code with communities, which this run does not have.

Steps 3 to 7 run after the build, from `apps/orchestrator/src/smoke-steps.ts`. The whole script runs offline against a
pretend server in `smoke-fixture.test.ts`. It has never run on a real one. Every step logs a `smoke_step` row: passed,
failed or not reached. The fixture helps with console commands: it sets day and peaceful before each step, summons the
cow and the zombie, makes Atlas hungry, lays a stone floor and roof, gives each citizen a bed and Atlas a stone sword,
teleports them under the roof, sets the time to night and kills Bravo.

Difficulty: easy during the build, the meal and the fight, as in the demos; peaceful for the rest. On peaceful a real
server lets nobody get hungry and refills food and health. The build is kept in daylight with `time set day`, because it
can outlast a Minecraft day. So the run does not show a citizen building through a night.

## What it should show, in order (stop the list at 45 minutes)

1. Both citizens connect on dry ground. The setup commands are all accepted.
2. Atlas gathers wood and builds the shelter with the builder the demos use. All 46 cells (45 placed blocks and the upper
   half of the door) are checked against the site in Atlas's own project. Without a torch in hand none is planned.
3. Both citizens craft at the same time. Neither may use the other's crafting table.
4. One citizen gets food from an animal or a ripe berry bush. Then, at easy, it is made hungry and eats. If either citizen
   is hurt meanwhile the step fails; hostile mobs that only came near are named in its result.
5. At night, both put down their own bed and lie in it. Does the server skip the night, and do both get up?
   They must lie down within about a second of each other, so both try up to 3 times, for at most 2 minutes.
6. Atlas defends itself against one zombie at easy difficulty, by day. Then the difficulty goes back to peaceful, whatever
   happened. If anyone dies, the step has failed and the death is named.
7. Kill one citizen once with a console command. It respawns, and the other keeps working.

## What to log

- Every `step` row with its code, time, and the position, health and inventory before and after.
- For #114: every `[diag craft ...]` line (as `diag` rows), each `pickup`, and the server's tick time (`mspt`) and pings
  about every 30 s during the build. Only the first 3 `craft stuck` lines of a run are printed.
- For #115: every `[diag path ...]` and `[diag terrain ...]` line, up to 10 of each per action, and the world seed.
- Every death, as a `death` row that says whether the test asked for it. Also: cause, where the cause came from, what was lost, time to respawn, respawn requests sent.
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

Steps 1 and 2 are required. Steps 3 to 7 are reported one by one as passed, failed or not reached; one failure there
does not hide the others. No unexplained death, and no block broken that should not have been.

Run the report afterwards: `npx tsx apps/orchestrator/src/smoke-report.ts /tmp/smoke7/fixture-events.jsonl`.

## What it proves, and what it does not

If all seven pass: on a real server, a citizen's body can do these things through the code path of the solo demo.

It does not show that:

- a model chooses well, or that a citizen gets a sword, bed or cow by itself;
- communities, giving, inviting, farming or storing work on a server;
- #114 or #115 is fixed. #114 asks for about 20 hand crafts, which one shelter comes close to. #115 asks for 10 trips to
  trees at least 4 blocks below, which depends on the forest it lands in. The report counts both. #115 also asks for a
  copy of the world; it is deleted under the usual terms, so only the seed and the logged terrain remain.

The script does not notice blocks broken outside the site. Look for that in the log.

## Text the owner can post on #81

**Not posted, and not an authorization.** Only the owner can authorize a run. The authorization of 2026-12-22 names an
older commit without these changes, so this version needs its own. Fill in the commit after the merge:

> Owner decision (DATE): **Paper smoke test 7 authorized on a newer version.** It replaces the authorization of
> 2026-12-22 for `9a3bf9f`, which must not be run as well. Same terms as before: one run, disposable world, local only
> (127.0.0.1), nothing paid, `AUTO_START_PAPER` unchanged, world and server copy deleted afterwards.
>
> Run it on `main` at `FULL COMMIT ID`, following `docs/SMOKE-7-PLAN.md` and its stop rules (stop at 45 minutes). It
> includes one zombie at easy difficulty and one planned death. No other Paper runs are authorized.
