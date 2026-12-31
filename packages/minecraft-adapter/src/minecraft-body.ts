import { EventEmitter } from "node:events";
import { closedIn, inOpenHole } from "./closed-in.js";
import mineflayer, { type Bot, type BotOptions } from "mineflayer";
import {
  createEvent,
  withEventVisibility,
  distance,
  fail,
  ok,
  type ActionResult,
  type AppConfig,
  type BodyObservation,
  type EventBus,
  type InventoryItem,
  type NearbyEntity,
  type PlayerInfo,
  type Surroundings,
  type Vec3,
  HOSTILE_MOB_NAMES,
  classifyEntityPresence,
  entityGoneMessage,
  isEntityPresent,
  resolveFromRoot,
  type EntityPresence,
} from "@civ/shared";
import { BodyLock, DuplicateBodyError } from "./body-lock.js";
import { patchMineflayerCrafting } from "./craft-patch.js";
import { patchMineflayerDigging } from "./dig-patch.js";
import { TargetBlacklist } from "./path-recovery.js";
import {
  deriveConnectionHealth,
  emptyTelemetry,
  keepalivePolicy,
  armShutdownClient,
  connectionLossReason,
  type ConnectionTelemetry,
} from "./connection-health.js";
import { installModernMovement } from "./movement-sync.js";
import { installHitReflex } from "./hit-reflex.js";
import { describeLavaEscape, installLavaReflex } from "./lava-reflex.js";
import { installSurfaceReflex } from "./surface-reflex.js";
import { lookAround } from "./surroundings.js";
import { Vec3 as Vec3Class } from "vec3";
import { loadPathfinder } from "./pathing.js";
import {
  declaredRootCommands,
  sanitizeWhisperText,
  VALID_USERNAME,
  WHISPER_COMMAND,
} from "./server-commands.js";
import { patchMineflayerVelocity } from "./velocity-patch.js";

type DeclaredCommandSource = {
  _client?: { on(event: string, listener: (packet: unknown) => void): void };
};

const activeBodies = new Map<string, MinecraftBody>();

export type BodyEvents = {
  spawned: [];
  connected: [];
  disconnected: [reason: string];
  kicked: [reason: string];
  error: [error: Error];
  health: [];
  death: [];
  chat: [username: string, message: string];
};

/** Waits before each resend of a respawn request that brought nothing. */
const RESPAWN_RETRY_MS = [5_000, 10_000, 20_000];
/** New connections tried in a row for a body whose respawn requests all went unanswered. */
const RESPAWN_RECONNECTS = 3;
/** A death message older than this belongs to something else. */
const DEATH_NOTICE_MS = 5_000;

type DeathCause = { cause: string; causeSource: "server" | "surroundings" | "unknown" };

/** The server's word first, then a danger seen around the body; otherwise unknown. Never guessed. */
function deathCause(bot: Bot, said: string | undefined): DeathCause {
  if (said) return { cause: said, causeSource: "server" };
  const here = bot.entity?.position;
  if (here && typeof bot.blockAt === "function") {
    const name = (dy: number) =>
      bot.blockAt(new Vec3Class(Math.floor(here.x), Math.floor(here.y) + dy, Math.floor(here.z)))
        ?.name;
    // Only what certainly hurts: a campfire may be unlit, and of the block below only magma burns.
    const feet = name(0);
    const cause = /^(flowing_)?lava$/.test(feet ?? "")
      ? "lava"
      : feet === "fire" || feet === "soul_fire"
        ? "fire"
        : name(-1) === "magma_block"
          ? "magma"
          : undefined;
    if (cause) return { cause, causeSource: "surroundings" };
  }
  return { cause: "unknown", causeSource: "unknown" };
}

const FREE_RESPAWNS = 2;
/** Long enough that the capped delay cannot reset the count. */
const QUICK_DEATH_WINDOW_MS = 3 * 60_000;

/** Armour and off-hand slots, which `items()` leaves out. */
const WORN_SLOTS = [5, 6, 7, 8, 45];

const PACK_LOOK_MS = 200;
/** Longer ago than this, what was carried may have been given away or stored before the death. */
const PACK_FRESH_MS = 1_000;

function deathSummary(position: Vec3 | undefined, inventory: InventoryItem[]): string {
  const where = position
    ? ` at ${Math.floor(position.x)} ${Math.floor(position.y)} ${Math.floor(position.z)}`
    : "";
  // The pack may already be cleared when the death arrives: never claim nothing was lost.
  if (!inventory.length) return `you died${where}`;
  // Bulletin lines keep 80 characters: tools first, and say how many kinds are left out.
  const items = [...inventory].sort(
    (a, b) =>
      Number(/_(pickaxe|axe|sword|shovel|hoe)$/.test(b.name)) -
      Number(/_(pickaxe|axe|sword|shovel|hoe)$/.test(a.name)),
  );
  let line = `you died${where}, lost`;
  let listed = 0;
  for (const item of items) {
    const next = `${listed ? "," : ""} ${item.count} ${item.name}`;
    if (line.length + next.length > 68) break;
    line += next;
    listed += 1;
  }
  return listed < items.length ? `${line} +${items.length - listed} more` : line;
}

