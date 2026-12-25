# Free solo run: Atlas on this PC's own model

The solo run of [DEMO-RUNBOOK.md](DEMO-RUNBOOK.md) with a model that Ollama runs on this PC. No key, no approval, $0.
**Not yet tried** with a real model or a real server: so far it was only tested against a stand-in for Ollama.

**Before you start**

- It joins a real Paper server, so it still needs the owner's OK on issue #81 first. Free does not change that.
- Do not run it while E4 or a benchmark is running, and do not update or restart Ollama then. They share the graphics card, so
  both would slow down and the benchmark's numbers would be wrong.

**Which model:** `qwen3.5:9b`. It is about 6.6 GB, so it should fit the 16 GB card with room for the prompt, and it is
the project's default. This is a choice on paper: nobody has measured its speed or how well it plays here. `qwen3.5:4b` is
the smaller one to try if the first is too slow.

Use one Command Prompt window, in the project folder.

1. Check Ollama and the model. The version must be 0.18 or newer, and the list must show `qwen3.5:9b`:

   ```bat
   ollama -v
   ollama list
   ```

   If the model is missing: `ollama pull qwen3.5:9b`.

2. Do sections 0 and 1 of the runbook, and start Paper with `server\start.bat`. Wait for its `Done` line.
3. Copy the file:

   ```bat
   pnpm install
   copy demo\demo-solo-local.example.json demo\demo-solo-local.json
   ```

4. The server pre-check. It connects Atlas and calls no model:

   ```bat
   pnpm demo:place demo/demo-solo-local.json
   ```

   It worked when it prints `Placement mode: all 1 citizens are connected and idle.` Put Atlas on dry land now, with the
   lines for Atlas and site A in section 3 of the runbook. Then press Ctrl+C.

5. Start:

   ```bat
   start-demo.bat demo/demo-solo-local.json
   ```

   It first asks Ollama for the model and stops with the reason if something is wrong. Then wait for `Simulation ready`.
   Atlas stands still for about the first minute. Watch it at http://127.0.0.1:3000.

6. It stops by itself after 20 minutes. Ctrl+C stops it earlier.
7. Make the report, which prints in this window:

   ```bat
   pnpm report data/demo/solo-free-1/civilization.sqlite
   ```

   Everything the run printed is in `data\demo\solo-free-1\console.log`.

8. For another run, change `runId` in the file and use that name in step 7.

**If it goes wrong**

- `Ollama is not running`: open the Ollama app and start again.
- `no local model`: do step 1 again. The name in the file must match the list exactly.
- `gave no answer within 45 seconds`: the model is too slow or still loading. Atlas carries on and asks again at the
  next decision. If it keeps happening, stop, and use `qwen3.5:4b` with a new `runId`. While it runs, `ollama ps` should
  say `100% GPU`.

**What keeps it free**

- Only an address on this PC is accepted, and names of Ollama's hosted models (`:cloud`, `-cloud`) are refused.
- Every request asks for the model as `name:local`, which makes Ollama itself refuse to pass it on to its cloud.
- There is no fallback. The file is refused if it has a key, a paid citizen, a paid approval or a spend limit above $0.
- To turn off Ollama's cloud completely as well, set `OLLAMA_NO_CLOUD=1` in Windows and restart Ollama.

The prompt is never cut without notice: the run asks Ollama for 16,512 tokens of room, refuses to send a prompt that
might not fit, and tells Ollama to answer with an error instead of cutting.
