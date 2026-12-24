# First demo: what works, what is missing

The first demo in `project.md`: two GPT and two Claude citizens, two groups, 60 real minutes, behaviour left to them.

**Everything below is offline only.** No Minecraft server and no real model has run any of it. "Works offline" means a
test or the rehearsal shows it with pretend bodies, a pretend world and pretend models.

It describes the code with pull requests #153 to #159 merged, plus #170 and #180, which are not merged
yet. Paths are under `packages/` unless they start with `apps/`.

## Running it

| The demo needs                                      | Status        | Proof                                                                                         |
| --------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------- |
| One command for four citizens, two groups           | works offline | `apps/orchestrator/src/demo/demo.test.ts`; `start-demo.bat` never run on Windows              |
| One citizen alone, no group                         | works offline | `demo.test.ts`, `demo/demo-solo.example.json`; no rehearsal                                   |
| One GPT against one Claude first (the 1v1 trial)    | works offline | `demo/demo-1v1.example.json`, `demo.test.ts`                                                  |
| GPT and Claude, one model per citizen               | works offline | `agent-core/src/manager-citizen-routing.test.ts`                                              |
| A live Claude connection                            | partly        | `cognition/src/routing/claude-sdk-transport.contract.test.ts`; never sent to the real service |
| No paid request without your approval; spend limits | works offline | `cognition/src/routing/paid-run-guards.test.ts`                                               |
| Two start sites, empty inventories, respawn there   | partly        | operator console steps in `docs/DEMO-RUNBOOK.md`, never tried                                 |
| Stops after 60 minutes; stop and resume             | works offline | `demo.test.ts`, `agent-core/src/lifecycle.test.ts`                                            |

## Citizens

| The demo needs                                   | Status        | Proof                                                                           |
| ------------------------------------------------ | ------------- | ------------------------------------------------------------------------------- |
| The model decides what; software carries it out  | works offline | `agent-core/src/model-autonomy.test.ts`                                         |
| Eat, sleep, give, farm, fight, leave, join, rest | partly        | `agent-core/src/model-choices.test.ts`; on a real server none is proven         |
| Talk and share, heard only by who should         | works offline | `manager-citizen-routing.test.ts`; rehearsal found no leak                      |
| Own memory, kept over a restart                  | works offline | `agent-core/src/self-knowledge.test.ts`, `manager-physical-integration.test.ts` |
| Numbered, repeatable personalities               | works offline | `shared/src/personality.ts`, shown in prompts with communities                  |
| Build a shelter when they choose to              | works offline | `shelter-community-materials.test.ts`, `community-build-outcomes.test.ts`       |
| Trade, help                                      | partly        | only as giving an item and talking                                              |

## Watching and measuring

| The demo needs                                                       | Status        | Proof                                                                      |
| -------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------- |
| See what each citizen is doing                                       | works offline | console status line, dashboard (`apps/orchestrator/src/dashboard.test.ts`) |
| Summary after a run: decisions, outcomes, deaths, contact, cost, TPS | works offline | `agent-core/src/run-record.test.ts`, `pnpm report`                         |
| Where and with what each citizen started                             | works offline | `run-record.test.ts`; read before the first decision                       |
| Server commands and in-game human help recorded                      | partly        | by hand with `pnpm demo:note`, listed in the report; nothing detects them  |

## Rehearsal: 60 minutes, offline

`apps/orchestrator/src/demo/rehearsal.test.ts`, skipped unless `REHEARSAL=1`. The real demo path, four citizens, one
restart, four injected deaths, one citizen's model failing for a while. **The "model" is a stand-in that picks a goal at
random, the world and bodies are pretend, and no server or real model was used.** It shows whether the software copes,
not how a model behaves or whether anything works in Minecraft.

