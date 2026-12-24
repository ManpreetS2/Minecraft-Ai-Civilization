import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { inspect } from "node:util";
import { redactSecrets } from "@civ/shared";

type Stream = Pick<NodeJS.WriteStream, "write">;

type LogProcess = {
  on(event: "uncaughtExceptionMonitor", listener: (error: Error) => void): unknown;
  off(event: "uncaughtExceptionMonitor", listener: (error: Error) => void): unknown;
  listenerCount(event: "uncaughtException"): number;
};

/** Values that must not reach the file: the keys the demo file names, and anything else that looks like a secret. */
export function secretsIn(
  env: Record<string, string | undefined>,
  names: readonly string[],
): string[] {
  return Object.entries(env).flatMap(([name, value]) => {
    const text = value?.trim() ?? "";
    const named = names.includes(name);
    const looksSecret =
      /KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|CUSTOM_HEADERS/i.test(name) && text.length >= 8;
    return text && (named || looksSecret) ? [text] : [];
  });
}

/**
 * Copies everything printed to the console into a file, adding to what earlier launches left there. Each write is
 * finished before the next line runs, so the last lines before a crash or an exit are kept. The console comes first:
 * if the file cannot be opened or written, the run goes on without it.
 */
export function copyConsoleTo(options: {
  path: string;
  secrets: readonly string[];
  out?: Stream;
  err?: Stream;
  proc?: LogProcess;
  now?: () => Date;
}): () => void {
  const { path, secrets, out = process.stdout, err = process.stderr, proc = process } = options;
  let file: number | undefined;
  try {
    mkdirSync(dirname(path), { recursive: true });
    file = openSync(path, "a");
  } catch (error) {
    err.write(`Console log not kept (${path}): ${String(error)}\n`);
    return () => undefined;
  }

  const restore: Array<() => void> = [];
  const close = (): void => {
    for (const undo of restore.splice(0)) undo();
    if (file === undefined) return;
    const open = file;
    file = undefined;
    try {
      closeSync(open);
    } catch {
      // Nothing more can be saved.
    }
  };
  const save = (text: string): void => {
    if (file === undefined) return;
    try {
      const bytes = Buffer.from(redactSecrets(text, secrets));
      for (let at = 0; at < bytes.length;) at += writeSync(file, bytes, at);
    } catch (error) {
      close();
      err.write(`Console log stopped (${path}): ${String(error)}\n`);
    }
  };

  for (const stream of [out, err]) {
    const original = stream.write;
    const copying = function (this: unknown, ...args: Parameters<Stream["write"]>): boolean {
      const [chunk] = args;
      save(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return original.apply(stream as NodeJS.WriteStream, args);
    } as Stream["write"];
    stream.write = copying;
    restore.push(() => {
      if (stream.write === copying) stream.write = original;
    });
  }

  // Node prints an error nobody handles without going through stderr.write.
  const onCrash = (error: Error): void => {
    if (proc.listenerCount("uncaughtException") === 0) save(`Crashed: ${inspect(error)}\n`);
  };
  proc.on("uncaughtExceptionMonitor", onCrash);
  restore.push(() => void proc.off("uncaughtExceptionMonitor", onCrash));

  save(`\n--- demo launch ${(options.now?.() ?? new Date()).toISOString()} ---\n`);
  return close;
}
