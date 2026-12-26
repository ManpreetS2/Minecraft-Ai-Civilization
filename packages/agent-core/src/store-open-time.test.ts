/**
 * Opening a large world took over 30 seconds: the startup review looked up each record's audit
 * history by scanning the whole audit table, once per record.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { CivilizationStore } from "./store.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LOOKUP =
  "SELECT outcome FROM knowledge_review_audit WHERE record_kind=? AND record_id=? ORDER BY seq DESC LIMIT 1";

function plan(path: string): string {
  const db = new Database(path, { readonly: true });
  try {
    return (
      db.prepare(`EXPLAIN QUERY PLAN ${LOOKUP}`).all("memory", "x") as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("; ");
  } finally {
    db.close();
  }
}

/**
 * A world with memories that the review has already seen and set aside. It is made in memory and written in one go: a
 * new database file waits for the disk several times, which takes seconds on a busy Windows machine.
 */
function world(count: number) {
  const dir = mkdtempSync(join(tmpdir(), "civ-open-"));
  dirs.push(dir);
  const path = join(dir, "state.sqlite");
  const store = new CivilizationStore(":memory:");
  for (let i = 0; i < count; i += 1) {
    store.addMemory({
      id: `m${i}`,
      citizenId: "citizen_atlas",
      kind: "episodic",
      content: `memory ${i}`,
      importance: 0.5,
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  }
  writeFileSync(path, store.db.serialize());
  store.close();
  return path;
}

const rows = (path: string) => {
  const db = new Database(path, { readonly: true });
  try {
    return ["memories", "citizen_memory_flags", "knowledge_review_audit"].map((table) =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
    );
  } finally {
    db.close();
  }
};

describe("opening an existing world", () => {
  it("looks up each record's audit history through an index", () => {
    expect(plan(world(3))).toContain("USING INDEX idx_knowledge_audit_record");
  });

  it("adds the index to a database made without it, changing no rows", () => {
    const path = world(50);
    const raw = new Database(path);
    // This connection only prepares the file, as a closed store leaves it. The store below opens it with its own settings.
    raw.pragma("synchronous = OFF");
    raw.pragma("journal_mode = WAL");
    raw.exec("DROP INDEX IF EXISTS idx_knowledge_audit_record");
    raw.close();
    const before = rows(path);
    new CivilizationStore(path).close();
    expect(plan(path)).toContain("USING INDEX idx_knowledge_audit_record");
    expect(rows(path)).toEqual(before);
    expect(before[2]).toHaveLength(50);
  });

  it("looks up a fact's flags through indexes, by id or by key", () => {
    const db = new Database(world(1), { readonly: true });
    const details = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT 1 FROM citizen_persistent_fact_flags
           WHERE released_at IS NULL AND (fact_id=? OR (citizen_id=? AND fact_key=?))`,
        )
        .all("f", "c", "k") as Array<{ detail: string }>
    )
      .map((row) => row.detail)
      .join("; ");
    db.close();
    expect(details).toContain("idx_fact_flags_key");
    expect(details).not.toContain("SCAN citizen_persistent_fact_flags");
  });
});
