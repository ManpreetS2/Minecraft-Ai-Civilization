import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceRoot } from "@civ/shared";
import { acquireRunLock } from "./run-lock.js";

let dir: string;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "civ-lock-"));
  path = join(dir, "nested", "run.lock");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A separate process that tries for the lock, says "held" or "refused", and keeps what it got. */
async function contender() {
  const module = JSON.stringify(new URL("./run-lock.ts", import.meta.url).href);
  const code =
    `import(${module}).then(({ acquireRunLock }) => {` +
    `console.log(acquireRunLock(process.argv[1]) ? "held" : "refused"); setInterval(() => {}, 1000); });`;
  const child = spawn(process.execPath, ["--import", "tsx", "-e", code, path], {
    cwd: workspaceRoot(),
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [said] = (await once(child.stdout, "data")) as [Buffer];
  const kill = async () => {
    const gone = once(child, "exit");
    child.kill("SIGKILL");
    await gone;
  };
  return { said: said.toString().trim(), kill };
}

describe("run lock", () => {
  it("refuses a second holder in the same process until it is released", () => {
    const release = acquireRunLock(path)!;
    expect(acquireRunLock(path)).toBeUndefined();
    release();
    const again = acquireRunLock(path);
    expect(again).toBeDefined();
    again!();
  });

  it("gives a crashed holder's lock to exactly one of several processes starting together", async () => {
    const crashed = await contender();
    expect(crashed.said).toBe("held");
    expect(acquireRunLock(path)).toBeUndefined();
    await crashed.kill();

    const starters = await Promise.all([contender(), contender(), contender()]);
    try {
      expect(starters.map((s) => s.said).sort()).toEqual(["held", "refused", "refused"]);
    } finally {
      await Promise.all(starters.map((s) => s.kill()));
    }
  }, 60_000);
});
