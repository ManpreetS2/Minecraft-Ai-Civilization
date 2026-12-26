import type { SkillContext } from "./context.js";

type Bot = SkillContext["bot"];
export type OpenedWindow = {
  id?: number;
  type?: string | number;
  slots?: unknown[];
  selectedItem?: unknown;
  inventoryStart?: number;
  close?: () => unknown;
};
type EventBot = {
  currentWindow: unknown;
  on?: (event: string, listener: (...args: never[]) => void) => unknown;
  removeListener?: (event: string, listener: (...args: never[]) => void) => unknown;
  closeWindow?: (window: unknown) => unknown;
  _client?: unknown;
  _syncWindow?: (window: unknown) => Promise<void>;
};

/** Longest wait for the server to open a chest, table or furnace (Mineflayer itself waits 20 s). */
export const OPEN_WAIT_MS = 10_000;
const CONFIRM_WAIT_MS = 5_000;

export class WindowOpenError extends Error {
  constructor(
    message: string,
    readonly cancelled: boolean,
  ) {
    super(message);
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const CITIZEN_DIED = "The citizen died meanwhile";

const deaths = new WeakMap<object, number>();
/** How often this bot has died, counted from the first time this was asked. */
export function deathsOf(client: object): number {
  const bot = client as EventBot;
  if (!deaths.has(bot)) {
    deaths.set(bot, 0);
    bot.on?.("death", () => void deaths.set(bot, deaths.get(bot)! + 1));
  }
  return deaths.get(bot)!;
}

/** The newest open request per bot: a window that arrives late may only be closed if nobody else wants one. */
const requests = new WeakMap<object, number>();

/**
 * One container window, from the click on the block until it is closed.
 *
 * Mineflayer sends every click to whatever window is open, and to the player's own inventory when
 * none is. When the server closes a window in the middle of a transfer, the remaining clicks would
 * therefore shuffle the citizen's own items. While a session lasts, a window the server closed stays
 * the target: the server ignores clicks for a window that is gone.
 */
export class WindowSession<T extends OpenedWindow> {
  /** The server closed the window (or another took its place) before we were done. */
  closedByServer = false;
  private readonly livesBefore: number;
  private ending = false;
  private finished = false;

  private constructor(
    private readonly bot: EventBot,
    readonly window: T,
  ) {
    bot.on?.("windowClose", this.onClose);
    this.livesBefore = deathsOf(bot);
    bot.on?.("death", this.onDeath);
  }

  /** The citizen has died since it was opened, also after it closed: what was carried lies on the ground. */
  get died(): boolean {
    return deathsOf(this.bot) !== this.livesBefore;
  }

  static async open<T extends OpenedWindow>(
    ctx: SkillContext,
    what: string,
    open: () => Promise<T>,
    waitMs = OPEN_WAIT_MS,
  ): Promise<WindowSession<T>> {
    const bot = ctx.bot as unknown as EventBot;
    if (ctx.signal?.aborted) throw new WindowOpenError(`Stopped before opening the ${what}`, true);
    const request = (requests.get(bot) ?? 0) + 1;
    requests.set(bot, request);
    const before = bot.currentWindow;
    let givenUp = false;
    let onAbort: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const opening = open().then(
      (window) => {
        if (!givenUp) return window;
        // A window nobody waits for any more would swallow the clicks of whatever comes next.
        if (requests.get(bot) === request) window.close?.();
        return window;
      },
      (error: unknown) => {
        // Not the kind of window that was asked for: Mineflayer leaves it open.
        if (!givenUp && bot.currentWindow && bot.currentWindow !== before)
          bot.closeWindow?.(bot.currentWindow);
        throw error;
      },
    );
    opening.catch(() => undefined);
    try {
      const window = await Promise.race([
        opening,
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new WindowOpenError(`Stopped while opening the ${what}`, true));
          ctx.signal?.addEventListener("abort", onAbort, { once: true });
          timer = setTimeout(
            () => reject(new WindowOpenError(`The server did not open the ${what}`, false)),
            waitMs,
          );
        }),
      ]);
      return new WindowSession(bot, window);
    } catch (error) {
      givenUp = true;
      throw error;
    } finally {
      clearTimeout(timer);
      ctx.signal?.removeEventListener("abort", onAbort);
    }
  }

  private readonly onClose = (window: unknown) => {
    if (window !== this.window || this.ending) return;
    this.closedByServer = true;
    this.bot.currentWindow = this.window;
  };

  private readonly onDeath = () => {
    // The server closes it too, but its word for that can come later.
    if (!this.ending) this.abandon();
  };

  /** Why this window can no longer be used, or undefined while it can. */
  lost(what: string): Error | undefined {
    if (this.died) return new WindowOpenError(CITIZEN_DIED, false);
    if (this.closedByServer) return new WindowOpenError(`The ${what} was closed meanwhile`, false);
    return undefined;
  }

  /** Give up on the window while Mineflayer may still be clicking in it. */
  abandon(): void {
    if (this.closedByServer || this.finished) return;
    this.ending = true;
    if (this.window.close) this.window.close();
    else this.bot.closeWindow?.(this.window);
    this.ending = false;
    this.closedByServer = true;
    this.bot.currentWindow = this.window;
  }

  /**
   * Mineflayer shows what its clicks should have done. Ask what the server holds and wait for the
   * answer, so that a count read afterwards is the server's. False when it did not answer: Paper
   * always answers this for a window that is still open.
   */
  async confirm(): Promise<boolean> {
    const { bot, window } = this;
    if (this.closedByServer) return false;
    if (!bot._client || !bot.on || typeof bot._syncWindow !== "function") return true;
    const event = `setWindowItems:${window.id}`;
    const started = Date.now();
    let last = 0;
    const seen = () => {
      last = Date.now();
    };
    bot.on(event, seen);
    try {
      await bot._syncWindow(window);
      while (!last && !this.closedByServer && Date.now() - started < CONFIRM_WAIT_MS)
        await wait(20);
      // The first full answer can still be to an earlier click: wait until no newer one follows.
      const quiet = Math.min(1_500, Math.max(100, 2 * (last - started)));
      while (last && !this.closedByServer && Date.now() - last < quiet) await wait(20);
      return last > 0 && !this.closedByServer;
    } finally {
      bot.removeListener?.(event, seen);
    }
  }

  /** Close the window, however the use of it ended. Safe to call more than once. */
  async finish(): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    this.ending = true;
    this.bot.removeListener?.("windowClose", this.onClose);
    this.bot.removeListener?.("death", this.onDeath);
    if (!this.closedByServer) {
      if (this.window.close) this.window.close();
      else this.bot.closeWindow?.(this.window);
      return;
    }
    // Closing it again would copy its outdated slots over the citizen's inventory.
    if (this.bot.currentWindow === this.window) this.bot.currentWindow = null;
    if (typeof this.bot._syncWindow !== "function" || this.bot.currentWindow) return;
    const inventory = (this.bot as unknown as Bot).inventory;
    try {
      await Promise.race([this.bot._syncWindow(inventory), wait(1_500)]);
    } catch {
      // the server's own updates still follow
    }
  }
}
