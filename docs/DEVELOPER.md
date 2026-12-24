# Local developer notes

> **Legacy developer setup:** These instructions document earlier local Paper/single-settlement workflows, not a ready-to-run 2v2 GPT/Claude demonstration. The first-demo contract and validation gates are in [project.md](../project.md). Treat any version, citizen-count or world-configuration defaults below as historical until they are separately validated; do not start a live server, modify a world or enable paid providers from an offline tutorial.

## Connect

Use **`127.0.0.1:25565`**. On this machine `localhost` has produced a network-unreachable error.

The Paper server is configured with `online-mode=false` so Mineflayer bots can join with offline usernames. This world is private/local only.

## Paper ownership and shutdown

**Use `pnpm sim:start` (or `pnpm dev`) for local/heuristic engineering only.** The legacy launcher's OpenAI
transport always refuses paid requests, even if a matching `SIM_RUN_ID` and `CIV_APPROVE_PAID_RUN` are
present. Its accounting is separate from the demo's persistent run accounting; enabling both would
allow one approval to access two spending ceilings. Use the [demo runbook](DEMO-RUNBOOK.md) for a
separately authorized paid 1v1 or 2v2 trial. The offline/local solo capability path remains available;
the demo launcher's paid approval, run lock and spending safeguards are unchanged.

`pnpm sim:start` only ever stops a Paper that **it spawned itself**. A server that was already reachable on `MINECRAFT_HOST:MINECRAFT_PORT` is never touched.

On shutdown (Ctrl+C, Ctrl+Break, SIGTERM, startup failure) the order is: citizens disconnect, SQLite closes, the dashboard closes, then the Paper we spawned is stopped:

1. `stop` is written to Paper's stdin (a normal, world-saving stop), up to `20s`.
2. If it is still running: a terminate (POSIX `SIGTERM` to the process group we created; Windows `taskkill /PID <pid> /T`), up to 5s.
3. If it is still running: a forced kill of the whole tree (POSIX `SIGKILL` to the group; Windows `taskkill /PID <pid> /T /F`), up to 5s.

Only the pid we spawned is ever signalled, and never after it has exited. Nothing is killed by process name or port. The spawned JVM carries `-Dciv.paper.owner=civ-owner-<orchestrator pid>-<start time>` so you can tell it from any other Java process. If Paper cannot be stopped, the run exits with code **3** (unclean).

Set `PAPER_KEEP_RUNNING=true` to keep the previous "detached by design" behaviour: Paper is started detached, outlives the orchestrator, and is not stopped on shutdown. The one-shot dev tools (`pnpm atlas`, `live-smoke`, `terrain`) always leave a Paper they start running.

Related optional settings: `PAPER_DIR` (directory containing `paper.jar`, default `server/`) and `PAPER_HEAP` (default `4G`).

## Start Paper

```bat
cd server
start.bat
```

`pnpm sim:start` will start Paper itself when port 25565 is closed, but only if `AUTO_START_PAPER=true` is set deliberately (default `false`).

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

Use your own Minecraft Java username. Do not commit real usercache records, player identifiers, or world/player data.

## Atlas CLI

```bat
pnpm atlas
```

Commands: `help`, `state`, `players`, `inventory`, `say`, `goto`, `follow`, `stop`, `nearby`, `quit`.

## Simulation

```bat
pnpm sim:start
```

Expected console:

```
Simulation ready
Minecraft server: 127.0.0.1:25565
Dashboard: http://127.0.0.1:3000
```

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

## LLM

Cognition is optional. This machine already has Ollama with `qwen3.5:4b`. Set `LLM_ENABLED=true` in `.env` to use it for occasional high-level decisions. The deterministic planner still runs if the model is down.
