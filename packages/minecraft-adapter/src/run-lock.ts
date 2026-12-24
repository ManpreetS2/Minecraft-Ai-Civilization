import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";

/** Referenced for as long as they are held: a garbage-collected connection would drop its lock. */
const held = new Set<Database.Database>();

/**
 * Lets one process at a time hold `filePath`. Returns how to let go, or undefined when someone else holds it, in this
 * process or another. The operating system owns the lock (through SQLite), so a crash frees it: there is no stale file
 * to judge, which is where two starters with a pid file could both win.
 */
export function acquireRunLock(filePath: string): (() => void) | undefined {
  mkdirSync(dirname(filePath), { recursive: true });
  const db = new Database(filePath, { timeout: 0 });
  try {
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
  held.add(db);
  return () => {
    held.delete(db);
    db.close();
  };
}
