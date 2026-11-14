# Local developer notes

> **Legacy local runtime instructions.** This page documents a previously configured Paper 1.21.11 development environment, the Atlas CLI and an older shared-settlement simulator; it is **not** an approved 2v2 runbook. The selected future demo target is Paper **1.21.6 build #48**, pending offline version compatibility/parity checks. New laptops should first follow [offline setup and multi-agent workflow](DEVELOPMENT_WORKFLOW.md). No live Paper run, real provider billing, production DB migration or world change is authorized by these examples.


## Connect

Use **`127.0.0.1:25565`**. On this machine `localhost` has produced a network-unreachable error.

The Paper server is configured with `online-mode=false` so Mineflayer bots can join with offline usernames. This world is private/local only.

## Start Paper

```bat
cd server
start.bat
```

`pnpm sim:start` currently **refuses live execution**. It throws `RuntimeLaunchRefusedError` (`RUNTIME_FILESYSTEM_CONTAINMENT_UNAVAILABLE`) before loading `.env`, starting Paper, opening RCON, or opening SQLite. `AUTO_START_PAPER=true` cannot bypass that guard.

The same containment check blocks live World-Lab (`pnpm world-lab:one-citizen -- --live`) and construction `--live` entrypoints. A future live launch needs resolved filesystem containment ([Issue #20](https://github.com/ManpreetS2/Minecraft-Ai-Civilization-windows-backup/issues/20)), independent verification, and owner authorization. Do not delete or weaken `assertLiveRuntimeLaunchAllowed()`.

`start.bat` still starts Paper by itself. That is not a civilization / citizen launch.

Do not upgrade this server to Minecraft 26.x until we choose to.

## Human observer

You are not a citizen. The simulation should not treat your account as population.

Useful commands after joining:

```
/gamemode spectator
/gamemode survival
/tp Atlas
/tp Maya
/time query daytime
/weather clear
```

Op yourself from the Paper console if needed:

```
op <your-username>
```

Known human username from this world's usercache: `Shadowskiii1`.

## Atlas CLI

```bat
pnpm atlas
```

Commands: `help`, `state`, `players`, `inventory`, `say`, `goto`, `follow`, `stop`, `nearby`, `quit`.

## Simulation

```bat
pnpm sim:start
```

Expected console **today** (every OS, including Windows):

```
RuntimeLaunchRefusedError: Live launch disabled: filesystem containment for world, SQLite filename opens and sidecars is not established
  code: 'RUNTIME_FILESYSTEM_CONTAINMENT_UNAVAILABLE'
```

Exit status is non-zero. Offline tests that inject an already-open disposable store or use `:memory:` are unaffected. Do not treat this refusal as a Mac toolchain failure.

## Spawn protection

Vanilla spawn protection (16 blocks) blocks non-ops from placing/breaking near world spawn. The settlement planner prefers a site outside that radius. If building still fails, from the Paper console:

```
op Atlas
op Maya
op Theo
op Ava
op Kai
```

or set `spawn-protection=0` in `server/server.properties` and restart Paper.

## Colony world (hostile spawn off, not Peaceful)

Civilization worlds suppress **natural monster spawning only**. Do not switch difficulty to Peaceful — hunger must remain.

In `server.properties`: `spawn-monsters=false` (restart Paper). Bukkit monster spawn-limits/ticks are 0. Colony-mode RCON from `pnpm sim:start` is **not reachable today** because live launch refuses first. Historical code would keep difficulty non-peaceful, restore `doMobSpawning true` so animals/villagers can spawn, and purge existing hostiles once — only after containment, independent verification, and owner authorization.

## Paper RCON (one-shot)

```
pnpm --filter @civ/orchestrator rcon "list"
pnpm --filter @civ/orchestrator rcon "time query daytime"
```

Uses `127.0.0.1:25575` and the mechanics RCON password. This is a developer CLI, not a citizen skill.

## LLM

Cognition is optional. Intended local routine model: `qwen3.5:9b` via `OLLAMA_ROUTINE_MODEL`. `qwen3.5:4b` remains a faster bring-up option. Deep reflection (`OLLAMA_REFLECTION_MODEL=gpt-oss:20b`) is off unless `OLLAMA_REFLECTION_ENABLED=true` and the model is actually available.

Set `LLM_ENABLED=true` (or `OLLAMA_ENABLED=true`) in `.env` for occasional high-level decisions. The deterministic planner still runs if the model is down. See [COGNITION.md](./COGNITION.md).
