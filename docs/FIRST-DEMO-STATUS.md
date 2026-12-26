# First demo: what works, what is missing

The first demo in `project.md`: two GPT and two Claude citizens, two groups, 60 real minutes, behaviour left to them.

**The demo itself has only run offline.** No real model has run any of it. "Works offline" means a test or the rehearsal
shows it with pretend bodies, a pretend world and pretend models.

**Update, December 26, 2026:** one citizen's body, without a model, passed all 25 stations of the body test course on a real
Paper server, on a Mac and on Windows
([results](https://github.com/ManpreetS2/Minecraft-Ai-Civilization/issues/81)). The tables below are older and do not
include that.

It describes the code on December 24, 2026, with every pull request up to #202 that was merged by then. The rehearsal below
is older. Paths are under `packages/` unless they start with `apps/`.

## Running it

| The demo needs                                      | Status        | Proof                                                                                         |
| --------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------- |
| One command for four citizens, two groups           | works offline | `apps/orchestrator/src/demo/demo.test.ts`; `start-demo.bat` never run on Windows              |
| One citizen alone, no group (the solo run)          | works offline | `demo/demo-solo.example.json`, `demo.test.ts`; steps in `docs/DEMO-RUNBOOK.md`                |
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
| See what is around it, the time, its last result | works offline | `cognition/src/surroundings.test.ts`, `agent-core/src/self-knowledge.test.ts`   |
| Offered only what is possible for it now         | works offline | `agent-core/src/activity-choice.test.ts`                                        |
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

`apps/orchestrator/src/demo/rehearsal.test.ts`, skipped unless `REHEARSAL=1`. The real demo path, one restart, four
injected deaths, one citizen's model failing for a while. The stand-in picks at random among all goals: it shows the
body copes, not how a model behaves.

| Checked                                               | Result                                             |
| ----------------------------------------------------- | -------------------------------------------------- |
| Length, tick rate (pretend server)                    | 60 minutes, mean 20.0 TPS                          |
| Private memory or messages reaching the wrong citizen | none                                               |
| Crashes, unhandled errors, stuck citizens             | none                                               |
| Goals offered and chosen at least once                | 18 of 18                                           |
| Decisions, actions                                    | 218 decisions; 1,151 actions succeeded, 244 failed |
| Deaths and respawns                                   | 4 and 4                                            |
| Run report against what happened                      | matched, including across the restart              |
| Longest run of the same failure                       | 2                                                  |
| Shelters completed                                    | **none** in this random run: see below             |

Never succeeded in this run: gathering wood, crafting, giving, depositing, farming, sleeping, joining, inviting,
attacking, defending, contributing. Most often the random choice made no sense (no name given, no food held, daytime,
no invitation). Three of the four left their group early, and at the time of this run a citizen with no group could not gather or
build. It can now; the rehearsal has not been repeated since.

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
- Example models: `gpt-6-luna` and `claude-haiku-5-5`.

## Before the first real run

1. A Claude Console API key (and an OpenAI key once a GPT citizen takes part), a spend limit, and your approval of that run.
2. Node 22.14 or later on the Windows machine.
3. A fresh world, with the runbook's console steps.
