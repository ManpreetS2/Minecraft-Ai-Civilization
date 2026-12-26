# Local model findings: Hermes 3 and Hermes 4 in a text-only world

What a closed set of offline experiments (24 to 26 December 2026) suggests for this project's citizens. This is evidence,
not a new requirement: nothing here changes `project.md`, the prompt, the planner or a gate.

**Why it matters here:** [FREE-SOLO-RUN.md](FREE-SOLO-RUN.md) plans Atlas's free run on one of the two models tested,
Hermes 4 14B at Q4_K_M, also with thinking off.

**What was tested:** Hermes 3 8B and Hermes 4 14B, each alone in a small simulated survival world written for the purpose.
It was **not Minecraft**: no Paper, no Mineflayer and none of this repository's code. The model typed one low-level action
per turn (move, mine, craft, place and so on). The simulator alone decided what happened.

## Findings

1. **Both models get stuck repeating something that fails.** Six of the 12 trials in the last experiment had at least one
   run of five or more identical failures, out of 200 turns each. The longest for Hermes 4 was the same impossible craft for
   177 turns. Hermes 3 dropped a block it did not have for 120 turns, and in another trial wrote 190 replies in a row with
   no action in them.
2. **Being told why did not reliably help.** The error said exactly what was missing ("short of 4 oak planks"). Hermes 4
   held the logs for those planks and still asked for the crafting table again.
3. **An optional handbook showed no clear benefit.** Three pairs of 200-turn trials per model, one of each pair with a guide:
   - It was opened 12 times in 1,200 turns. Only four openings showed a chapter; the others showed the chapter list.
   - Advice was applied once, in part: Hermes 3 made planks three turns after reading, and never made a table.
   - No failure loop ended because of reading.
   - Successful crafts for Hermes 4: 26 without the guide, 1 with it. Three pairs cannot show whether the guide caused that.
4. **"Success" can hide a stuck citizen.** Walking 0 blocks counted as success. Hermes 4 did it 124 times in one trial.
5. **The same setup gives very different runs.** Hermes 4 made 19 crafts in one 200-turn run and 0 in a near-identical
   repeat. An early conclusion that it crafts better than Hermes 3 had to be withdrawn.
6. **Free-form replies lose turns.** One Hermes 3 trial had no readable action on 190 of 200 turns.

## What carries over to citizens here

| Finding | What this project does today                                                                                                                                                                                                                      | What to take from it                                                                                                        |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 1, 2    | The citizen reads a receipt for its last chosen action with a failure code. It is not told how many times in a row that failed. After three failures in a row the planner replaces the choice with `observeNearby` (`shouldBackoffModelProposal`) | Expect repeated choices. The fallback is an automatic action, so report it as one; never count it as the citizen recovering |
| 3       | A mechanics reference is deferred in the roadmap proposed in #181                                                                                                                                                                                 | No evidence here for bringing it forward                                                                                    |
| 4       | `pnpm report` counts succeeded and failed actions                                                                                                                                                                                                 | Read it together with position and inventory changes                                                                        |
| 5       | Trials are planned as repeated runs                                                                                                                                                                                                               | Never compare models, prompts or features on one run each                                                                   |
| 6       | Replies must match a JSON format, and the citizen picks a goal while code does the crafting                                                                                                                                                       | Mostly handled. A valid reply can still be a pointless choice                                                               |

## Suggested checks for the first Hermes 4 run

These only observe. None changes what the citizen sees or does.

- The longest run of the same goal, and of the same goal failing with the same code.
- How often the three-failure fallback stepped in. `pnpm report` does not name it.
- "Succeeded" actions that changed neither position, inventory nor any block.
- `rest` chosen on purpose, kept apart from no usable answer and from waiting between decisions.

If a memory, notebook or reference is tested later, log four things separately: it was available, it was opened, the right
part was shown, and the next action used it. In these trials most openings failed at the third step.

**For the owner to decide, not decided here:** whether a citizen should be told that the same choice has failed several
times in a row. `project.md` already asks to "surface the reason to the citizen", but a count is new information and could
change behavior. Test it as its own condition.

## Known limitations

- A text world with typed low-level actions is harder on arithmetic and wording than this project's goal menu. The crafting
  failures probably do not transfer directly; the tendency to repeat might.
- Settings differed: temperature 0.8 there, 0.2 here. The effect of that on repetition was not tested.
- One world seed, no other citizens, no long-term memory. Older turns were dropped as the conversation grew.
- Three trials per condition are exploratory. The definition of a loop was set after the first two of the 12 had finished.
- **Design flaw in the handbook test:** chapters opened by name only. Hermes 3 usually asked by number, so eight of its
  nine openings showed only the chapter list. The test says little about a handbook that is easy to open.
- Mentioning the handbook changed the prompt, so any difference may come from the mention, the reading or chance.
- Speed was measured on a 24 GB M4 Mac: about 7 tokens a second for Hermes 4 and 16.5 for Hermes 3. This says nothing about
  the Windows PC's graphics card.
- Nothing here says anything about GPT or Claude citizens, or about cooperation.

The experiments are closed. Logs, transcripts and checksums are kept on the owner's Mac, outside this repository.
