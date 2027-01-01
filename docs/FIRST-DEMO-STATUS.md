# First demo: what works, what is missing

The first demo in `project.md`: two GPT and two Claude citizens, two groups, 60 real minutes, behaviour left to them.

**The demo itself has only run offline.** No real model has run any of it. "Works offline" means a test or the rehearsal
shows it with pretend bodies, a pretend world and pretend models.

**Update, December 26, 2026:** one citizen's body, without a model, passed all 25 stations of the body test course on a real
Paper server, on a Mac and on Windows
([results](https://github.com/ManpreetS2/Minecraft-Ai-Civilization/issues/81)). The tables below are older and do not
include that.

It describes the code on December 24, 2026, with every pull request up to #202 that was merged by then. The rehearsal below
ran on newer code (#222 included). Paths are under `packages/` unless they start with `apps/`.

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

`apps/orchestrator/src/demo/rehearsal.test.ts`, skipped unless `REHEARSAL=1`. The real demo path with one restart, one
injected death per citizen, and one citizen's model failing for a while. The stand-in picks **at random** among the goals
offered: it shows the body copes, not how a model behaves.

Repeated on December 24, 2026 (Pacific) on `main` at `9fcb546e`, four runs: four citizens in two groups, and one citizen
alone, each with seeds 1 and 2. Settings: 2400 ticks of 1500 ms, 60 s between decisions, nothing excluded,
`REHEARSAL_CLOCK=fast`. The fast clock jumps between timers, so the 60 minutes are simulated.

| Checked                                               | Group, seed 1 | Group, seed 2 | Solo, seed 1 | Solo, seed 2 |
| ----------------------------------------------------- | ------------- | ------------- | ------------ | ------------ |
| Crashes, unhandled errors                             | none          | none          | none         | none         |
| Private memory or messages reaching the wrong citizen | none          | none          | none         | none         |
| Decisions                                             | 213           | 214           | 44           | 44           |
| Actions succeeded, failed                             | 1,654, 130    | 1,520, 151    | 491, 38      | 755, 42      |
| Deaths (all injected) and respawns                    | 4 and 4       | 4 and 4       | 1 and 1      | 1 and 1      |
| Longest run of the same failure                       | 2             | 2             | 1            | 1            |
| Shelters completed                                    | 1             | 2             | **none**     | **none**     |

Successes out of attempts. One choice can lead to many attempts.

| Action                | Group, seed 1 | Group, seed 2 | Solo, seed 1 | Solo, seed 2 |
| --------------------- | ------------- | ------------- | ------------ | ------------ |
| Gather food           | 135/144       | 162/175       | 75/85        | 79/95        |
| Eat                   | 9/16          | 4/10          | 0/1          | 3/3          |
| Gather wood           | 493/496       | 239/239       | 73/74        | 128/128      |
| Mine stone            | 420/427       | 340/354       | 83/88        | 320/329      |
| Craft tools           | 9/15          | 16/19         | 2/4          | 2/2          |
| Shelter steps         | 198/202       | 235/240       | 58/58        | 41/41        |
| Explore               | 104/105       | 247/263       | 33/43        | 18/24        |
| Defend                | 0/13          | 2/20          | 3/6          | 4/6          |
| Store in a chest      | 4/13          | 2/14          | 0/4          | 1/4          |
| Take out of own chest | 1/6           | 0/6           | not offered  | never chosen |
| Farm                  | **0/12**      | **0/17**      | **0/1**      | **0/2**      |
| Sleep                 | **0/13**      | **0/16**      | **0/1**      | **0/4**      |
| Give                  | **0/14**      | **0/8**       | not offered  | not offered  |
| Attack a citizen      | **0/18**      | **0/15**      | not offered  | not offered  |
| Invite                | **0/9**       | never chosen  | not offered  | not offered  |
| Leave the group       | 3/3           | 4/4           | not offered  | not offered  |

Why some never succeeded, from the recorded reasons:

- **Farm:** no hoe, every time.
- **Sleep:** it was not night, or the citizen had no bed.
- **Give, attack, invite:** mostly no name or item given, a citizen not in sight, or an item not held.

These fit random choices. Joining a group was never offered, since nobody was invited.

Both solo runs started a shelter and did not finish it. Do not compare these counts closely with older
rehearsals: the pretend world has changed too, and timing makes runs with the same seed differ.

## Not proven without a live run

- Movement, digging, placing, doors, beds, farming, item pickup and combat on Paper 1.21.11.
- The console commands in the runbook, and `start-demo.bat` on your Windows machine.
- How a real model behaves, what it costs, and whether one decision a minute is enough to build in an hour.

## Choices made where `project.md` is silent

Change any of these if you want it otherwise.

- Joining a group needs a member's invitation; your config file can still remove anyone.
- A citizen that leaves its group can still gather, craft, farm and build alone. It keeps its own chest; other things it
  placed as a member stay with the group, and it cannot claim a home.
- A group chest, bed or crafting table is usable only by the citizen who placed it.
- Fighting happens only by choice, against one visible citizen, for at most 15 seconds.
- While a citizen has no choice at all, it still eats when starving and goes to bed at curfew.
- Example models: `gpt-6-luna` and `claude-haiku-5-5`.

## Before the first real run

1. A Claude Console API key (and an OpenAI key once a GPT citizen takes part), a spend limit, and your approval of that run.
2. Node 22.14 or later on the Windows machine.
3. A fresh world, with the runbook's console steps.
