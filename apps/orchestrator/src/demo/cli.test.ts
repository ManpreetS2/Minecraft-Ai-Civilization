/** The demo command as scripts/solo-run.sh starts it, stopped by its own checks before it connects to anything. */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveFromRoot } from "@civ/shared";
import { afterEach, expect, it } from "vitest";

const KEY = "sk-ant-api03-synthetic-piped-key";
const runId = `cli-test-${process.pid}`;
const dir = mkdtempSync(join(tmpdir(), "civ-cli-"));
afterEach(() => {
  for (const path of [dir, resolveFromRoot(`data/demo/${runId}`)])
    rmSync(path, { recursive: true, force: true });
});

it("takes the key from its input and keeps it out of the environment that child processes get", () => {
  const example = readFileSync(resolveFromRoot("demo/demo-solo.example.json"), "utf8");
  const demo = join(dir, "demo.json");
  writeFileSync(demo, JSON.stringify({ ...JSON.parse(example), runId }));
  const spy = join(dir, "spy.mjs");
  writeFileSync(
    spy,
    `process.on("exit", () => console.log("inherited: " + JSON.stringify(process.env).includes("${KEY}")));`,
  );
  const env: NodeJS.ProcessEnv = { ...process.env, DEMO_KEY_ATLAS: "" };
  delete env.CIV_APPROVE_PAID_RUN;
  const start = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        ...["--import", "tsx", "--import", pathToFileURL(spy).href],
        ...[resolveFromRoot("apps/orchestrator/src/demo/cli.ts"), demo, ...args],
      ],
      { cwd: resolveFromRoot("."), env, input: KEY, encoding: "utf8" },
    );

  const piped = start("--key-stdin");
  expect(piped.status).toBe(1);
  expect(piped.stderr).toContain("paid requests are OFF");
  expect(piped.stderr).not.toContain("credential");
  expect(piped.stdout).toContain("inherited: false");
  expect(piped.stdout + piped.stderr).not.toContain(KEY);
  expect(start().stderr).toContain("credential DEMO_KEY_ATLAS is not set");

  const two = JSON.parse(readFileSync(resolveFromRoot("demo/demo.example.json"), "utf8"));
  expect(two.citizens.length).toBeGreaterThan(1);
  writeFileSync(demo, JSON.stringify({ ...two, runId }));
  const shared = start("--key-stdin");
  expect(shared.status).toBe(1);
  expect(shared.stderr).toContain("--key-stdin is for a demo with one citizen");
}, 60_000);
