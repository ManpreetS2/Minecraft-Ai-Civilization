import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inspectContainedPath, inspectContainedSqlite, openContainedRuntimeStore } from "./contained-runtime-store.js";
import { inspectRuntimePersistenceLayout, openContainedRuntimePersistence } from "./runtime-persistence.js";
import { verifyContainedRuntime, type RuntimeContainmentAttestation } from "./runtime-containment.js";
import { assertLiveRuntimeLaunchAllowed, openOfflineRuntimeStore } from "./runtime-launch-policy.js";

const roots: string[] = [];
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "civ-contained-")));
  roots.push(root);
  return root;
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("runtime persistence boundary", () => {
  it("refuses unverified launches and caller-shaped attestations before creating files", () => {
    const root = fixture();
    const forged = { dataRoot: root, pid: process.pid, appContainer: true, lowIntegrity: true } as unknown as RuntimeContainmentAttestation;
    expect(() => verifyContainedRuntime(root)).toThrow();
    expect(() => openContainedRuntimeStore("civilization.sqlite", forged)).toThrow();
    expect(() => openContainedRuntimePersistence(forged)).toThrow();
    expect(existsSync(join(root, "civilization.sqlite"))).toBe(false);
    expect(existsSync(join(root, "routing"))).toBe(false);
    expect(() => assertLiveRuntimeLaunchAllowed()).toThrow();
    openOfflineRuntimeStore(":memory:").close();
  });

  it.each(["../outside.sqlite", "db.sqlite:stream", "NUL.sqlite", "dir\\db.sqlite", "/outside.sqlite", "db.sqlite."])(
    "refuses ambiguous persistence name %s", (name) => {
      expect(() => inspectContainedPath(fixture(), name, "file")).toThrow();
    },
  );

  it.each(["", "-wal", "-shm", "-journal"])("rejects a multiply linked SQLite file %s", (suffix) => {
    const root = fixture();
    const outside = join(fixture(), "outside");
    writeFileSync(outside, "untouched");
    linkSync(outside, join(root, "civilization.sqlite" + suffix));
    expect(() => inspectContainedSqlite(root, "civilization.sqlite")).toThrow();
  });

  it("rejects a redirected persistence directory", () => {
    const root = fixture();
    symlinkSync(fixture(), join(root, "routing"), process.platform === "win32" ? "junction" : "dir");
    expect(() => inspectRuntimePersistenceLayout(root)).toThrow();
  });

  it.each([".tmp", ".marker.tmp", ".approvals.json", ".approvals.json.tmp", ".approvals.json.lock"])(
    "rejects a multiply linked provider persistence sibling %s", (suffix) => {
      const root = fixture();
      mkdirSync(join(root, "routing"));
      const outside = join(fixture(), "outside");
      writeFileSync(outside, "untouched");
      linkSync(outside, join(root, "routing", "citizens.json" + suffix));
      expect(() => inspectRuntimePersistenceLayout(root)).toThrow();
    },
  );

  it("resolves all runtime paths beneath one root without writing", () => {
    const root = fixture();
    expect(inspectRuntimePersistenceLayout(root, "civilization.sqlite")).toEqual({
      database: join(root, "civilization.sqlite"),
      routing: join(root, "routing", "citizens.json"),
      sessions: join(root, "sessions"),
      logs: join(root, "logs"),
      evidence: join(root, "evidence"),
    });
    expect(existsSync(join(root, "routing"))).toBe(false);
    expect(() => inspectRuntimePersistenceLayout(root, "./data/legacy.sqlite")).toThrow();
  });
});
