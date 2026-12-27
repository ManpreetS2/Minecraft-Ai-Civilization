/**
 * Runs before every test file (`setupFiles` in vitest.config.ts). A new database file waits for the disk eight times and
 * a saved session file twice, which took tests over their 5 s limit on a busy Windows machine. The tests write real
 * files and open them again, but none of them cuts the power, and only that needs the wait: without it, whatever was
 * written is still there for the next one to open. A test that is about the wait itself counts it with its own mock
 * (paid-run-guards.test.ts).
 */
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import Database from "better-sqlite3";

const { pragma } = Database.prototype;
Database.prototype.pragma = function (this: Database.Database, source, options) {
  // Every store of ours begins with this one, before it writes anything.
  if (source === "journal_mode = WAL") pragma.call(this, "synchronous = OFF");
  return pragma.call(this, source, options);
};

const { writeFileSync } = fs;
fs.writeFileSync = (file, data, options) =>
  writeFileSync(
    file,
    data,
    typeof options === "object" && options ? { ...options, flush: false } : options,
  );
fs.fsyncSync = () => undefined;
syncBuiltinESMExports();
