# First demo runbook (2 GPT + 2 Claude, 60 minutes)

Windows. You type every command below yourself; nothing here is run for you. **Not yet proven
live:** these steps have not been tried against a real server or a real model provider.

## 1. Before the server starts

- Use a new world for the run (see `server/README.md`). Do not reuse one that has builds or chests.
- In `server\server.properties`: `spawn-protection=0`, `difficulty=easy`, `gamemode=survival`,
  `online-mode=false`, `server-ip=127.0.0.1`.
- Start Paper yourself (`server\start.bat`). The demo does not start or stop it.

## 2. Demo file

```bat
pnpm install
copy demo\demo.example.json demo\demo.json
```

- `runId`: a new one for every run. Its database, spend accounting and lock are in
  `data\demo\<runId>\`. Starting the same `runId` again **resumes** that run until its original end
  time; after that it is refused.
- `citizens`: the user name, model, key variable and spend limit of each citizen.
- `spend`: the ceiling for the whole run, which a restart does not reset.
- `paidRequests`: `null` means off, and nothing starts. To spend money:

```json
"paidRequests": {
  "ownerApprovalReference": "who approved this run and when",
  "maxRequests": 300,
  "expiresAt": "2027-01-01T20:00:00Z"
}
```

`maxRequests` counts every attempt by all four citizens. Set `expiresAt` (UTC) about 90 minutes
after you plan to start: no request is sent after it.

Claude citizens need a Claude Console API key (`sk-ant-api...`) scoped to one workspace.
Subscription and OAuth tokens are refused. `ANTHROPIC_CUSTOM_HEADERS` must not be set.

Keys go in the environment (or your own `.env`) under the names in `credential.env`. Never put a key
in the demo file.

## 3. Two start sites (Paper console)

Pick two natural spots about 120-200 blocks apart, on dry land, with similar trees and animals. Join
as an observer (`127.0.0.1:25565`) to choose them, then `op <your-name>` and `gamemode spectator`.
Write down both coordinates. Below, `AX AY AZ` is site A and `BX BY BZ` is site B; `AY` is the block
above the ground.

```
gamerule keep_inventory false
time set day
```

(Before 1.21.11 the rule was called `keepInventory`.)

A citizen must have joined once before the console can move it or clear it. So start the demo once
as a throwaway run with a different `runId` (for example `placement`), wait for all four to spawn,
type the commands below, then stop it with Ctrl+C.

```
spawnpoint Atlas AX AY AZ
spawnpoint Maya  AX AY AZ
spawnpoint Theo  BX BY BZ
spawnpoint Ava   BX BY BZ
tp Atlas AX AY AZ
tp Maya  AX AY AZ
tp Theo  BX BY BZ
tp Ava   BX BY BZ
clear Atlas
clear Maya
clear Theo
clear Ava
```

The throwaway run needs paid approval too, and may make model calls; stop it as soon as the commands
are typed. The server remembers positions and spawn points in the world, so the real run starts
there. Run `clear` for all four again if anything was picked up, and check with
`data get entity Atlas Inventory` (expect `[]`).

A citizen keeps the position it had when the placement run stopped, so it may have walked away from
its site. At the start of the real run check `data get entity Atlas Pos` (and the other three); if
you `tp` anyone again, record it as an intervention.

## 4. Run

```bat
set CIV_APPROVE_PAID_RUN=<runId from demo.json>
start-demo.bat
```

`start-demo.bat other.json` uses another demo file. The variable lasts for that console window only.

The demo refuses to start unless all four citizens spawn. It stops by itself after `runMinutes`
(default 60) and prints each citizen's requests, tokens and estimated cost. Ctrl+C stops it early.
A restarted run is not an uninterrupted 60 minutes: record it as a restart.

After the run type `stop` in the Paper console.