Run on December 24, 2026 (UTC) at commit `0f7de14` (#180 and #170 merged together), with `REHEARSAL_SEED=1`,
`REHEARSAL_TICKS=2400`, `REHEARSAL_PACE_MS=1500`, `REHEARSAL_COOLDOWN_S=60` and no excluded goals. A seed repeats the
picks, not the timing. One run, on a machine shared with other work.

| Checked                                               | Result                                             |
| ----------------------------------------------------- | -------------------------------------------------- |
| Test                                                  | passed; both launches exited 0                     |
| Length, tick rate (pretend server)                    | 60 minutes, mean 20.0 TPS, lowest sample 18.0      |
| Private memory or messages reaching the wrong citizen | none found                                         |
| Crashes, unhandled errors                             | none                                               |
| Goals offered and chosen at least once                | 18 of 18                                           |
| Decisions, actions                                    | 218 decisions; 1,079 actions succeeded, 203 failed |
| Failed model calls (on purpose, one citizen)          | 14; the run went on                                |
| Deaths and respawns                                   | 4 and 4, all injected                              |
| Run report against what happened                      | decisions, actions, deaths and tokens matched      |
| Longest run of the same failure                       | 3 (gathering wood)                                 |
| Shelters completed                                    | **none**; no shelter project was started           |

**Group rule.** All four citizens left their group at random, after about 5, 9, 10 and 32 minutes. Afterwards one of
them (Theo) went on to mine stone (32 tasks), gather wood (14), craft, place its own crafting tables and complete
material steps for a shelter. No gathering, mining, crafting or building was refused for lack of a group. The other three
had few successes outside exploring and fleeing: probably because explore had carried them far from the pretend
world's only trees and stone, or because the random choice made no sense.

Never succeeded: collecting food, farming, sleeping, giving, depositing, joining, inviting, attacking, defending,
contributing. The reported reasons were no food source found, no water nearby, not night or no bed, no item or name
given, no chest, no invitation, no target and no project. This does not show that any of these work or are broken.
`rest` starts no task.

Also seen: a citizen with no group is still offered `leave_community`, `invite_citizen` and `contribute_to_project`,
which then fail. A reflex displaced 50 of the choices.

**No solo rehearsal.** The harness is fixed at four citizens in two groups. A lone citizen is covered only by the short
launcher tests in `apps/orchestrator/src/demo/demo.test.ts` (3 passed).

### Shelter check, older code

This check was run before #170 and #180 and has not been repeated.

To see whether the demo itself can produce a shelter, a separate 6-minute check on the same path let the stand-in pick
only `build_shelter` (`REHEARSAL_EXCLUDE` with every other goal). All four citizens finished one from an empty inventory,
one of them after dying partway; the run report said two complete per community. All were done before the first night and
before the restart. It shows the builder works when chosen, not that a model will choose it, and it is not a rehearsal
result.

That check left about 1 second between decisions. Slower decisions finished fewer shelters. With 20 seconds between
decisions, two of the four citizens finished one. With 60 seconds, the demo's pace, no shelter project was seen in about
4 minutes; that run was incomplete.

## Not proven without a live run

- Movement, digging, placing, doors, beds, farming, item pickup and combat on Paper 1.21.11.
- The console commands in the runbook, and `start-demo.bat` on your Windows machine.
- How a real model behaves, what it costs, and whether one decision a minute is enough to build in an hour.

## Choices made where `project.md` is silent

Change any of these if you want it otherwise.

- Joining a group needs a member's invitation; your config file can still remove anyone.
- A citizen that leaves its group can still gather, craft, farm and build alone. What it placed as a member stays with
  the group, and it loses shared storage and homes.
- A group chest, bed or crafting table is usable only by the citizen who placed it.
- Fighting happens only by choice, against one visible citizen, for at most 15 seconds.
- While a citizen has no choice at all, it still eats when starving and goes to bed at curfew.
- Example models: `gpt-4.1-mini` and `claude-haiku-5-5`.

## Before the first real run

1. A Claude Console API key and an OpenAI key, a spend limit, and your approval of that run.
2. Node 22.14 or later on the Windows machine.
3. A fresh world, with the runbook's console steps.
