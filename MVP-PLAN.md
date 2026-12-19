# Minecraft AI Civilization — 14-Day MVP Delivery Plan

> **Sprint:** December 10–23, 2026 (Pacific time). Proposed daily targets, not promises or execution authorization.  
> **Authority:** [project.md](project.md), especially Windows-first and autonomy-first policies. This is a delivery plan, not a replacement charter.

## 1. The goal

**Get something real running in Minecraft. Build reliable house-building capabilities first. Let AI citizens make their own decisions, including bad ones.**

- **Day 7 target:** a working, observable Windows Minecraft technical MVP: one GPT citizen and one Claude citizen, independent sessions/memories, legitimate physical actions and normal respawn.
- **Day 14 target:** the charter's first public-demo milestone: two GPT and two Claude citizens, two natural starting sites, one survival world, 60 uninterrupted real-world minutes, recorded evidence.
- A bad house, an abandoned settlement, death, fighting, or no contact can be valid outcomes. The experiment must be real; the civilization does not have to succeed.

**AI chooses WHAT and WHY. Software executes HOW.** We are building their capabilities, not forcing them to think in a particular way.

## 2. Starting point — December 9

The latest internal integrated Bravo candidate is `48dcb0430cffaaad32efaf4ee9355744774a14d2` (development PR #234). Its report records 3,391 passing tests, 18 skipped, typechecks/lint clean and six reproducible paired offline scenarios on macOS. Cursor accepted the reviewed delta with disclosures, not as release acceptance. Earlier P2/P7 scoring findings are addressed in that integrated candidate; the complete integration review remains to be closed.

**Remaining known issue:** the current 60-second P3 gate fails 1v1 seed `ocr-3` (0.371 official; 0.151 counting holds; 0.117 strict). The report identifies 138 one-block resumptions of a model-chosen cabin among 318 plans. The offline stand-in changed, and one other seed's pass depends on that change. Neither this nor an attribution change proves actual live agency. Preserve all results, comparison metrics and ablation evidence.

**Windows physical Minecraft is NOT PROVEN for this candidate.** Its Windows acceptance procedure remains to be executed. The offline checklist currently stops before live steps if P3 fails. Do not silently bypass it. The first task is to resolve whether this is a real software override or a measurement artifact, not to teach the AI to make a better choice.

Agent Control is a separate project. Its successful pilot can help engineering coordination but is not a prerequisite for Minecraft MVP delivery. Manual GitHub coordination remains the fallback.

## 3. Daily plan

Days are ordered by dependency, not a license to skip prerequisites. Parallelize independent work; if a hard gate blocks live work, use the day for the concrete blocker and record the missed milestone. Do not claim that a later milestone happened because its date passed.

| Day / date          | Main objective                              | Deliverable / completion evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 — Thu Dec 10**  | Freeze scope and resolve agency measurement | Review exact integrated candidate and remaining review coverage. Trace the 138 cabin resumptions to model intent, executor continuation or independent planner decisions. Report the original official, hold-inclusive and strict scores plus stand-in ablation. If attribution is misleading, propose a small versioned measurement correction for owner approval and independent review; otherwise fix only demonstrated unauthorized substitution. Preserve original gate and evidence until a decision is recorded. |
| **2 — Fri Dec 11**  | Windows native readiness                    | Protect Windows WIP, worlds and DB; verify restore path. Exact clean candidate checkout, pinned native toolchain, isolated paths, no provider secrets in offline env. Run native lanes, full suite and paired rehearsal under the current or explicitly approved revised gate. Record exact SHA, results and any remaining release blocker.                                                                                                                                                                             |
| **3 — Sat Dec 12**  | Make the first house physically possible    | With separate owner approval and all required gates satisfied, disposable Paper smoke and construction capability test: connect, move, gather wood, craft, place blocks and construct a simple enclosed roofed house with real materials. Verify block/door state and inventory deltas. Controlled fixture goals may be used and must be labeled; they are not evidence of autonomous decisions. Fix execution bugs, not design choices.                                                                                |
| **4 — Sun Dec 13**  | Complete basic body skills                  | On isolated Windows Paper, verify feasible food acquisition/eating, navigation, basic in-game combat, failed-action recovery and normal respawn with identity/memory retained and inventory loss. Verify safe stop, no production state changes and truthful results. If Day 3 remains blocked, finish that before live work here.                                                                                                                                                                                      |
| **5 — Mon Dec 14**  | Connect the real AI brains                  | Establish authorized provider routes, exact model IDs, separate session stores, neutral prompts, rate limits, zero unapproved spending, budget stop and privacy controls. Run a separately approved bounded real decision per provider that leads to a verified physical action. Record actual latency, allowance/cost and refusal/recovery. No substitute fake model claimed as GPT/Claude.                                                                                                                            |
| **6 — Tue Dec 15**  | First real 1v1                              | With explicit approval, start one GPT and one Claude citizen independently in the same disposable survival world. Empty inventories, neutral priorities; record real decision → skill → physical outcome, legitimate communication, independent memory and stop/restart. Target a short 10–15 minute technical run; no forced contact or behavior.                                                                                                                                                                      |
| **7 — Wed Dec 16**  | Technical MVP checkpoint                    | Repeat the bounded 1v1 if needed to close concrete faults; record a real short gameplay clip, run manifest, independent review and honest Gate A verdict. Show the owner a working build and the house capability evidence. No extra polish. If no real gameplay exists, stop expanding scope and diagnose the critical path before week 2.                                                                                                                                                                             |
| **8 — Thu Dec 17**  | Scale the working body to four citizens     | Verify four unique identities, two independent GPT sessions and two independent Claude sessions, two natural starting locations, no hive-mind state or global knowledge leakage. No forced leadership. Capture configuration and concurrency/resource checks.                                                                                                                                                                                                                                                           |
| **9 — Fri Dec 18**  | Verify four-citizen safety and isolation    | Bounded, separately approved 2v2 rehearsal, target 10–15 minutes. Check world/DB ownership, visibility, communication, independent actions, death/respawn behavior, safe stop and provider limits. Document actual outcomes, not an ideal story.                                                                                                                                                                                                                                                                        |
| **10 — Sat Dec 19** | Fix only reproducible demo blockers         | Repair crashes, stalls, broken building/other legal skills, incorrect state, privacy leakage or unauthorized planner overrides observed in real runs. Targeted regression tests and independent review; preserve evidence. Do not fix citizen tactics.                                                                                                                                                                                                                                                                  |
| **11 — Sun Dec 20** | Final rehearsal and release candidate       | Freeze exact reviewed integrated SHA/config; complete required Windows acceptance checks. With approval, run a bounded 2v2 rehearsal, target 20–30 minutes if affordable. Check throughput, TPS, memory persistence, cost and cleanup. Record realistic go/no-go conditions for full demo.                                                                                                                                                                                                                              |
| **12 — Mon Dec 21** | Run the actual first demo                   | Only with explicit owner approval, gates passed and sufficient authorized provider allowance/budget: four citizens, two sites, empty inventories, normal time, 60 uninterrupted real-world minutes. No operator rescue, free items, forced encounters or scripts directing social choices. Record world evidence, death/failure, contact/non-contact, costs and interventions.                                                                                                                                          |
| **13 — Tue Dec 22** | Independent evidence review / buffer        | Review Day 12 logs, actual time, autonomy, physical state, privacy, costs and teardown. If the run failed for a mechanical reason, use this buffer for a targeted repair and a separately authorized repeat only if feasible. Prepare honest footage and project summary. No automatic public posting.                                                                                                                                                                                                                  |
| **14 — Wed Dec 23** | Final decision — no endless extension       | Record VERIFIED DEMO COMPLETE, TECHNICAL MVP ONLY, or NOT READY, with evidence and remaining blockers. Deliver reproducible setup instructions, exact SHA, known limitations and gameplay clips if available. Decide whether to continue, pause/archive, or shift to a different project. No automatic third week.                                                                                                                                                                                                      |

## 4. Definition of done

### Day 7 technical MVP (not the public 2v2 demo)

- [ ] Real Windows Paper execution, with a disposable world and safe lifecycle.
- [ ] Actual house-building capability demonstrated with legitimate material use and verified blocks.
- [ ] Two real, independent model-driven citizens can choose and execute feasible actions.
- [ ] Truthful observations, separate persistent identity/memory, legitimate communication and respawn behavior verified.
- [ ] Required Gate A controls and independently reviewed evidence; exact source and setup recoverable.
- [ ] Gameplay recording and plain-English result, including any limitations.

### Day 14 public-demo milestone

- [ ] All applicable charter/Windows acceptance requirements met on exact approved source.
- [ ] Two GPT + two Claude independent citizens in one natural survival world, 60 uninterrupted real-world minutes at normal speed.
- [ ] Genuine model decisions and actual Minecraft consequences; no hidden operator construction, scripted rivalry or routine scripted strategy.
- [ ] Log seeds/sites, model and authentication modes, decision/action provenance, inventory/block/health/death state, communication or non-contact, TPS/ticks, usage/cost, failures and interventions.
- [ ] Normal demo respawn, `keepInventory=false`, persistent identity/memory.
- [ ] Independent review and owner-approved presentation. A failed civilization can still be a valid demonstration of a working simulator; a broken simulator cannot.

## 5. Work rules — mandatory for every engineering agent

**Fix the body, not the brain.** A bad AI choice is not automatically a bug. A broken tool, fabricated outcome, leaked private fact, incorrect action execution or hidden strategic takeover is a bug. Do not force houses, food seeking, peaceful behavior, combat, leadership, learning, cooperation or favorable scores.

- Follow the model-routing policy in the charter; verify real host settings. Resume exhausted agents only when allowance is restored. No paid overages or unauthorized inference.
- Reuse current working code. No framework replacement, mass refactor, new memory engine or additional infrastructure unless a reproduced MVP blocker makes the smallest justified change necessary.
- Existing test gates, thresholds and datasets stay intact unless the owner explicitly approves a documented measurement correction. Report old/new results side by side. No seed selection, altered cadence, denominator manipulation or stand-in changes to manufacture a PASS.
- Use focused red/green tests for a defect, then the required integrated acceptance suite on the frozen candidate. Do not repeatedly rerun unchanged suites merely to generate activity.
- Windows is primary and the sole release acceptance platform. Mac offline QA is supplementary; no Mac-only new release gate.
- Use the candidate's reviewed Windows checklist; protect the primary world, databases, ports, WIP and credentials. No real Paper launch, paid calls, protected-world changes or protected merge without required approvals. Do not bypass process/world identity, privacy, budget or fail-closed checks.
- Every change needs a demonstrated blocker, a minimal diff and a clear completion criterion. One integrator owns the final candidate; independent reviewer does not self-approve.

## 6. People and coordination

| Role                      | Responsibility                                                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT — project manager | Maintain the daily plan, check GitHub evidence, route work, prevent scope creep and request owner decisions only when needed.                                  |
| Claude 1 — Bravo lead     | Integrate the current candidate, house-building/body reliability and autonomy integrity, deliver the Windows procedure and evidence.                           |
| Cursor — independent QA   | Review changed surfaces, safety, scoring honesty and Windows evidence; do not add unrelated features.                                                          |
| Claude 2 — Alpha lead     | Continue the separate Agent Control pilot within its own approvals. Help Bravo only if a clearly assigned dependency is needed and ownership is agreed.        |
| Codex / Antigravity       | Resume only when available; assign narrow concrete blockers with non-overlapping ownership.                                                                    |
| Manpreet — owner          | Approve necessary gate/measurement/budget decisions, perform genuine owner-only actions, provide Windows access and choose whether to continue at checkpoints. |

### Daily report (one concise update)

```text
Day / date:
Target:
Delivered (actual evidence, exact SHA / link):
Windows real gameplay: YES / NO
House capability: VERIFIED / NOT PROVEN
Blocking defect or owner decision:
Tomorrow's single main target:
Verdict: DONE / PARTIAL / BLOCKED
```

No invented percentages, no test count as a substitute for gameplay, no status-only engineering missions. Keep evidence in GitHub; use direct coordination instead of making the owner relay every message.

## 7. Scope freeze and hard stop

**Not MVP:** economy, wallets, market pricing, government, permanent death, human-contractor building, larger populations, frozen biome, dashboard redesign, polished architecture, multiplayer-scale optimization, or forcing realistic citizen tactics. Keep these in the long-term charter, not this sprint.

**December 16 checkpoint:** if the house capability or real 1v1 is missing, name the one or few actual blockers and decide whether week 2 remains feasible. Do not hide behind offline progress.

**December 23 decision:** if the 60-minute demo is verified, package it. If only the technical MVP works, preserve and showcase that honest milestone and decide whether to invest further. If no credible real technical MVP exists, default to pausing the project and preserving the exact code/evidence; additional time needs an explicit owner decision and a bounded reason. The calendar is a time budget, not a reason to weaken safety or misrepresent results.

**A small working simulation is more valuable than an enormous unfinished one.**

This plan does not authorize any live session, paid spend, protected merge, Agent Control activation, or changes to existing QA criteria. All such decisions remain separate.