export type MinecraftBodyOptions = {
  username: string;
  config: AppConfig;
  events?: EventBus;
  citizenId?: string;
  lockDir?: string;
  reconnect?: boolean;
  allowRespawn?: boolean;
  eventLoopLag?: () => number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

export class MinecraftBody extends EventEmitter {
  readonly username: string;
  readonly citizenId?: string;
  private readonly config: AppConfig;
  private readonly events?: EventBus;
  private readonly lock: BodyLock;
  private shouldReconnect: boolean;
  private readonly allowRespawn: boolean;
  readonly unreachable = new TargetBlacklist();
  private deceased = false;
  private bot: Bot | null = null;
  private readonly housingObservation = new HousingObservationCache();
  private declaredCommands: ReadonlySet<string> | undefined;
  private shuttingDown = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private spawned = false;
  private lastKick?: string;
  private connectingPromise: Promise<ActionResult<{ username: string }>> | null = null;
  private awaitingRespawn = false;
  private recentDeaths: number[] = [];
  private death?: DeathCause & { at: number; respawnRequests: number };
  /** What was carried a moment ago: a real server empties the pack just before it tells of the death. */
  private pack: { items: InventoryItem[]; at: number } = { items: [], at: 0 };
  private respawnTimer?: ReturnType<typeof setTimeout>;
  /** This connection shows the death screen and waits for a respawn. */
  private onDeathScreen = false;
  private respawnReconnects = 0;
  private reconnecting = false;
  private telemetry: ConnectionTelemetry = emptyTelemetry();
  private readonly eventLoopLag?: () => number;
  private activeTarget: { id: number; name?: string; username?: string; kind: string } | null =
    null;
  perceptionEpoch = 0;
  lastEntityResult?: { code: EntityPresence | string; id?: number; name?: string };

  constructor(options: MinecraftBodyOptions) {
    super();
    this.username = options.username;
    this.citizenId = options.citizenId;
    this.config = options.config;
    this.events = options.events;
    this.shouldReconnect = options.reconnect ?? true;
    this.allowRespawn = options.allowRespawn ?? false;
    this.eventLoopLag = options.eventLoopLag;
    this.lock = new BodyLock(options.username, options.lockDir ?? resolveFromRoot("./data/locks"));
  }

  isAwaitingRespawn(): boolean {
    return this.awaitingRespawn;
  }

  connectionTelemetry(): ConnectionTelemetry {
    return {
      ...this.telemetry,
      health: deriveConnectionHealth({
        connected: this.connected,
        spawned: this.spawned,
        reconnecting: this.reconnecting,
        deceased: this.deceased,
        lastPacketRxAt: this.telemetry.lastPacketRxAt,
        lastPhysicsAt: this.telemetry.lastPhysicsAt,
        eventLoopLagMs: this.eventLoopLag?.(),
      }),
    };
  }

  isDeceased(): boolean {
    return this.deceased;
  }

  markDeceased(): void {
    this.deceased = true;
    this.shouldReconnect = false;
    this.shuttingDown = true;
    this.spawned = false;
  }

  get connected(): boolean {
    return Boolean(this.bot?.entity);
  }

  getBot(): Bot | null {
    return this.bot;
  }

  requireBot(): Bot {
    if (!this.bot?.entity) {
      throw new Error(`Body ${this.username} is not spawned`);
    }
    return this.bot;
  }

  static getActive(username: string): MinecraftBody | undefined {
    return activeBodies.get(username.toLowerCase());
  }

  async connect(): Promise<ActionResult<{ username: string }>> {
    if (this.connectingPromise) {
      return this.connectingPromise;
    }
    this.connectingPromise = this.connectInternal();
    try {
      return await this.connectingPromise;
    } finally {
      this.connectingPromise = null;
    }
  }

  private async connectInternal(): Promise<ActionResult<{ username: string }>> {
    const started = Date.now();
    if (this.deceased) {
      return fail(
        "DEAD",
        `${this.username} is deceased and cannot reconnect`,
        Date.now() - started,
      );
    }
    if (this.shuttingDown) {
      return fail("CANCELLED", "Body is shutting down", Date.now() - started);
    }
    const existing = activeBodies.get(this.username.toLowerCase());
    if (existing && existing !== this && existing.connected) {
      return fail(
        "DUPLICATE_BODY",
        `Body ${this.username} already connected in this process`,
        Date.now() - started,
      );
    }
    try {
      this.lock.acquire();
    } catch (error) {
      if (error instanceof DuplicateBodyError) {
        return fail("DUPLICATE_BODY", error.message, Date.now() - started);
      }
      throw error;
    }
    if (this.bot) {
      this.teardownBot("reconnect");
    }
    activeBodies.set(this.username.toLowerCase(), this);
    this.spawned = false;

    const options: BotOptions = {
      host: this.config.MINECRAFT_HOST,
      port: this.config.MINECRAFT_PORT,
      username: this.username,
      auth: this.config.MINECRAFT_AUTH_MODE === "offline" ? "offline" : "microsoft",
      version: this.config.MINECRAFT_VERSION,
      hideErrors: true,
      checkTimeoutInterval: 180_000,
      // Respawning is this class's decision, never Mineflayer's automatic one.
      respawn: false,
    };

    return await new Promise((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        const dead = this.onDeathScreen;
        this.teardownBot("timeout");
        resolve(
          fail("TIMEOUT", `Connect timed out for ${this.username}`, Date.now() - started, true),
        );
        // The teardown removed the "end" listener that normally asks for the next attempt.
        if (dead) this.respawnUnanswered();
        else this.scheduleReconnect();
      }, 45_000);

      const bot = mineflayer.createBot(options);
      this.bot = bot;
      patchMineflayerCrafting(bot);
      this.bindClientTelemetry(bot);
      this.bindBot(bot);

      const finish = (result: ActionResult<{ username: string }>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve(result);
      };

      bot.once("spawn", () => {
        if (this.shuttingDown || this.deceased) {
          this.teardownBot("shutdown-during-connect");
          finish(fail("CANCELLED", `Connect cancelled for ${this.username}`, Date.now() - started));
          return;
        }
        this.spawned = true;
        this.reconnectAttempt = 0;
        this.bindClientTelemetry(bot);
        patchMineflayerCrafting(bot);
        patchMineflayerDigging(bot);
        patchMineflayerVelocity(bot);
        installHitReflex(bot);
        this.emit("spawned");
        this.events?.emit(
          createEvent(
            "CitizenSpawned",
            { username: this.username, position: this.position() },
            this.citizenId,
          ),
        );
        finish(ok({ username: this.username }, Date.now() - started));
      });

      bot.once("kicked", (reason) => {
        this.lastKick = stringifyKick(reason);
        finish(fail("KICKED", this.lastKick, Date.now() - started, true));
      });

      bot.once("error", (error) => {
        finish(fail("UNKNOWN", error.message, Date.now() - started, true));
      });

      bot.once("end", (reason) => {
        if (!this.spawned) {
          finish(
            fail(
              "NOT_CONNECTED",
              `Disconnected before spawn: ${reason}`,
              Date.now() - started,
              true,
            ),
          );
        }
      });
    });
  }

  async disconnect(reason = "shutdown"): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.teardownBot(reason);
    this.lock.release();
    activeBodies.delete(this.username.toLowerCase());
  }

  private bindClientTelemetry(bot: Bot): void {
    const client = asRecord((bot as unknown as { _client?: unknown })._client);
    if (!client) return;
    const onError = (error: unknown) => {
      const policy = keepalivePolicy({ shuttingDown: this.shuttingDown, error });
      if (policy === "swallow_shutdown") {
        this.telemetry.keepaliveTimeouts += 1;
        this.telemetry.reconnectReason = error instanceof Error ? error.message : String(error);
        return;
      }
      if (policy === "fail_active_task") {
        this.telemetry.keepaliveTimeouts += 1;
        this.telemetry.reconnectReason = error instanceof Error ? error.message : String(error);
        this.spawned = false;
        try {
          bot.emit("end", connectionLossReason(error));
        } catch {
          // ignore
        }
        return;
      }
    };
    const onPacket = () => {
      this.telemetry.lastPacketRxAt = Date.now();
    };
    if (typeof client["on"] === "function") {
      (client["on"] as (event: string, fn: (...args: unknown[]) => void) => void)("error", onError);
      (client["on"] as (event: string, fn: (...args: unknown[]) => void) => void)(
        "packet",
        onPacket,
      );
      (client["on"] as (event: string, fn: (...args: unknown[]) => void) => void)(
        "keep_alive",
        () => {
          this.telemetry.lastKeepaliveAt = Date.now();
        },
      );
      // This version sends the name; Mineflayer looks it up as a number and is left with nothing.
      (client["on"] as (event: string, fn: (packet?: { difficulty?: unknown }) => void) => void)(
        "difficulty",
        (packet) => {
          const named = packet?.difficulty;
          if (typeof named !== "string") return;
          // After Mineflayer's own listener, which is added later than this one.
          queueMicrotask(() => {
            if (bot.game) bot.game.difficulty = named as typeof bot.game.difficulty;
          });
        },
      );
    }
    // The body's own reflexes and guards listen on it all the time: more than Node's warning level of ten.
    bot.setMaxListeners?.(50);
    bot.on("physicsTick", () => {
      this.telemetry.lastPhysicsAt = Date.now();
    });
  }

  stopPathfinding(): void {
    const bot = this.bot;
    if (!bot) return;
    const pathfinder = asRecord((bot as unknown as { pathfinder?: unknown }).pathfinder);
    const stop = pathfinder?.["stop"];
    if (typeof stop === "function") {
      stop.call((bot as unknown as { pathfinder: unknown }).pathfinder);
    }
    const setGoal = pathfinder?.["setGoal"];
    if (typeof setGoal === "function") {
      setGoal.call((bot as unknown as { pathfinder: unknown }).pathfinder, null);
    }
    try {
      bot.clearControlStates();
    } catch {
      // ignore
    }
    for (const key of ["jump", "forward", "back", "left", "right", "sprint", "sneak"] as const) {
      try {
        bot.setControlState(key, false);
      } catch {
        // ignore
      }
    }
  }

  observe(): BodyObservation {
    const bot = this.bot;
    const entity = bot?.entity;
    return {
      username: this.username,
      connected: Boolean(entity),
      spawned: this.spawned && Boolean(entity),
      dimension: bot?.game?.dimension,
      position: this.position(),
      health: bot?.health,
      food: bot?.food,
      saturation: bot?.foodSaturation,
      oxygen: bot?.oxygenLevel,
      gameTime: bot?.time?.timeOfDay,
      isNight: isNight(bot?.time?.timeOfDay),
      raining: bot?.isRaining,
      inventory: this.inventory(),
      players: this.nearbyPlayers(),
      nearby: this.nearbyEntities(),
      ...(bot && closedIn(bot) ? { closedIn: true } : {}),
      ...(bot && inOpenHole(bot) ? { inOpenHole: true } : {}),
      heldItem: bot?.heldItem?.name,
      nearbyHousingBlocks: this.housingObservation.read(bot),
    };
  }

  /** What this citizen can see right now, for its own decisions. One bounded scan per call: not for every tick. */
  lookAround(): Surroundings | undefined {
    return this.bot ? lookAround(this.bot) : undefined;
  }

  position(): Vec3 | undefined {
    const pos = this.bot?.entity?.position;
    if (!pos) return undefined;
    return { x: pos.x, y: pos.y, z: pos.z };
  }

  /** Everything on the body: the pack plus what is worn. */
  carried(): InventoryItem[] {
    const stacked = new Map(this.inventory().map((item) => [item.name, item.count]));
    for (const slot of WORN_SLOTS) {
      const item = this.bot?.inventory?.slots?.[slot];
      if (item) stacked.set(item.name, (stacked.get(item.name) ?? 0) + item.count);
    }
    return [...stacked.entries()].map(([name, count]) => ({ name, count }));
  }

  inventory(): InventoryItem[] {
    const items = this.bot?.inventory?.items() ?? [];
    const stacked = new Map<string, number>();
    for (const item of items) {
      stacked.set(item.name, (stacked.get(item.name) ?? 0) + item.count);
    }
    return [...stacked.entries()].map(([name, count]) => ({ name, count }));
  }

  /** Loaded players by distance alone, walls or not: for hearing and reach. What a citizen sees is `lookAround()`. */
  nearbyPlayers(maxDistance = 64): PlayerInfo[] {
    const bot = this.bot;
    const origin = bot?.entity?.position;
    if (!bot || !origin) return [];
    const result: PlayerInfo[] = [];
    for (const [username, player] of Object.entries(bot.players)) {
      if (username === bot.username) continue;
      const pos = player.entity?.position;
      const info: PlayerInfo = {
        username,
        uuid: player.uuid,
      };
      if (pos) {
        info.position = { x: pos.x, y: pos.y, z: pos.z };
        info.distance = distance(
          { x: origin.x, y: origin.y, z: origin.z },
          { x: pos.x, y: pos.y, z: pos.z },
        );
      }
      // SEC-001: bot.players is the server-wide tab list. A player with no loaded entity has no known distance and is
      // not "nearby": counting them would reveal every online citizen and let distant citizens "hear" nearby speech.
      if (info.distance !== undefined && info.distance <= maxDistance) {
        result.push(info);
      }
    }
    return result.sort((a, b) => (a.distance ?? 999) - (b.distance ?? 999));
  }

  nearbyEntities(maxDistance = 24): NearbyEntity[] {
    const bot = this.bot;
    const origin = bot?.entity?.position;
    if (!bot || !origin) return [];
    const result: NearbyEntity[] = [];
    for (const entity of Object.values(bot.entities)) {
      if (!entity?.position || entity === bot.entity) continue;
      if (!isEntityPresent(bot.entities, entity)) continue;
      const pos = { x: entity.position.x, y: entity.position.y, z: entity.position.z };
      const dist = distance({ x: origin.x, y: origin.y, z: origin.z }, pos);
      if (dist > maxDistance) continue;
      const name = entity.name ?? entity.displayName?.toString() ?? entity.type ?? "unknown";
      const key = name.toLowerCase().replace(/\s+/g, "_");
      result.push({
        id: entity.id,
        name,
        type: entity.type ?? "unknown",
        hostile: HOSTILE_MOB_NAMES.has(key),
        position: pos,
        distance: dist,
      });
    }
    return result.sort((a, b) => a.distance - b.distance);
  }

  trackEntity(entity: { id: number; name?: string; username?: string }, kind = "entity"): void {
    if (!entity) return;
    this.activeTarget = { id: entity.id, name: entity.name, username: entity.username, kind };
  }

  trackedEntity(): { id: number; name?: string; username?: string; kind: string } | null {
    return this.activeTarget;
  }

  clearTrackedEntity(code?: EntityPresence | string, extra: Record<string, unknown> = {}): void {
    const prev = this.activeTarget;
    this.activeTarget = null;
    if (!prev) return;
    this.perceptionEpoch += 1;
    const resolved = code || "ENTITY_REMOVED";
    this.lastEntityResult = { code: resolved, id: prev.id, name: prev.name };
    this.stopPathfinding();
    const name = prev.name || prev.username || String(prev.id);
    const message =
      resolved === "TARGET_DEAD" || resolved === "ENTITY_REMOVED"
        ? entityGoneMessage(resolved, name)
        : `${resolved}: ${name} is gone, not out of range.`;
    if (resolved === "TARGET_DEAD") {
      this.events?.emit(
        createEvent(
          "ActionCompleted",
          { code: resolved, entityId: prev.id, name, ...extra },
          this.citizenId,
        ),
      );
    } else {
      this.events?.emit(
        createEvent(
          "ActionFailed",
          { code: resolved, error: message, entityId: prev.id, name, ...extra },
          this.citizenId,
        ),
      );
    }
  }

  async chat(message: string): Promise<ActionResult<{ message: string }>> {
    const started = Date.now();
    try {
      const bot = this.requireBot();
      bot.chat(message.slice(0, 256));
      return ok({ message }, Date.now() - started);
    } catch (error) {
      return fail(
        "NOT_CONNECTED",
        error instanceof Error ? error.message : String(error),
        Date.now() - started,
      );
    }
  }

  /** SEC-001: true only when THIS server told THIS player it may run /tell. */
  canWhisper(): boolean {
    return this.declaredCommands?.has(WHISPER_COMMAND) === true;
  }

  /**
   * SEC-001: directed speech over /tell (bot.whisper), one message per recipient; never server-wide chat. Fails closed
   * when the server's declared command tree does not include the command. The server sends no delivery receipt to
   * Mineflayer here, so `sent` means transmitted, not proven received.
   */
  whisperTo(usernames: readonly string[], message: string): ActionResult<{ sent: string[] }> {
    const started = Date.now();
    try {
      const bot = this.requireBot();
      if (!this.canWhisper()) {
        return fail(
          "COMMAND_UNAVAILABLE",
          `server has not declared /${WHISPER_COMMAND} for ${this.username}`,
          Date.now() - started,
        );
      }
      const text = sanitizeWhisperText(message);
      if (!text) return fail("EMPTY_MESSAGE", "nothing to say", Date.now() - started);
      const sent = usernames.filter((name) => VALID_USERNAME.test(name));
      for (const name of sent) bot.whisper(name, text);
      return ok({ sent }, Date.now() - started);
    } catch (error) {
      return fail(
        "NOT_CONNECTED",
        error instanceof Error ? error.message : String(error),
        Date.now() - started,
      );
    }
  }

  lastKickReason(): string | undefined {
    return this.lastKick;
  }

  private bindBot(bot: Bot): void {
    this.declaredCommands = undefined;
    (bot as unknown as DeclaredCommandSource)._client?.on("declare_commands", (packet: unknown) => {
      this.declaredCommands = declaredRootCommands(packet);
    });
    bot.on("login", () => {
      this.emit("connected");
      this.events?.emit(
        createEvent("CitizenConnected", { username: this.username }, this.citizenId),
      );
    });

    bot.on("health", () => {
      this.emit("health");
    });

    // False until this connection has had a living body.
    let alive = false;
    /** The server's death message key, when it sent one just before the death. */
    let notice: { key: string; names?: string; at: number } | undefined;
    bot._client?.on("death_combat_event", (packet: { message?: unknown } | undefined) => {
      const message = JSON.stringify(packet?.message ?? "");
      const key = message.match(/death\.[A-Za-z0-9_.]+/)?.[0];
      // The mob the message names, if any. "Swam in lava to escape a zombie" names one that did not strike the blow.
      const names = message.match(/entity\.minecraft\.([a-z_]+)/)?.[1];
      if (key) notice = { key, names, at: Date.now() };
    });
    /** For the run report only: the last health above zero, and the last hit on this body. */
    let healthBefore: number | undefined;
    let lastHit: { by: string; at: number } | undefined;
    bot.on("health", () => {
      if (bot.health > 0) healthBefore = bot.health;
    });
    bot.on("entityHurt", (entity, source) => {
      if (entity !== bot.entity) return;
      // Without a source the game named none (a fall, hunger) or it is out of sight.
      lastHit = { by: source?.username ?? source?.name ?? "unknown", at: Date.now() };
    });
    const causeOfDeath = () => {
      const fresh = notice && Date.now() - notice.at < DEATH_NOTICE_MS ? notice : undefined;
      notice = undefined;
      const facts = {
        ...(fresh?.names ? { messageNames: fresh.names } : {}),
        ...(healthBefore === undefined ? {} : { healthBefore }),
        ...(typeof bot.food === "number" ? { food: bot.food } : {}),
        ...(lastHit ? { lastHitBy: lastHit.by, lastHitMsAgo: Date.now() - lastHit.at } : {}),
      };
      healthBefore = undefined;
      lastHit = undefined;
      return { cause: deathCause(bot, fresh?.key), facts };
    };
    bot.on("death", () => {
      if (this.deceased) return;
      this.stopPathfinding();
      if (!this.allowRespawn) {
        const { cause, facts } = causeOfDeath();
        this.markDeceased();
        this.events?.emit(
          createEvent(
            "CitizenDied",
            {
              ...cause,
              ...facts,
              username: this.username,
              position: this.position(),
              terminal: true,
              inventory: this.inventory(),
              droppedByMinecraft: true,
            },
            this.citizenId,
          ),
        );
        this.emit("death");
        void this.disconnect("citizen-deceased");
        return;
      }
      // Joining onto the death screen reports an old death again: only ask to respawn.
      if (this.awaitingRespawn || !alive) {
        this.scheduleRespawn(bot);
        return;
      }
      this.awaitingRespawn = true;
      // Nothing may act for a dead body; the next spawn sets this again.
      this.spawned = false;
      this.recentDeaths.push(Date.now());
      // Read before anything else runs: the server empties the inventory on respawn.
      const position = this.position();
      let inventory = this.carried();
      if (!inventory.length && Date.now() - this.pack.at <= PACK_FRESH_MS)
        inventory = this.pack.items;
      this.pack = { items: [], at: 0 };
      const { cause, facts } = causeOfDeath();
      this.death = { ...cause, at: Date.now(), respawnRequests: 0 };
      this.emit("death");
      this.events?.emit(
        createEvent(
          "CitizenBodyDied",
          // The citizen's own experience: it may read this, and nobody else.
          withEventVisibility(
            {
              ...cause,
              ...facts,
              username: this.username,
              position,
              terminal: false,
              inventory,
              droppedByMinecraft: true,
              summary: deathSummary(position, inventory),
            },
            { class: "actor_private" },
          ),
          this.citizenId,
        ),
      );
      this.scheduleRespawn(bot);
    });

    let looked = 0;
    bot.on("physicsTick", () => {
      if (!this.spawned || Date.now() - looked < PACK_LOOK_MS) return;
      looked = Date.now();
      const items = this.carried();
      if (items.length) this.pack = { items, at: looked };
    });

    installModernMovement(bot);
    installSurfaceReflex(bot);
    installLavaReflex(bot, (escape) => {
      this.events?.emit(
        createEvent(
          "BodyReflex",
          withEventVisibility(
            { ...escape, username: this.username, summary: describeLavaEscape(escape) },
            { class: "actor_private" },
          ),
          this.citizenId,
        ),
      );
    });

    bot.on("spawn", () => {
      if (this.deceased) return;
      alive = true;
      this.onDeathScreen = false;
      this.respawnReconnects = 0;
      this.spawned = true;
      try {
        loadPathfinder(bot);
      } catch {
        // pathfinder plugin may already be loaded
      }
      clearTimeout(this.respawnTimer);
      if (this.awaitingRespawn) {
        this.awaitingRespawn = false;
        const death = this.death;
        this.death = undefined;
        this.events?.emit(
          createEvent(
            "CitizenRespawned",
            {
              username: this.username,
              position: this.position(),
              terminal: false,
              ...(death
                ? {
                    cause: death.cause,
                    causeSource: death.causeSource,
                    deadForMs: Date.now() - death.at,
                    respawnRequests: death.respawnRequests,
                  }
                : {}),
            },
            this.citizenId,
          ),
        );
      }
    });

    bot.on("chat", (username, message) => {
      if (username === bot.username) return;
      this.emit("chat", username, message);
    });

    bot.on("entityGone", (entity) => {
      const tracked = this.activeTarget;
      if (!tracked || !entity || entity.id !== tracked.id) return;
      const code = classifyEntityPresence(bot.entities, entity);
      this.clearTrackedEntity(code === "PRESENT" ? "ENTITY_REMOVED" : code, { via: "entityGone" });
    });

    bot.on("kicked", (reason) => {
      this.lastKick = stringifyKick(reason);
      this.emit("kicked", this.lastKick);
      this.events?.emit(
        createEvent(
          "CitizenKicked",
          { username: this.username, reason: this.lastKick },
          this.citizenId,
        ),
      );
    });

    bot.on("error", (error) => {
      const policy = keepalivePolicy({ shuttingDown: this.shuttingDown, error });
      if (policy === "swallow_shutdown") {
        this.telemetry.keepaliveTimeouts += 1;
        this.telemetry.reconnectReason = error.message;
        return;
      }
      if (policy === "fail_active_task") {
        this.telemetry.keepaliveTimeouts += 1;
        this.telemetry.reconnectReason = error.message;
        this.spawned = false;
        this.events?.emit(
          createEvent(
            "ErrorOccurred",
            {
              username: this.username,
              error: error.message,
              code: (error as NodeJS.ErrnoException).code,
              handled: "fail_active_task",
            },
            this.citizenId,
          ),
        );
        try {
          // Observable disconnect — must not become an unhandled EventEmitter error.
          bot.emit("end", connectionLossReason(error));
        } catch {
          // ignore
        }
        return;
      }
      this.events?.emit(
        createEvent(
          "ErrorOccurred",
          { username: this.username, error: error.message },
          this.citizenId,
        ),
      );
      // Node crashes on EventEmitter 'error' with zero listeners; keep it observable instead.
      if (this.listenerCount("error") > 0) {
        this.emit("error", error);
      } else {
        this.spawned = false;
        this.telemetry.reconnectReason = error.message;
        this.emit("disconnected", error.message);
      }
    });

    // One lost connection ends more than once: for its error, then for the closed socket. The first says why.
    let ended = false;
    bot.on("end", (reason) => {
      if (ended) return;
      ended = true;
      // Nothing can be sent on an ended connection.
      clearTimeout(this.respawnTimer);
      this.spawned = false;
      this.telemetry.disconnects += 1;
      this.emit("disconnected", String(reason));
      this.events?.emit(
        createEvent(
          "CitizenDisconnected",
          { username: this.username, reason: String(reason) },
          this.citizenId,
        ),
      );
      if (!this.shuttingDown && this.shouldReconnect && !this.deceased) {
        this.scheduleReconnect();
      }
    });
  }

  reconnectAttempts(): number {
    return this.reconnectAttempt;
  }

  private scheduleReconnect(): void {
    if (this.shuttingDown || this.deceased || !this.shouldReconnect || this.reconnectTimer) return;
    this.reconnectAttempt += 1;
    const delay = Math.min(60_000, 3000 * 2 ** Math.min(this.reconnectAttempt - 1, 4));
    this.reconnecting = true;
    this.telemetry.reconnects += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.reconnecting = false;
      void this.connect();
    }, delay);
  }

  /**
   * Deaths in quick succession (a lethal spawn point) are answered ever more slowly, so dying
   * cannot become a tight loop. The citizen is never given up on: that would be permanent death.
   */
  private scheduleRespawn(bot: Bot): void {
    this.onDeathScreen = true;
    clearTimeout(this.respawnTimer);
    const now = Date.now();
    this.recentDeaths = this.recentDeaths.filter((at) => now - at < QUICK_DEATH_WINDOW_MS);
    const repeats = this.recentDeaths.length - FREE_RESPAWNS;
    const delay = repeats <= 0 ? 0 : Math.min(30_000, 5_000 * 2 ** (repeats - 1));
    if (!delay) return this.requestRespawn(bot, 0);
    this.respawnTimer = setTimeout(() => this.requestRespawn(bot, 0), delay);
    this.respawnTimer.unref?.();
  }

  /** No request on this connection brought the body back: try a new connection, a few times, and say so. */
  private respawnUnanswered(): void {
    const retry = this.shouldReconnect && this.respawnReconnects < RESPAWN_RECONNECTS;
    const next = retry
      ? `reconnecting, try ${this.respawnReconnects + 1} of ${RESPAWN_RECONNECTS}`
      : "giving up; restart the run to try again";
    this.events?.emit(
      createEvent(
        "ErrorOccurred",
        {
          username: this.username,
          code: "RESPAWN_FAILED",
          error: `The server did not answer the respawn requests; ${next}`,
        },
        this.citizenId,
      ),
    );
    if (!retry) return;
    this.respawnReconnects += 1;
    if (this.bot) {
      this.teardownBot("respawn-failed");
      // The teardown removed the listener that normally reports this.
      this.telemetry.disconnects += 1;
      this.emit("disconnected", "respawn-failed");
      this.events?.emit(
        createEvent(
          "CitizenDisconnected",
          { username: this.username, reason: "respawn-failed" },
          this.citizenId,
        ),
      );
    }
    this.scheduleReconnect();
  }

  /** The request can be lost: send it again a few times, then try a new connection. */
  private requestRespawn(bot: Bot, attempt: number): void {
    try {
      bot.respawn();
    } catch {
      // respawn packet may fail if already respawning
    }
    if (this.death) this.death.respawnRequests += 1;
    this.respawnTimer = setTimeout(
      () => {
        if (attempt < RESPAWN_RETRY_MS.length) return this.requestRespawn(bot, attempt + 1);
        this.respawnUnanswered();
      },
      RESPAWN_RETRY_MS[attempt] ?? RESPAWN_RETRY_MS.at(-1),
    );
    this.respawnTimer.unref?.();
  }

  private teardownBot(reason: string): void {
    clearTimeout(this.respawnTimer);
    this.onDeathScreen = false;
    const bot = this.bot;
    this.bot = null;
    this.spawned = false;
    if (!bot) return;
    try {
      this.stopPathfinding();
    } catch {
      // plugin may already be gone
    }
    try {
      // A dig waits for an event that nobody hears once the listeners below are gone.
      bot.stopDigging();
    } catch {
      // not digging, or the client is already gone
    }
    const client = (
      bot as unknown as {
        _client?: {
          removeAllListeners?: () => void;
          on?: (event: string, listener: (error: unknown) => void) => void;
          end?: (r?: string) => void;
        };
      }
    )._client;
    armShutdownClient(client, reason);
    try {
      bot.quit(reason);
    } catch {
      try {
        bot.end(reason);
      } catch {
        // already closed
      }
    }
    bot.removeAllListeners();
  }
}

