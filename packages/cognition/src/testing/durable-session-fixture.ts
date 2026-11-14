/** Test fixtures only: paid-mode tests require real disposable persistence, even with fake transports. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { createJsonFileCitizenSessionStore } from "../routing/citizen-registry.js";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
export function createDurableTestSessionStore() {
  const dir = mkdtempSync(join(tmpdir(), "provider-unit-store-"));
  dirs.push(dir);
  return createJsonFileCitizenSessionStore(join(dir, "sessions.json"));
}
