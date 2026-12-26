# Minecraft AI Civilization

**Can independent AI citizens survive in Minecraft, and develop their own social behavior without a scripted story?**

![Status](https://img.shields.io/badge/status-in%20active%20development-16A34A)
![Next](https://img.shields.io/badge/next-first%20AI%20run-7C3AED)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6)
![Minecraft](https://img.shields.io/badge/Minecraft-Java%201.21.11-56A86D)

> **🚧 We are actively working on this.** Last updated December 26, 2026. The code changes daily and things will break. The
> citizen's body works on a real Minecraft server. The current version has not played there with an AI model yet; that is
> the next step.

Each citizen is its own AI player in one shared survival world. It sees only what is around it, remembers what happened to
it, picks its own goals, and acts through normal Minecraft mechanics. Whether citizens cooperate, trade, fight or ignore
each other is up to them.

**No scripted mayor. No forced rivalry. No invented results.**

## Where it stands

| Part                                                              | Status                                               |
| ----------------------------------------------------------------- | ---------------------------------------------------- |
| Body: walk, swim, climb, gather, craft, farm, sleep, eat, fight   | ✅ Passed on a real server, one citizen, no AI model |
| Mind: goals, private memory, talking, groups, shelters            | 🧪 Works in offline tests                            |
| First AI run: one citizen, "Atlas", 20 minutes                    | 🔨 Being prepared                                    |
| 1v1: one GPT citizen and one Claude citizen in the same world     | 🔨 Rehearsed offline only                            |
| 2v2: two GPT and two Claude citizens, 60 minutes, no human rescue | 📋 Planned; it will be the first public demo         |

### Test course on a real server

The body test course is 25 stations on a local Paper 1.21.11 server: stairs, gaps, ladders, doors, deep water, crafting,
chests, a furnace, sleeping, a zombie, dying and coming back. It uses a scripted body with no AI model.

| Date                        | Computer | Passed       |
| --------------------------- | -------- | ------------ |
| December 25, 2026           | Windows  | 13 of 24     |
| December 25, 2026           | Mac      | 25 of 25 \*  |
| December 26, 2026, new code | Windows  | **25 of 25** |

\* The station that knocks him aside did not really push him in that run. It does in the last one.

Earlier the same day as the first course, Atlas drowned in a pond during a longer test. The course exists so that faults
like that show up early. [All results, failures included](https://github.com/ManpreetS2/Minecraft-Ai-Civilization/issues/81).

### What we are working on now

- A survival reflex that moves a citizen out of the way of flowing lava, without overruling what it chose to do
- Honest reports when two citizens go for the same block or chest
- A safe start script for the first AI run, with a free rehearsal and a hard spending limit

## How it works

```mermaid
flowchart TD
    W["One Minecraft world (Paper server)"] -->|only what this citizen can see| M["Its own memory, beliefs and goals"]
    M --> D["AI model picks a goal (GPT, Claude or a local model)"]
    D --> P["Code plans the steps"]
    P --> S["Mineflayer body: move, gather, craft, build"]
    S --> W
    W -->|did it really happen?| L["Event log and run report"]
    L --> M
```

The rules that matter:

- **Their choice.** Nobody assigns jobs, friends or enemies. If a citizen chooses to fight, it lives with the result.
- **Limited knowledge.** One citizen's private memory never appears in another one's mind.
- **Proof, not claims.** A task counts only when the world or the inventory shows it.
- **Death matters.** Items drop and the death is logged. The citizen returns as itself, with its memories.
- **Honest results.** Failures, costs and human help are recorded too.

## Try it

You need Git, Node.js **22.14+** and pnpm. This part is free, needs no Minecraft and no API key:

```bash
git clone https://github.com/ManpreetS2/Minecraft-Ai-Civilization.git
cd Minecraft-Ai-Civilization
pnpm install --frozen-lockfile
pnpm test
```

To run a citizen on your own server, follow the [demo runbook](docs/DEMO-RUNBOOK.md). An AI run uses paid API requests,
which a ChatGPT or Claude subscription does not cover. Nothing paid starts until you approve that one run, and it stops at
its limit.

**Keep the test server on your own computer.** It uses offline login for the test citizens, so never put it or the
dashboard on the internet. Never commit `.env` files, API keys or worlds.

## Built with

TypeScript, Node.js and pnpm · Minecraft Java, [Paper](https://papermc.io/) and
[Mineflayer](https://github.com/PrismarineJS/mineflayer) · SQLite · Vitest, tested on Windows and Linux

## Roadmap

1. **Now:** first AI run with one citizen on a real server
2. **1v1:** one GPT and one Claude citizen, checking that their minds stay separate
3. **2v2:** the first public demo, 60 minutes, nobody steps in
4. **Later:** repeated runs, more citizens, economy, leadership, migration

One run will not show which AI is "better". It will show what happened.

## Read more

- [Project charter](project.md): the goals and rules, and the source of truth
- [First demo status](docs/FIRST-DEMO-STATUS.md): what works and what is missing, in detail
- [Architecture](docs/ARCHITECTURE.md) and [decisions](docs/DECISIONS.md)
- [Early design notes](docs/master-design-google-doc-mirror.md): the older five-citizen plan, kept as history

## Credits

An independent research and portfolio project, **not affiliated with Mojang or Microsoft**. Inspired by
[Generative Agents](https://github.com/joonspk-research/generative_agents),
[Project Sid](https://arxiv.org/abs/2411.00114) and [Mindcraft](https://github.com/mindcraft-bots/mindcraft). Their results
are not ours.
