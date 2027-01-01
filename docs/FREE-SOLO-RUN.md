# Free solo run: Atlas on this PC's own model

The solo run of [DEMO-RUNBOOK.md](DEMO-RUNBOOK.md) with a model that Ollama runs on this PC. No key, no approval, $0.
**Not yet tried** with a real model or a real server: so far it was only tested against a stand-in for Ollama.

**Before you start**

- It joins a real Paper server, so it still needs the owner's OK on issue #81 first. Free does not change that.
- Do not run it while E4 or a benchmark is running, and do not update or restart Ollama then. They share the graphics card, so
  both would slow down and the benchmark's numbers would be wrong.

**Which model:** Hermes 4 14B at Q4_K_M, the owner's choice. Nous Research made it, from Qwen3-14B. In Ollama it is
`hf.co/bartowski/NousResearch_Hermes-4-14B-GGUF:Q4_K_M`: a conversion by bartowski, because no conversion by Nous
Research itself was found. The fallback is `qwen3.5:9b`. Nobody has measured the speed of either here, or how well they play.
In a simpler text-only world this model often repeated choices that failed: see [LOCAL-MODEL-FINDINGS.md](LOCAL-MODEL-FINDINGS.md).

- **Memory:** the file is about 9 GB, and the 16,512 tokens of room this run asks for add about 2.7 GB. With some working
  space that is roughly 13 GB, so it should fit the 16 GB card if no other program uses much of it.
- **Room for the prompt:** the model can hold 40,960 tokens.
- **Thinking:** Hermes 4 thinks only when asked to. The run asks for thinking off, so it should answer straight away.

Use one Command Prompt window, in the project folder.

1. Check Ollama and the model. `ollama -v` prints the version, which must be 0.32 or newer. The list must show
   `hf.co/bartowski/NousResearch_Hermes-4-14B-GGUF:Q4_K_M`:

   ```bat
   ollama -v
   ollama list
   ```

   If the version is older, first make sure that no benchmark and no E4 run is using Ollama, because updating restarts it.
   Then click the Ollama icon in the taskbar and "Restart to update", or install the latest from https://ollama.com/download,
   and check `ollama -v` again. Versions before 0.31.2 do not hold the fallback, Qwen 3.5, to the answer format this run asks for, so
   Atlas could lose many decisions. They would still cost nothing.

   If the model is missing, download it. It is about 9 GB:

   ```bat
   ollama pull hf.co/bartowski/NousResearch_Hermes-4-14B-GGUF:Q4_K_M
   ```

   **Fallback:** if that download fails or the model is too slow, run `ollama pull qwen3.5:9b` (about 6.6 GB). Then, in the
   file from step 3, change `model` to `qwen3.5:9b` and `runId` to a new name.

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
   lines for Atlas and site A in section 3 of the runbook. Then press Ctrl+C, wait for it to
   exit, and type this in the Paper window. Without it the run stays on `peaceful`, with no hostile mobs:

   ```
   difficulty easy
   time set day
   ```

5. Start:

   ```bat
   start-demo.bat demo/demo-solo-local.json
   ```

   It first checks Ollama's version and the model, then prints `Loading the model.` and waits up to 5 minutes for it. If
   something is wrong it stops with the reason, and Atlas does not join. Then wait for `Simulation ready`.
   Atlas stands still for about the first minute. Watch it at http://127.0.0.1:3000.

6. It stops by itself after 20 minutes. Ctrl+C stops it earlier. If Windows asks "Terminate batch job (Y/N)?", answer
   `Y` once the program has finished. Step 5 again carries on with the same run until its 20 minutes are over, counted
   from the first start. After that it says `has already ended`: do step 8.
7. Make the report, which prints in this window:

   ```bat
   pnpm report data/demo/solo-free-1/civilization.sqlite
   ```

   `Why there was no decision` counts the times Atlas got no usable answer. Everything the run printed is in `data\demo\solo-free-1\console.log`.

8. For another run, change `runId` in the file and use that name in step 7.

**If it goes wrong**

- `Ollama is not running`: open the Ollama app and start again.
- `is too old`: update Ollama, as in step 1.
- `did not load ... within 5 minutes`, or an error about memory: close other programs that use the graphics card and start
  again, or use the fallback of step 1.
- `closed the connection before it answered`: Ollama stopped or crashed during the run. Open the Ollama app again. Atlas
  carries on and asks again at the next decision, so the run does not have to be restarted.
- `No JSON object`, `Garbage JSON` or `failed decision validation`: the model gave a useless answer, for example an action
  that does not exist. It is dropped and Atlas asks again at the next decision. Many of them mean the model does not suit.
- `no local model`: do step 1 again. The name in the file must match the list exactly, with `hf.co/` and `:Q4_K_M`.
- `gave no answer within 45 seconds`: the model is too slow. Atlas carries on and asks again at the
  next decision. If it keeps happening, stop, and use the fallback of step 1. While it runs, `ollama ps` should
  say `100% GPU`.

**What keeps it free**

- Only an address on this PC is accepted, and names of Ollama's hosted models (`:cloud`, `-cloud`) are refused.
- Every request asks for the model as `name:local`, which makes Ollama itself refuse to pass it on to its cloud.
- There is no fallback. The file is refused if it has a key, a paid citizen, a paid approval or a spend limit above $0.
- To turn off Ollama's cloud completely as well, set `OLLAMA_NO_CLOUD=1` in Windows and restart Ollama.

The prompt is never cut without notice: the run asks Ollama for 16,512 tokens of room, refuses to send a prompt that
might not fit, and tells Ollama to answer with an error instead of cutting.