/** Nearby furnishings are observations only; they do not grant ownership or use. */
export function observedHousingBlocks(bot: Bot | null): Array<{ name: string; position: Vec3 }> {
  if (!bot?.entity || typeof bot.findBlocks !== "function") return [];
  const names = Object.keys(bot.registry?.blocksByName ?? {}).filter(
    (name) => name.endsWith("_bed") || name === "chest",
  );
  const ids = names
    .map((name) => bot.registry.blocksByName[name]?.id)
    .filter((id): id is number => typeof id === "number");
  if (!ids.length) return [];
  try {
    return bot.findBlocks({ matching: ids, maxDistance: 64, count: 128 }).flatMap((pos) => {
      const block = bot.blockAt(pos);
      if (!block || !(block.name.endsWith("_bed") || block.name === "chest")) return [];
      return [{ name: block.name, position: { x: pos.x, y: pos.y, z: pos.z } }];
    });
  } catch {
    return [];
  }
}

/** Bound repeated world scans per body; claim execution rechecks live blocks. */
export class HousingObservationCache {
  private cached?: {
    bot: Bot;
    dimension: string | undefined;
    position: Vec3;
    at: number;
    blocks: Array<{ name: string; position: Vec3 }>;
  };

  read(bot: Bot | null, now = Date.now()): Array<{ name: string; position: Vec3 }> {
    const pos = bot?.entity?.position;
    if (!bot || !pos) {
      this.cached = undefined;
      return [];
    }
    const previous = this.cached;
    if (
      !previous ||
      previous.bot !== bot ||
      previous.dimension !== bot.game?.dimension ||
      now < previous.at ||
      now - previous.at >= 5_000 ||
      distance(previous.position, pos) > 4
    ) {
      this.cached = {
        bot,
        dimension: bot.game?.dimension,
        position: { x: pos.x, y: pos.y, z: pos.z },
        at: now,
        blocks: observedHousingBlocks(bot),
      };
    }
    return this.cached!.blocks.map((block) => ({
      name: block.name,
      position: { ...block.position },
    }));
  }
}

function isNight(timeOfDay: number | undefined): boolean | undefined {
  if (timeOfDay === undefined) return undefined;
  return timeOfDay > 13_000 && timeOfDay < 23_000;
}

function stringifyKick(reason: unknown): string {
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

export { DuplicateBodyError };
