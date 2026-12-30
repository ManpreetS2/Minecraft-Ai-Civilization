# Demo runbook: one, two or four citizens

Windows, or a Mac for the solo run. For the solo run there is one command for both (see "The solo run with one command"). You type every command below yourself; nothing here is run for you. **Not yet proven
live:** these steps have not been tried against a real server or a real model provider.

For your first run, do section 0, section 1 and then only **A solo run** in section 2. The rest is for the trial with two
citizens and the demo with four.

## 0. First-time setup (once per PC)

1. Install a Java 21 JDK (for example Temurin 21), Node.js 22.14 or newer (not 23.0 to 23.5), and Git. Then install
   the pnpm version this project uses: `npm install -g pnpm@10.13.1`.
2. Open a new Command Prompt and check `java -version`, `node -v` and `pnpm -v`.
3. Clone the repository. Run the commands below from its top folder.
4. Download Paper 1.21.11 build 132 from https://papermc.io/downloads/paper?version=1.21.11 and save
   it as `server\paper.jar`.
5. `copy server\server.properties.example server\server.properties` (skip this if you already have
   one, and check the settings in section 1 instead).
6. Run `server\start.bat`. The first start stops by itself and creates `server\eula.txt`.
7. Read the Minecraft EULA (https://aka.ms/MinecraftEULA). Only if you agree to it, change
   `eula=false` to `eula=true` in `server\eula.txt` yourself. Nothing in this project does it for you,
   except `scripts/solo-run.sh`, which asks you first (see "The solo run with one command").

Two things you may see on Windows:

- PowerShell may refuse to run `pnpm` with "running scripts is disabled on this system". Use Command
  Prompt, or type `pnpm.cmd` in place of `pnpm`.
- Ctrl+C on a `pnpm` or `.bat` command may ask "Terminate batch job (Y/N)?". Answer `Y` once the
  program has finished shutting down.

### The solo run with one command (Windows or a Mac)

**On Windows, use Git Bash.** It comes with Git: open the project folder in Explorer, right-click an empty spot and choose "Open Git
Bash here" (Windows 11: first "Show more options"). Command Prompt and PowerShell do not work for this. The free rehearsal below has
worked on Windows 11 with a real Paper server; the paid run has only been tested there with stand-ins. To paste in
Git Bash, press Shift+Insert or right-click and choose "Paste"; Ctrl+V does not paste there.

**On a Mac, use the Terminal app.** Nothing here has been tried on one.

**First, a free rehearsal.** Do steps 1 to 4 above. Then, in the project folder:

```bash
scripts/solo-run.sh --rehearsal ~/Downloads/paper-1.21.11-132.jar
```

`~/Downloads` is your own Downloads folder, on Windows too. Without a file name it takes `server/paper.jar`. For another folder on
Windows, put the path in quotes: `"C:\My files\paper.jar"`.

It asks only about the Minecraft EULA. It starts Paper with a throwaway world, puts Atlas in, checks the ground, stops everything,
deletes the world and lists what worked. Every start downloads Minecraft's server file (55 MB), unless Paper ran before in the folder
of your Paper file and left it in `cache`. It takes no approval and no key, ignores a key that is already set, and uses no AI. If
something fails, the reason is above the list, and Paper's log is kept if Paper was the problem. Go on when it says
`Everything worked`.

**The short way: one command for the real solo run. This spends money** (about $0.01, at most $0.25). Get a key (step 1 of "The
real solo run"). Then, in the project folder:

```bash
scripts/solo-run.sh ~/Downloads/paper-1.21.11-132.jar
```

- It first asks whether you agree to the Minecraft EULA: type `yes`. It does not ask when an `eula.txt` next to the Paper file
  already says `eula=true`.
- It then shows the name of the new run. Type that name to approve this one run. Then paste the key; nothing shows while you
  paste. Anything else you type starts nothing; only after an empty line does it ask for the key again (five tries).
- To stop at one of these questions, press Ctrl+C, and then Enter if nothing happens.
- Before it asks anything, it checks your Node.js version and that `demo/demo-solo.example.json` still says what it tells you:
  Claude Haiku 5.5, 20 minutes, 40 requests, $0.25. If you changed that file, it stops. For other limits, use the long way.
- It then does the rest: a new world in a throwaway folder at 127.0.0.1, Atlas in it, `demo/demo-solo.json` with your approval
  (30 minutes, 40 requests), the 20-minute run, and the report. It keeps a Mac awake, but leave the lid open. It does not keep
  Windows awake: if your PC goes to sleep within half an hour, turn that off first in Settings > System > Power.
- Stop it with Ctrl+C in its own window and wait for "world deleted". Closing the window works too, but takes about a minute.
- It stops before the paid part if Atlas does not stand on dry land (in water or water plants). Start it again for another world.
- At the end it stops the server and deletes the world, or tells you which folder to delete yourself. The run and `report.txt` stay in `data/demo/<name>/`. An earlier
  `demo/demo-solo.json` of yours is moved there too.
- If Paper stops by itself, the run ends too, with the report. Paper's log is then kept as `server.log` in the same folder.
- It refuses a second start on the same computer while one is going. It never resumes: after Ctrl+C, the next start is a new run,
  with its own approval and its own $0.25.

**The long way on a Mac.** Install Java 21, Node.js, pnpm and Git as above, with their Mac versions. Then type these in place of the Windows commands:

| Windows                              | Mac                                                        |
| ------------------------------------ | ---------------------------------------------------------- |
| `copy a\b.json a\c.json`             | `cp a/b.json a/c.json`                                     |
| `server\start.bat`                   | `(cd server && java -Xms4G -Xmx4G -jar paper.jar --nogui)` |
| `start-demo.bat demo/demo-solo.json` | `pnpm demo:start demo/demo-solo.json`                      |
| `set NAME=value`                     | `export NAME=value`                                        |
| `notepad demo\demo-solo.json`        | `open -e demo/demo-solo.json`                              |

Paths use `/`, so Paper goes in `server/paper.jar`. All `pnpm` commands are the same. In TextEdit, type plain `"` marks: turn off
Edit > Substitutions > Smart Quotes first. A Mac that goes to sleep stops the run's work, so keep the lid open and run
`caffeinate -d` in another Terminal window until you are done.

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
  time; after that it is refused. Unfinished runs on a removed model cannot resume; choose a new runId.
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

**The 1v1 trial.** `project.md` puts one GPT against one Claude before the four-citizen demo. It is also the
smallest first paid run. Copy its file instead and name it in every command:

```bat
copy demo\demo-1v1.example.json demo\demo-1v1.json
```

Do not start anything yet. Set `paidRequests` in `demo\demo-1v1.json` as above, then follow sections
3 and 4 with these changes: place with `pnpm demo:place demo/demo-1v1.json`, set
`CIV_APPROVE_PAID_RUN` to `trial-1v1-1`, start with `start-demo.bat demo/demo-1v1.json` (in
PowerShell, `.\start-demo.bat demo/demo-1v1.json`), and use `trial-1v1-1` wherever section 4 says
`rehearsal-1`.

Its citizens are Atlas (site A) and Theo (site B); skip Maya and Ava below. It runs 20 minutes, with at
most 80 requests and $2. Those three limits were our choice; `project.md` gives no numbers. Its `runId` is `trial-1v1-1`.

**A solo run.** One citizen (Atlas, Claude), no community, 20 minutes, at most 40 requests and $0.25.

First, the free placement check. It calls no model, needs no key and costs nothing:

1. Finish section 0, and section 1 up to starting Paper. In the Paper window, wait for the line that starts with `Done`.
2. In a second Command Prompt, in the project folder:

   ```bat
   pnpm install
   copy demo\demo-solo.example.json demo\demo-solo.json
   ```

3. Leave `"paidRequests": null` in `demo\demo-solo.json`. Placement does not need it, and nothing can be spent.
4. Connect Atlas. Always give the solo file name; without it, the four-citizen file is used:

   ```bat
   pnpm demo:place demo/demo-solo.json
   ```

5. It worked when it prints `Placement mode: all 1 citizens are connected and idle. No model is called.` Atlas
   stands still. In the Paper window, `data get entity Atlas Pos` shows where.
6. Press Ctrl+C in the second window. That ends the check.

If it prints `Atlas did not spawn: Disconnected before spawn: connection-refused`, Paper is usually not ready yet.
Wait for its `Done` line, then repeat step 4.

For a free run with a model on your own PC, go to [FREE-SOLO-RUN.md](FREE-SOLO-RUN.md) instead of the next part.

**The real solo run. This spends money.** It uses Claude Haiku 5.5. The run stops asking before it could pass $0.25 by the
prices in the code, which matched Anthropic's price page on 2026-12-26. Do every step in one window, in the project folder:
Command Prompt on Windows (not PowerShell, where `set` does nothing), Terminal on a Mac.

| Length                   | Requests  | Likely cost | If every answer is as long as allowed |
| ------------------------ | --------- | ----------- | ------------------------------------- |
| 20 minutes (the example) | about 22  | about $0.01 | about $0.04                           |
| 30 minutes               | about 33  | about $0.02 | about $0.05                           |
| 60 minutes               | about 65  | about $0.03 | about $0.10                           |
| 120 minutes              | about 130 | about $0.06 | about $0.20                           |

This is an estimate, not a measurement. It comes from offline rehearsals: about 1.1 requests a minute of about 4,000 bytes each,
counted as 2,000 input tokens. The 500 output tokens for each answer are a guess. A real world can make the prompts longer.

For a longer run, change `runMinutes` and all three request limits: `maxRequestsPerRun`, `maxRequests` under `limits`, and
`maxRequests` under `paidRequests`. Use 80 for 60 minutes and 150 for 120. Leave both `spendAllowanceUsd` at 0.25.

1. Get an API key from the Claude Console (`sk-ant-api...`, or a personal `sk-ant-usr...`), scoped to **one workspace**, in an account with credit. Max, Ultra
   and Team plans include monthly API credit, but you must first claim it on claude.ai under Settings > Billing. As a second
   safety net, give that workspace its own small spend limit in the Console.
2. Pick a start on dry land and put Atlas there: section 3, with only the lines for Atlas and site A, and
   `pnpm demo:place demo/demo-solo.json` as the command. Finish it, including Ctrl+C and `difficulty easy`.
3. Print a time one hour from now, in UTC. For a longer run, use the run's length plus half an hour.

   Windows:

   ```bat
   powershell -Command "(Get-Date).ToUniversalTime().AddHours(1).ToString('s') + 'Z'"
   ```

   Mac:

   ```bash
   date -u -v+1H +%Y-%m-%dT%H:%M:%SZ
   ```

4. Open the file with `notepad demo\demo-solo.json` (Mac: `open -e demo/demo-solo.json`). Replace `"paidRequests": null,` with
   this, using your own words and the time you just printed. Keep the comma at the end:

   ```json
   "paidRequests": {
     "ownerApprovalReference": "approved by me, today's date",
     "maxRequests": 40,
     "expiresAt": "2027-01-01T20:00:00Z"
   },
   ```

5. Set the key, approve this one run, and start. No spaces around `=`.

   Windows:

   ```bat
   set DEMO_KEY_ATLAS=your-key
   set CIV_APPROVE_PAID_RUN=solo-1
   start-demo.bat demo/demo-solo.json
   ```

   Mac. Type the first line alone, then paste the key and press Enter. Nothing shows while you paste, and the key does not end
   up in the Terminal's history file:

   ```bash
   read -rs DEMO_KEY_ATLAS
   ```

   ```bash
   export DEMO_KEY_ATLAS
   export CIV_APPROVE_PAID_RUN=solo-1
   pnpm demo:start demo/demo-solo.json
   ```

   Instead of typing the key, you can keep it in your own `.env` file as `DEMO_KEY_ATLAS=your-key`. The approval works only
   when typed here. In `.env` it is ignored on purpose.

6. Wait for `Simulation ready`. Atlas stands still for about the first minute: that is the pause before its first
   decision. Watch it at http://127.0.0.1:3000 on the same computer.
7. If you change anything in the game by hand, note it from a second window: `pnpm demo:note solo-1 "what you did"`.
8. It stops by itself after 20 minutes. Ctrl+C stops it earlier. Then make the report:

   ```bat
   pnpm report data/demo/solo-1/civilization.sqlite
   ```

9. For another run, change `runId` in the file (for example to `solo-2`), use that name in `CIV_APPROVE_PAID_RUN` and in
   the commands above, and set a new `expiresAt`. A run that has ended cannot be started again.

**One approval, one computer.** Two starts of `solo-1` at once in the same project folder cannot both run: the second is
refused. Stopping, crashing and starting again keeps the count and the cost. But the record is in `data/demo/solo-1` in that
folder. A Mac and a PC, or two copies of the project, do not know about each other, and each could spend its own $0.25. So
approve a run in one place only, and never delete that folder to start again.

To use GPT, change `family` and `model`, remove `effort`, and use an OpenAI key.

**If the solo run goes wrong**

- `What to do: ...` after `Atlas got no decision from its model`: do that. The run does not stop by itself for these.
- `paid requests are OFF (...)`: nothing was sent. The reason is in the brackets: step 4 was not saved, the time in
  `expiresAt` has passed, or `CIV_APPROVE_PAID_RUN` was not set in this window or does not match `runId`.
- `Paper is not reachable`: start Paper, wait for `Done`, then start again.
- `already in use` with a port number: another program uses the dashboard's port. Type `set DASHBOARD_PORT=3988` (Mac: `export`) and start again; the dashboard is
  then at http://127.0.0.1:3988.
- Atlas still does nothing after two minutes: look at the events on the dashboard. `could not get a high-level decision`
  comes with the reason, and the demo window shows it too. A wrong key (`401`), no credit (`credit_balance_too_low` or `402`), your own
  limit in the Console (`own_spend_limit_reached`),
  a busy Claude (`429`, `529`) and a key for the whole organization (`key_has_no_workspace`) each have their own line.
  Starting the same `solo-1` again within its 20 minutes
  resumes it, with the requests already used still counted.

### Keys

Claude citizens need a Claude Console API key (`sk-ant-api...`, or a personal `sk-ant-usr...`) scoped to one workspace.
Subscription and OAuth tokens (`sk-ant-oat...`) and admin keys are refused. `ANTHROPIC_CUSTOM_HEADERS` must not be set.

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

The console can only move, clear and inspect a citizen who is online. **Placement mode** connects
all four and does nothing else: no model calls, no planner, no database, no keys or paid approval
needed. They stand still until you press Ctrl+C.

```
pnpm demo:place
```

(`pnpm demo:place other.json` uses another demo file.)

When it says all four are connected, type in the Paper console. `peaceful` stops mobs hurting them
while they stand idle.

```
difficulty peaceful
spawnpoint Atlas AX AY AZ
spawnpoint Maya  AX AY AZ
spawnpoint Theo  BX BY BZ
spawnpoint Ava   BX BY BZ
tp Atlas AX AY AZ
tp Maya  AX AY AZ
tp Theo  BX BY BZ
tp Ava   BX BY BZ
```

Then, **for each of the four names** (shown for Atlas):

```
clear Atlas
effect clear Atlas
effect give Atlas minecraft:instant_health 1 5
effect give Atlas minecraft:saturation 1 20
xp set Atlas 0 levels
xp set Atlas 0 points
data get entity Atlas Inventory
data get entity Atlas equipment
data get entity Atlas Health
data get entity Atlas foodLevel
data get entity Atlas Pos
```

Expect an empty inventory (`[]`), no equipment (empty or "Found no elements"), health `20.0f`, food
`20` and a position at its site. Press Ctrl+C in the demo window, wait for it to exit, then:

```
difficulty easy
time set day
```

The server keeps each citizen's position, pack and spawn point, so the real run starts there.

## 4. Run

In **Command Prompt** (cmd):

```bat
set CIV_APPROVE_PAID_RUN=rehearsal-1
start-demo.bat
```

In **PowerShell** (where `set X=Y` does nothing):

```powershell
$env:CIV_APPROVE_PAID_RUN = "rehearsal-1"
.\start-demo.bat
```

Use the `runId` from `demo.json` in place of `rehearsal-1`. The variable lasts for that window only.
`start-demo.bat other.json` uses another demo file.

As soon as it prints "Simulation ready", check each citizen in the Paper console:

```
data get entity Atlas Inventory
data get entity Atlas Health
data get entity Atlas foodLevel
data get entity Atlas XpLevel
data get entity Atlas Pos
```

Citizens are already acting, so something they picked up since starting is theirs. Anything left
from before the run is not: reset it with the commands of section 3 and **record it as an
intervention**. The same applies to any `tp`, `effect` or `give` during the run. In a second window
in the project folder:

```
pnpm demo:note rehearsal-1 "tp Atlas to site A: stuck in a tree"
```

The note goes into that run's report with the time you wrote it. Citizens never see it. Notes made
after the run count too. Changes made before the run (section 3) belong there as well: note them once
the run has started.

Each citizen's start position, biome, health, food and inventory are read just before the first
decision and put in the report. Anyone not starting empty is marked `NOT EMPTY`.

The demo refuses to start unless every citizen in the file spawns. It stops by itself after `runMinutes`
(default 60) and prints each citizen's requests, tokens and estimated cost. Ctrl+C stops it early.
A restarted run is not an uninterrupted 60 minutes: record it as a restart. A restart keeps the
spending and the approval's request count, and needs the same citizens.

`"groupBuildings": true` in the demo file (off by default, leave it out of the first solo and 1v1 runs) offers
members of a group `build_community_shelter`: a shelter they choose to build for the group, whose chest every current
member may use. Without it no citizen is told of such a choice.

After the run type `stop` in the Paper console. For the report:

```
pnpm report data/demo/rehearsal-1/civilization.sqlite
```

To check afterwards what happened, two more records are kept on your PC and never shown to a citizen:

- `data\demo\<runId>\console.log`: everything the demo window printed, with keys removed. A resumed run adds to it.
- `prompt` and `system_prompt` in the `llm_calls` table of `civilization.sqlite`: the exact text of each request sent.
