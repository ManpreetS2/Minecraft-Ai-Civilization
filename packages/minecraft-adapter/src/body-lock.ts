import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { acquireRunLock } from "./run-lock.js";

export class DuplicateBodyError extends Error {
  override readonly name = "DuplicateBodyError";
  constructor(username: string, detail = "close the other program first") {
    super(`Minecraft body for '${username}' is already running: ${detail}`);
  }
}

/**
 * One live body per citizen. The operating system holds the lock for this process, so a crash, a closed window or a
 * restarted PC frees it. A process id in a file cannot do that: the next program to get the same id looks like the holder.
 */
export class BodyLock {
  readonly filePath: string;
  readonly username: string;
  /** Where versions before this one wrote their process id. */
  private readonly pidFile: string;
  private letGo: (() => void) | undefined;

  constructor(username: string, lockDir = "./data/locks") {
    this.username = username;
    const dir = resolve(lockDir);
    const name = username.toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    this.filePath = resolve(dir, `${name}.body.lock`);
    this.pidFile = resolve(dir, `${name}.lock`);
    if (dirname(this.filePath) !== dir) {
      throw new Error(`Refusing lock path outside lock directory for '${username}'`);
    }
  }

  acquire(): void {
    if (this.letGo) return;
    mkdirSync(dirname(this.filePath), { recursive: true });
    const letGo = acquireRunLock(this.filePath);
    if (!letGo) throw new DuplicateBodyError(this.username);
    const old = this.readPid();
    if (old !== undefined && old !== process.pid && pidAlive(old)) {
      letGo();
      // It cannot be told apart from an unrelated program with a reused id, so the owner has to say.
      throw new DuplicateBodyError(
        this.username,
        `an older version left ${this.pidFile}. If no other run is open, delete that file and start again`,
      );
    }
    rmSync(this.pidFile, { force: true });
    this.letGo = letGo;
  }

  release(): void {
    this.letGo?.();
    this.letGo = undefined;
  }

  /** The pid in an older version's file, or undefined when the file is missing or its content is not a strict positive integer. */
  private readPid(): number | undefined {
    try {
      const raw = readFileSync(this.pidFile, "utf8").trim();
      if (!/^\d+$/.test(raw)) return undefined;
      const pid = Number(raw);
      return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
      return undefined;
    }
  }
}

export function pidAlive(pid: number): boolean {
  // pid 0 / negative would signal a process group (kill(0, 0) always succeeds): never a live body.
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
