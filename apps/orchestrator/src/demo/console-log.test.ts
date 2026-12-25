import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveFromRoot } from "@civ/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { copyConsoleTo, secretsIn } from "./console-log.js";

const disk = vi.hoisted(() => ({ full: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const writeSync = (...args: [number, Buffer, number]) => {
    if (disk.full) throw new Error("ENOSPC: no space left on device");
    return real.writeSync(...args);
  };
  return { ...real, writeSync };
});

let dir: string;
let path: string;
beforeEach(() => {
  disk.full = false;
  dir = mkdtempSync(join(tmpdir(), "civ-console-"));
  path = join(dir, "run-1", "console.log");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function screen() {
  const shown: string[] = [];
  const stream = {
    write: (chunk: unknown) => {
      shown.push(String(chunk));
      return true;
    },
  } as unknown as Pick<NodeJS.WriteStream, "write">;
  return { shown, stream };
}

function start(secrets: string[] = []) {
  const out = screen();
  const err = screen();
  const close = copyConsoleTo({
    path,
    secrets,
    out: out.stream,
    err: err.stream,
    proc: new EventEmitter() as never,
  });
  return { out, err, close };
}

describe("demo console log", () => {
  it("copies both streams, and a resumed run adds to the same file", () => {
    const first = start();
    first.out.stream.write("one\n");
    first.err.stream.write(Buffer.from("two\n"));
    first.close();
    first.out.stream.write("after close\n");
    const second = start();
    second.out.stream.write("three\n");
    second.close();
    expect(first.out.shown).toEqual(["one\n", "after close\n"]);
    const log = readFileSync(path, "utf8");
    expect(log).toMatch(/demo launch.*\none\ntwo\n\n--- demo launch.*\nthree\n$/s);
  });

  it("removes keys: those of the demo file, others in the environment, and anything key-shaped", () => {
    const env = {
      DEMO_KEY_ATLAS: "fake-key-1",
      MINECRAFT_PASSWORD: "hunter2-hunter2",
      ANTHROPIC_CUSTOM_HEADERS: "x-extra: abcdef",
      CIV_APPROVE_PAID_RUN: "solo-1",
      EMPTY_KEY: "",
    };
    const secrets = secretsIn(env, ["DEMO_KEY_ATLAS"]);
    const { out, close } = start(secrets);
    out.stream.write(
      "fake-key-1 hunter2-hunter2 x-extra: abcdef sk-ant-api03-abcdefghijklmnop Bearer abcdefghij solo-1\n",
    );
    close();
    const line = readFileSync(path, "utf8").trim().split("\n").at(-1);
    expect(line).toBe("[REDACTED] [REDACTED] [REDACTED] [REDACTED] Bearer [REDACTED] solo-1");
  });

  it("lets the run go on when the file cannot be opened", () => {
    // A file where the run's folder should be.
    writeFileSync(join(dir, "run-1"), "");
    const { out, err, close } = start();
    expect(out.stream.write("still here\n")).toBe(true);
    expect(out.shown).toEqual(["still here\n"]);
    expect(err.shown.join("")).toContain("Console log not kept");
    close();
  });

  it("lets the run go on when the file is lost halfway, and says so once", () => {
    const { out, err } = start();
    disk.full = true;
    out.stream.write("a\n");
    out.stream.write("b\n");
    expect(out.shown).toEqual(["a\n", "b\n"]);
    expect(err.shown).toHaveLength(1);
    expect(err.shown[0]).toContain("Console log stopped");
  });

  it.each([
    ["an exit straight after a line", `console.log("last words"); process.exit(3);`, 3],
    ["an error nobody handles", `throw new Error("last words");`, 1],
    ["a promise nobody handles", `void Promise.reject(new Error("last words"));`, 1],
  ])(
    "keeps the last lines of a real process: %s",
    (_name, crash, status) => {
      const script = join(dir, "crash.ts");
      const module = pathToFileURL(resolveFromRoot("apps/orchestrator/src/demo/console-log.ts"));
      writeFileSync(
        script,
        `import { copyConsoleTo } from ${JSON.stringify(module.href)};
         copyConsoleTo({ path: ${JSON.stringify(path)}, secrets: ["last words"] });
         ${crash}`,
      );
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          pathToFileURL(resolveFromRoot("node_modules/tsx/dist/loader.mjs")).href,
          script,
        ],
        { cwd: resolveFromRoot("."), encoding: "utf8" },
      );
      expect(child.status, child.stderr).toBe(status);
      const log = readFileSync(path, "utf8");
      expect(log.match(/\[REDACTED\]/g)).toHaveLength(1);
    },
    30_000,
  );
});
