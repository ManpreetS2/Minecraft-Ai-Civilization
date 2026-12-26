/** The time limit of the smoke scripts, tried in a folder of programs that has no `timeout`, as on macOS. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = fileURLToPath(new URL("../../../../scripts/smoke/time-limit.sh", import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const find = (name: string) =>
  spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();

function mac() {
  const dir = mkdtempSync(join(tmpdir(), "civ-mac-"));
  dirs.push(dir);
  for (const name of ["bash", "perl", "sleep", "cat"]) symlinkSync(find(name), join(dir, name));
  symlinkSync(process.execPath, join(dir, "node"));
  const run = (line: string) => {
    const started = Date.now();
    const { status, stdout, stderr } = spawnSync(
      join(dir, "bash"),
      ["-c", `set -euo pipefail; . "$0"; ${line}`, SCRIPT],
      { env: { PATH: dir, DIR: dir }, encoding: "utf8", timeout: 60_000 },
    );
    return { status, stdout, stderr, ms: Date.now() - started };
  };
  return { dir, run };
}

describe.skipIf(process.platform === "win32")(
  "the time limit of the smoke scripts on a Mac",
  () => {
    it("pass on the arguments, the output and the exit code", () => {
      const { run } = mac();
      for (const whom of ["one", "all"]) {
        const done = run(
          `with_time_limit 30 ${whom} node -e 'console.log(process.argv[1]); process.exit(7)' "a  b"`,
        );
        expect(done).toMatchObject({ status: 7, stdout: "a  b\n", stderr: "" });
      }
      expect(run("with_time_limit 30 one no-such-program").status).toBe(127);
    }, 30_000);

    it("end a program that hangs", () => {
      const { run } = mac();
      const { status, ms } = run("with_time_limit 1 one node -e 'for (;;);'");
      expect(status).toBe(124);
      expect(ms).toBeLessThan(15_000);
    }, 60_000);

    it("let a program that is asked to stop clean up first", () => {
      const { run } = mac();
      const { status, stdout } = run(
        `with_time_limit 2 one node -e 'process.on("SIGTERM", () => { console.log("stopped"); process.exit(0) }); setInterval(() => {}, 1000)'`,
      );
      expect(stdout).toBe("stopped\n");
      expect(status).toBe(124);
    }, 60_000);

    it("end also what a hanging program started", () => {
      const { dir, run } = mac();
      const { status } = run(
        `with_time_limit 1 all bash -c 'sleep 300 & echo $! > "$DIR/pid"; wait'`,
      );
      expect(status).toBe(124);
      const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
      expect(pid).toBeGreaterThan(1);
      // Gone, or a dead entry that nobody has collected yet.
      const state = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
      expect(state.stdout.trim()).toMatch(/^(Z.*)?$/);
    }, 60_000);
  },
);
