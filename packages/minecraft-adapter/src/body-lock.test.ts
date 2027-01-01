import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { workspaceRoot } from "@civ/shared";
import { BodyLock, DuplicateBodyError, pidAlive } from "./body-lock.js";

describe("pidAlive", () => {
  it("reports the current process as alive", () => {
    expect(pidAlive(process.pid)).toBe(true);
  });

  it("reports a likely-dead pid as not alive", () => {
    expect(pidAlive(999_999_999)).toBe(false);
  });
});

describe("body lock", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "civ-body-lock-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Another program that tries for Atlas, says "held" or "refused", and keeps what it got. */
  const contender = async () => {
    const module = JSON.stringify(new URL("./body-lock.ts", import.meta.url).href);
    const code =
      `import(${module}).then(({ BodyLock }) => { try { new BodyLock("Atlas", process.argv[1]).acquire(); ` +
      `console.log("held"); } catch (e) { console.log(e.name === "DuplicateBodyError" ? "refused" : String(e)); } ` +
      `setInterval(() => {}, 1000); });`;
    const child = spawn(process.execPath, ["--import", "tsx", "-e", code, dir], {
      cwd: workspaceRoot(),
      stdio: ["ignore", "pipe", "inherit"],
    });
    const [said] = (await once(child.stdout, "data")) as [Buffer];
    const kill = async () => {
      const gone = once(child, "exit");
      child.kill("SIGKILL");
      await gone;
    };
    return { said: said.toString().trim(), pid: child.pid!, kill };
  };

  it("is free after a crash, even when another program now has the old process id", async () => {
    const crashed = await contender();
    expect(crashed.said).toBe("held");
    await crashed.kill();
    // Process ids are reused. Whatever file still names the crashed run now names a live program.
    const left = join(dir, "atlas.lock");
    if (existsSync(left)) writeFileSync(left, String(process.ppid));

    const lock = new BodyLock("Atlas", dir);
    expect(() => lock.acquire()).not.toThrow();
    lock.release();
  }, 60_000);

  it("lets exactly one of several programs starting together have a citizen", async () => {
    const starters = await Promise.all([contender(), contender(), contender()]);
    try {
      expect(starters.map((s) => s.said).sort()).toEqual(["held", "refused", "refused"]);
      expect(() => new BodyLock("Atlas", dir).acquire()).toThrow(DuplicateBodyError);
      const other = new BodyLock("Maya", dir);
      other.acquire();
      other.release();
    } finally {
      await Promise.all(starters.map((s) => s.kill()));
    }
  }, 60_000);

  it("can be taken again by its holder, and by the next one once released", () => {
    const first = new BodyLock("Atlas", dir);
    first.acquire();
    first.acquire();
    const second = new BodyLock("Atlas", dir);
    expect(() => second.acquire()).toThrow(DuplicateBodyError);
    second.release();
    expect(() => second.acquire()).toThrow(DuplicateBodyError);
    first.release();
    second.acquire();
    second.release();
  }, 60_000);

  it("respects a file from an older version while the program it names is alive", () => {
    const old = join(dir, "atlas.lock");
    writeFileSync(old, String(process.ppid));
    const lock = new BodyLock("Atlas", dir);
    expect(() => lock.acquire()).toThrow(/atlas\.lock/);
    writeFileSync(old, "999999999");
    lock.acquire();
    expect(existsSync(old)).toBe(false);
    lock.release();
  });
});
