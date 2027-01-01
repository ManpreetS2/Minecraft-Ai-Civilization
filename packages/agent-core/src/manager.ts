import {
  MinecraftBody,
  activePathCount,
  lastPathDurationMs,
  setHomeRecords,
  type MinecraftBodyOptions,
} from "@civ/minecraft-adapter";
import { homeRecords } from "./home-records.js";
import {
  CloudDecisionLedger,
  createCognition,
  type PaidRequestGate,
  isHeuristicDecision,
  type CognitionProvider,
  type HighLevelDecision,
} from "@civ/cognition";
import { createMemory, retrieveRelevant } from "@civ/memory";
import { applySocialEvent, sameWorkFamily, SocialDirector } from "@civ/society";
import {
  createEvent,
  fail,
  DEFAULT_CITIZENS,
  EventBus,
  formatSimEvent,
  resolveFromRoot,
  type ActionResult,
  type AppConfig,
  type CitizenRecord,
  type PresentedEvent,
  type SettlementState,
  type SimEvent,
  type Vec3,
  redactError,
} from "@civ/shared";
import {
  assignSettlementNeeds,
  planCitizen,
  type LastOutcome,
  type PlannedTask,
} from "./planner.js";
import { DAMAGE_REASON, INTERRUPTED_BY_THREAT, watchThreats } from "./threat-watch.js";
import {
  FAILURE_BACKOFF_STREAK,
  HUNGER_REFLEX_BACKOFF_MS,
  HUNGER_REFLEX_TASKS,
} from "./failure-backoff.js";
import { bodyContext, completionMemoryForTask, executePlan, persistConfirmed } from "./executor.js";
import { emptyHandedGoals, fellowMembers, hasBed, impossibleGoals } from "./chosen-actions.js";
import { groupChests } from "./own-chest.js";
import { describeOwnPlaces, ownPlaces, ownShelter } from "./own-places.js";
import { isDeferredGoal } from "./goal-dispatch.js";
import { buildCitizenContextPack, persistentFactsForCognition } from "./citizen-context.js";
import { lapseInvitations, seedCommunitiesOnce, standingInvitations } from "./community-config.js";
import {
  communicationGuide,
  performCommunicationIntent,
  scopeSettlementForCitizen,
} from "./community-comms.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import {
  isStoppedCode,
  lastOutcomeFrom,
  loadCitizenLastOutcome,
  persistCitizenLastOutcome,
  physicalWorkComplete,
  recordActionReceipts,
} from "./task-recovery.js";
import { observedHomeCandidates, scopedHome } from "./scoped-home.js";
import { scopedFarmSites, scopedFishingSites, scopedMiningSites } from "./scoped-farm.js";
import { scopedStorageCandidate } from "./workstations.js";

export type CitizenCognitionRouter = ModelCallSource & {
  providerFor(
    citizenId: string,
  ): CognitionProvider & { cancel(): void; suspend?(reason: string): void; resume?(): void };
  closeAll(): void;
};
import { OperationTracker, type DrainResult } from "./lifecycle.js";
import { CivilizationStore, type StoreWriteResult } from "./store.js";
import { rememberedText } from "./memory-age.js";
import { RunRecorder, type ModelCallSource } from "./run-record.js";

type RuntimeCitizen = {
  record: CitizenRecord;
  body: MinecraftBody;
  busy: boolean;
  llmBusy?: boolean;
  llmEpoch?: number;
  pendingBulletinEventIds?: readonly string[];
  pendingScope?: string;
  abort?: AbortController;
  lastLlmAt: number;
  lastChatAt: number;
  lastPlan?: PlannedTask;
  lastOutcome?: LastOutcome;
  /** When each failed hunger reflex may run again. */
  reflexRetryAt?: Map<string, number>;
  pendingLlm?: HighLevelDecision;
  chosen?: Choice;
  /** Rest chosen again and again: no action runs, so no receipt tells of it. */
  resting?: { since: number; times: number };
};

/** A model citizen's chosen goal: kept until it is done, fails or a newer decision replaces it. */
type Choice = {
  decision: HighLevelDecision;
  scope: string;
  /** Times damage stopped it. */
  damaged: number;
  /** Attempts in a row that changed nothing. */
  stalls: number;
};

type PerformanceSnapshot = {
  tickMs: number;
  avgTickMs: number;
  lastTaskMs: number;
  pathMs: number;
  activePaths: number;
  llmInFlight: number;
  llmLastMs: number;
  eventsLastMinute: number;
  reconnectAttempts: number;
};

let llmInFlight = 0;
let lastLlmMs = 0;
let lastTaskMs = 0;

export type AgentManagerHooks = {
  /** Awaited after a tick is tracked, before any store reads (tests: suspend vs stop). */
  beforeTick?: () => Promise<void>;
  /** Awaited after the settlement read, before the citizen loop / snapshot. */
  afterTickReads?: () => Promise<void>;
  /** Injectable Mineflayer body factory — tests must not connect to a real server. */
  bodyFactory?: (options: MinecraftBodyOptions) => MinecraftBody;
  /** Override drain timeout (tests). */
  drainTimeoutMs?: number;
  cognitionRouter?: CitizenCognitionRouter;
  /** The owner's approval for paid requests from the single configured provider. Absent: none are sent. */
  paidGate?: PaidRequestGate;
  /** Who to start, in place of the default citizens. */
  roster?: ReadonlyArray<{ id: string; name: string }>;
  /** Fail start() before the first tick unless every citizen of the roster spawned. */
  requireAllSpawned?: boolean;
};

export class AgentManager {
  readonly events = new EventBus(400);
  readonly store: CivilizationStore;
  private readonly citizens = new Map<string, RuntimeCitizen>();
  private readonly config: AppConfig;
  private readonly cognition: CognitionProvider;
  private readonly social = new SocialDirector();
  private readonly lastProximityAt = new Map<string, number>();
  private readonly eventTimes: number[] = [];
  private readonly tickSamples: number[] = [];
  private tickTimer?: ReturnType<typeof setInterval>;
  private perfTimer?: ReturnType<typeof setInterval>;
  private running = false;
  private starting = false;
  private stopPromise?: Promise<void>;
  private lastDrain?: DrainResult;
  private disconnectFailures: string[] = [];
  /** Non-disconnect shutdown steps (persist, event emission, store close) that threw. */
  private cleanupFailures: string[] = [];
  private readonly ops = new OperationTracker();
  private readonly runtime = new SettlementRuntime();
  private readonly hooks: AgentManagerHooks;
  private unsubscribeEvents?: () => void;
  private snapshot: DashboardSnapshot;
  private lastTickMs = 0;
  private activeTick?: Promise<void>;
  private emittingPersistenceError = false;
  /** Observer records only (manifest, model calls, samples). Nothing here is read back for a citizen. */
  private readonly recorder: RunRecorder;

  /** Deaths seen per citizen, to tell whether a body named in a decision is still the same one. */
  private readonly deaths = new Map<string, number>();
  /** The approved count is kept with the run, so a relaunch cannot start again from zero. */
  private savedPaidGate(): PaidRequestGate | undefined {
    const gate = this.hooks.paidGate;
    if (!gate?.runId) return gate;
    const key = `paid_requests:${gate.runId}`;
    const saved = this.store.getMeta(key) ?? "0";
    // Number("") is 0: a count that was lost must not look like a run that has sent nothing.
    gate.persistTo(/^\d+$/.test(saved) ? Number(saved) : Number.NaN, () => {
      if (!this.store.isOpen()) return false;
      return this.store.safeWrite("paidRequests", () =>
        this.store.setMeta(key, String(gate.requestsTaken)),
      ).ok;
    });
    return gate;
  }

  constructor(
    config: AppConfig,
    store?: CivilizationStore,
    cognitionOrHooks?: CognitionProvider | AgentManagerHooks,
    hooks: AgentManagerHooks = {},
  ) {
    this.config = config;
    this.store = store ?? new CivilizationStore(resolveFromRoot(config.DATABASE_PATH));
    if (config.SIM_PRIVATE_OWNERSHIP) this.store.enablePrivateOwnership();
    if (config.SIM_GROUP_BUILDINGS) this.store.enableGroupBuildings();
    this.hooks =
      cognitionOrHooks && "decide" in cognitionOrHooks ? hooks : (cognitionOrHooks ?? hooks);
    this.recorder = new RunRecorder(this.store, config, this.hooks.cognitionRouter);
    this.cognition =
      cognitionOrHooks && "decide" in cognitionOrHooks
        ? cognitionOrHooks
        : this.hooks.cognitionRouter
          ? {
              name: "router-only",
              decide: async () => {
                throw new Error("A routed citizen requires its own provider");
              },
            }
          : createCognition(config, {
              paidGate: this.savedPaidGate(),
              ledger: new CloudDecisionLedger(
                200,
                (call) => this.recorder.modelCall(call),
                this.recorder.prompts,
              ),
              prompts: this.recorder.prompts,
            });
    this.snapshot = emptySnapshot();
    this.unsubscribeEvents = this.events.on((event) => {
      if (!this.store.isOpen()) return;
      this.eventTimes.push(Date.now());
      const wrote = this.store.safeWrite("appendEvent", () => this.store.appendEvent(event));
      if (!wrote.ok && wrote.reason === "error") {
        // Never emit another event here — persistence failures must not recurse.
        console.error(
          `[manager] unexpected event persistence failure: ${wrote.error instanceof Error ? wrote.error.message : String(wrote.error)}`,
        );
      }
      if ((event.type === "CitizenDied" || event.type === "CitizenBodyDied") && event.citizenId) {
        this.afterDeath(event.citizenId);
      }
      if (event.type === "CitizenDied") this.handleDeathEvent(event);
      if (event.type === "CitizenBodyDied" || event.type === "CitizenDisconnected")
        this.handleBodyDied(event);
      if (event.type === "CitizenSpawned" && event.citizenId) {
        try {
          this.hooks.cognitionRouter?.providerFor(event.citizenId).resume?.();
        } catch {
          /* Unassigned citizens stay isolated. */
        }
      }
    });
  }

  /** Test/diagnostics: outstanding cognition + action promises. */
  pendingOperationCount(): number {
    return this.ops.size;
  }

  pendingOps(): number {
    return this.ops.size;
  }

  private cognitionScope(citizenId: string): string {
    return JSON.stringify([
      this.store.hasCommunities(),
      this.store.getCommunityDirectory().communityOf(citizenId) ?? null,
      this.store.membershipRevision(citizenId),
    ]);
  }

  private cognitionFor(citizenId: string): CognitionProvider {
    return this.hooks.cognitionRouter?.providerFor(citizenId) ?? this.cognition;
  }

  /** A real model chooses for this citizen; the heuristic provider is not a model. */
  private modelDriven(citizenId: string): boolean {
    if (!this.config.LLM_ENABLED) return false;
    return Boolean(this.hooks.cognitionRouter) || this.cognitionFor(citizenId).name !== "heuristic";
  }

  private recordDisplacement(
    citizenId: string,
    goal: string,
    action: string,
    reason: string,
  ): void {
    // No visibility class: an observer's record, never part of any citizen's bulletin.
    this.emitIfLive(createEvent("ModelChoiceDisplaced", { goal, action, reason }, citizenId));
  }

  /** What was decided about or offered by the body that just died does not carry over to the next one. */
  private afterDeath(deadId: string): void {
    this.deaths.set(deadId, (this.deaths.get(deadId) ?? 0) + 1);
    this.reportWrite(
      "lapseInvitations",
      this.store.safeWrite("lapseInvitations", () => lapseInvitations(this.store, deadId)),
    );
    for (const citizen of this.citizens.values()) {
      if (this.attacks(citizen.pendingLlm, deadId)) {
        citizen.pendingLlm = undefined;
        this.recordStaleAttack(citizen.record.id);
      }
      if (this.attacks(citizen.chosen?.decision, deadId)) {
        citizen.chosen = undefined;
        this.recordStaleAttack(citizen.record.id);
      }
    }
  }

  private attacks(decision: HighLevelDecision | undefined, targetId: string): boolean {
    if (decision?.goal !== "attack_citizen") return false;
    const wanted = decision.targetCitizenId?.trim().toLowerCase();
    const target = this.citizens.get(targetId)?.record;
    return [target?.id, target?.name, target?.minecraftUsername].some(
      (name) => name !== undefined && name.toLowerCase() === wanted,
    );
  }

  private recordStaleAttack(citizenId: string): void {
    this.recordDisplacement(
      citizenId,
      "attack_citizen",
      "drop",
      "the target died since the decision",
    );
  }

  private handleBodyDied(event: SimEvent): void {
    const id = event.citizenId;
    if (!id) return;
    const citizen = this.citizens.get(id);
    if (!citizen) return;
    citizen.llmEpoch = (citizen.llmEpoch ?? 0) + 1;
    citizen.pendingLlm = undefined;
    citizen.chosen = undefined;
    citizen.pendingBulletinEventIds = undefined;
    citizen.pendingScope = undefined;
    // A respawning body must not carry on the old action from the spawn point.
    if (event.type === "CitizenBodyDied") citizen.abort?.abort();
    try {
      const provider = this.hooks.cognitionRouter?.providerFor(id);
      if (event.type === "CitizenDisconnected") provider?.suspend?.("disconnected");
      else provider?.cancel();
    } catch {
      /* An unassigned citizen has no session to cancel. */
    }
  }

  stopCitizen(nameOrId: string): void {
    const citizen = this.citizens.get(nameOrId) ?? this.get(nameOrId);
    if (!citizen) return;
    citizen.abort?.abort();
    this.handleBodyDied(createEvent("CitizenBodyDied", {}, citizen.record.id));
  }

  /** Last shutdown drain outcome (undefined until stop() runs). */
  lastShutdownDrain(): DrainResult | undefined {
    return this.lastDrain;
  }

  /**
   * Honest shutdown outcome for entry points: `clean` is false when in-flight work was
   * abandoned (drain timeout) or a citizen failed to disconnect. Undefined until stop() runs.
   */
  shutdownReport():
    | {
        clean: boolean;
        drain: DrainResult;
        disconnectFailures: string[];
        cleanupFailures: string[];
      }
    | undefined {
    if (!this.lastDrain) return undefined;
    return {
      clean:
        this.lastDrain.fullyDrained &&
        this.disconnectFailures.length === 0 &&
        this.cleanupFailures.length === 0,
      drain: this.lastDrain,
      disconnectFailures: [...this.disconnectFailures],
      cleanupFailures: [...this.cleanupFailures],
    };
  }

  /** True while start() is connecting citizens and has not finished. */
  isStarting(): boolean {
    return this.starting;
  }

  private shouldContinueStartup(): boolean {
    return this.running && this.ops.canAcceptWork() && this.store.isOpen();
  }

  getSnapshot(): DashboardSnapshot {
    return this.snapshot;
  }

  list(): RuntimeCitizen[] {
    return [...this.citizens.values()];
  }

  get(name: string): RuntimeCitizen | undefined {
    return [...this.citizens.values()].find(
      (c) => c.record.name.toLowerCase() === name.toLowerCase(),
    );
  }

  async start(count = this.config.SIM_CITIZEN_COUNT): Promise<void> {
    if (this.ops.isShuttingDown || this.ops.isClosed) {
      throw new Error("Cannot start AgentManager while shutting down or after stop");
    }
    if (this.running) return;
    this.running = true;
    this.starting = true;
    const wanted = this.hooks.roster ?? DEFAULT_CITIZENS.slice(0, count);
    if (this.store.isOpen()) {
      this.recorder.begin(wanted, () => this.citizens.values());
      this.events.emit(createEvent("SimulationStarted", { citizens: wanted.map((c) => c.name) }));
    }

    try {
      for (const identity of wanted) {
        if (!this.shouldContinueStartup()) break;
        if (!this.store.isOpen()) break;
        const record = this.store.getCitizen(identity.id) ?? {
          id: identity.id,
          name: identity.name,
          minecraftUsername: identity.name,
          createdAt: new Date().toISOString(),
          status: "offline" as const,
        };
        const bodyFactory = this.hooks.bodyFactory ?? ((options) => new MinecraftBody(options));
        const body = bodyFactory({
          username: identity.name,
          config: this.config,
          events: this.events,
          citizenId: identity.id,
          reconnect: record.status !== "dead",
          // Normal respawning for tests and the demo; permanent death is the later experiment.
          allowRespawn: !this.config.SIM_PERMADEATH_ENABLED,
        });
        setHomeRecords(identity.name, () =>
          homeRecords(this.store, identity.id, body.getBot()?.game?.dimension ?? "overworld"),
        );
        if (record.status === "dead") {
          body.markDeceased();
        }
        this.citizens.set(identity.id, {
          record,
          body,
          busy: false,
          lastOutcome: loadCitizenLastOutcome(this.store, identity.id),
          lastLlmAt: Date.now(),
          lastChatAt: 0,
        });
        if (record.status === "dead") {
          continue;
        }
        if (!this.shouldContinueStartup()) break;
        const connecting = body.connect();
        void this.ops.track(connecting);
        const result = await connecting;
        if (!this.shouldContinueStartup() || !this.store.isOpen()) {
          if (result.success || body.connected) await body.disconnect("startup-interrupted");
          break;
        }
        record.status = result.success ? "online" : "error";
        record.reason = result.success ? "connected" : result.error;
        this.persistCitizen(record);
        await this.interruptibleDelay(1500);
      }

      if (!this.shouldContinueStartup()) {
        this.running = false;
        return;
      }

      if (this.hooks.requireAllSpawned) {
        const missing = wanted.filter((w) => !this.citizens.get(w.id)?.body.connected);
        if (missing.length > 0) {
          const names = missing.map(({ id, name }) => {
            const record = this.citizens.get(id)?.record;
            return record?.status === "error" ? `${name} (${record.reason})` : name;
          });
          throw new Error(`Citizens did not spawn: ${names.join(", ")}`);
        }
      }

      this.recorder.recordStart();
      this.tickTimer = setInterval(() => {
        void this.tick();
      }, this.config.SIM_TICK_MS);
      this.perfTimer = setInterval(() => this.logPerformance(), 30_000);
      await this.tick();
    } finally {
      this.starting = false;
    }
  }

  /** Concurrent callers share one shutdown promise (not wrapped by async). */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const attempt = this.performStop().catch((error: unknown) => {
      // A failed shutdown must stay retryable instead of caching an unrecoverable rejection.
      if (this.stopPromise === attempt) this.stopPromise = undefined;
      throw error;
    });
    this.stopPromise = attempt;
    return attempt;
  }

  private async performStop(): Promise<void> {
    this.running = false;
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    if (this.perfTimer) {
      clearInterval(this.perfTimer);
      this.perfTimer = undefined;
    }

    this.recorder.stopSampling();
    this.disconnectFailures = [];
    this.cleanupFailures = [];
    for (const citizen of this.citizens.values()) {
      citizen.abort?.abort();
    }

    try {
      this.hooks.cognitionRouter?.closeAll();
    } catch (error) {
      this.cleanupFailures.push("close cognition sessions");
      console.error(`[shutdown] close cognition sessions failed: ${String(error)}`);
    }

    // A retry after an unexpected failure must not replace the original (possibly unclean) drain
    // outcome with the closed tracker's synthetic "nothing attempted" result.
    this.lastDrain ??= await this.ops.drainAndClose(this.hooks.drainTimeoutMs ?? 8_000);
    const drain = this.lastDrain;
    if (!drain.fullyDrained) {
      console.warn(
        `[shutdown] drain incomplete: attempted=${drain.attempted} remaining=${drain.remaining} timedOut=${drain.timedOut}`,
      );
    }

    // Every step is isolated: one throwing disconnect/persist/emit/close must not skip the rest.
    const guarded = (label: string, step: () => void): void => {
      try {
        step();
      } catch (error) {
        this.cleanupFailures.push(label);
        console.error(
          `[shutdown] ${label} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    };
    for (const citizen of this.citizens.values()) {
      if (citizen.body.isDeceased()) continue;
      try {
        await citizen.body.disconnect("simulation-stop");
      } catch (error) {
        this.disconnectFailures.push(citizen.record.id);
        console.error(
          `[shutdown] disconnect failed for ${citizen.record.id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (citizen.record.status !== "dead") citizen.record.status = "offline";
      guarded(`persist ${citizen.record.id}`, () => void this.persistCitizen(citizen.record));
    }
    if (this.store.isOpen()) {
      guarded("emit SimulationStopped", () =>
        this.events.emit(
          createEvent("SimulationStopped", { drain, fullyDrained: drain.fullyDrained }),
        ),
      );
    }
    guarded("end run record", () => this.recorder.end());
    guarded("close store", () => this.store.close());
    guarded("unsubscribe events", () => {
      this.unsubscribeEvents?.();
      this.unsubscribeEvents = undefined;
    });
  }

  private reportWrite(label: string, result: StoreWriteResult): StoreWriteResult {
    if (result.ok || result.reason === "closed") return result;
    console.error(`[manager] unexpected persistence failure (${label})`);
    if (this.emittingPersistenceError || !this.store.isOpen()) return result;
    this.emittingPersistenceError = true;
    try {
      this.events.emit(
        createEvent("ErrorOccurred", {
          error: `Persistence failed (${label}): ${result.error instanceof Error ? result.error.message : String(result.error)}`,
          durable: false,
        }),
      );
    } finally {
      this.emittingPersistenceError = false;
    }
    return result;
  }

  private persistCitizen(record: CitizenRecord): StoreWriteResult {
    return this.reportWrite(
      "upsertCitizen",
      this.store.safeWrite("upsertCitizen", () => this.store.upsertCitizen(record)),
    );
  }

  private persistMemory(...args: Parameters<CivilizationStore["addMemory"]>): StoreWriteResult {
    return this.reportWrite(
      "addMemory",
      this.store.safeWrite("addMemory", () => this.store.addMemory(...args)),
    );
  }

  private persistLlmCall(...args: Parameters<CivilizationStore["logLlmCall"]>): StoreWriteResult {
    return this.reportWrite(
      "logLlmCall",
      this.store.safeWrite("logLlmCall", () => this.store.logLlmCall(...args)),
    );
  }

  private persistRelationship(
    ...args: Parameters<CivilizationStore["saveRelationship"]>
  ): StoreWriteResult {
    return this.reportWrite(
      "saveRelationship",
      this.store.safeWrite("saveRelationship", () => this.store.saveRelationship(...args)),
    );
  }

  private emitIfLive(event: SimEvent): void {
    if (!this.ops.canWrite() || !this.store.isOpen()) return;
    this.events.emit(event);
  }

  private async interruptibleDelay(ms: number): Promise<void> {
    const until = Date.now() + ms;
    while (Date.now() < until && this.shouldContinueStartup()) {
      await delay(Math.min(50, until - Date.now()));
    }
  }

  private tick(): Promise<void> {
    if (this.activeTick) return this.activeTick;
    if (!this.running || !this.ops.canAcceptWork() || !this.store.isOpen()) {
      return Promise.resolve();
    }
    const work = this.runTick();
    this.activeTick = this.ops
      .track(work)
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        this.activeTick = undefined;
      });
    return this.activeTick;
  }

  private async runTick(): Promise<void> {
    await this.hooks.beforeTick?.();
    if (!this.running || !this.ops.canAcceptWork() || !this.store.isOpen()) return;

    const started = Date.now();
    const online = [...this.citizens.values()].filter(
      (c) => c.body.connected && !c.body.isDeceased(),
    );
    const settlementRead = this.store.safeRead("getSettlement", () => this.store.getSettlement());
    if (!settlementRead.ok) return;
    const settlement = settlementRead.value;
    const assignments = assignSettlementNeeds(
      online.map((c) => c.record.id),
      settlement.needs,
    );

    await this.hooks.afterTickReads?.();
    if (!this.running || !this.store.isOpen()) return;

    for (const citizen of this.citizens.values()) {
      if (!this.store.isOpen()) return;
      try {
        await this.tickCitizen(citizen, settlement, assignments.get(citizen.record.id) ?? []);
      } catch (error) {
        this.emitIfLive(
          createEvent(
            "ErrorOccurred",
            { error: error instanceof Error ? error.message : String(error) },
            citizen.record.id,
          ),
        );
        citizen.busy = false;
        if (citizen.record.status !== "dead") {
          citizen.record.status = citizen.body.connected ? "error" : "offline";
          this.persistCitizen(citizen.record);
        }
      }
    }
    this.lastTickMs = Date.now() - started;
    this.tickSamples.push(this.lastTickMs);
    if (this.tickSamples.length > 40) this.tickSamples.shift();
    if (!this.store.isOpen()) return;
    this.refreshSnapshot();
  }

  private async tickCitizen(
    citizen: RuntimeCitizen,
    sharedSettlement: SettlementState,
    sharedNeeds: ReturnType<typeof assignSettlementNeeds> extends Map<string, infer V> ? V : never,
    _sharedWorkRole?: string,
  ): Promise<void> {
    if (!this.ops.canAcceptWork()) return;
    seedCommunitiesOnce(this.store, this.config);
    const { scoped, settlement } = scopeSettlementForCitizen(
      this.store,
      citizen.record.id,
      sharedSettlement,
    );
    const assignedNeeds = scoped ? [] : sharedNeeds;
    if (citizen.record.status === "dead" || citizen.body.isDeceased()) {
      citizen.record.status = "dead";
      return;
    }

    const observation = citizen.body.observe();
    citizen.record.lastKnownPosition = observation.position;
    citizen.record.health = observation.health;
    citizen.record.hunger = observation.food;
    citizen.record.status = observation.spawned
      ? "online"
      : citizen.body.connected
        ? "connecting"
        : "offline";

    if (citizen.busy || !observation.spawned) {
      this.persistCitizen(citizen.record);
      return;
    }

    const currentScope = this.cognitionScope(citizen.record.id);
    const fresh: HighLevelDecision | undefined =
      citizen.pendingScope !== undefined && citizen.pendingScope !== currentScope
        ? undefined
        : citizen.pendingLlm;
    const bulletinIds = fresh ? (citizen.pendingBulletinEventIds ?? []) : [];
    citizen.pendingLlm = undefined;
    citizen.pendingScope = undefined;
    citizen.pendingBulletinEventIds = undefined;
    const modelDriven = this.modelDriven(citizen.record.id);
    if (modelDriven && fresh) {
      citizen.chosen = { decision: fresh, scope: currentScope, damaged: 0, stalls: 0 };
      const { since = Date.now(), times = 0 } = citizen.resting ?? {};
      citizen.resting = fresh.goal === "rest" ? { since, times: times + 1 } : undefined;
    }
    if (citizen.chosen && citizen.chosen.scope !== currentScope) citizen.chosen = undefined;
    const chosen = citizen.chosen;
    const llmDecision = modelDriven ? chosen?.decision : fresh;
    // A model is told what happened to it and may speak, with or without communities.
    const informed = scoped || modelDriven;
    if (fresh?.communication && informed && this.ops.canAcceptWork()) {
      performCommunicationIntent({
        store: this.store,
        speakerId: citizen.record.id,
        body: citizen.body,
        resolve: (username) => {
          const other = [...this.citizens.values()].find(
            (entry) =>
              entry.record.minecraftUsername.toLowerCase() === username.toLowerCase() ||
              entry.record.name.toLowerCase() === username.toLowerCase(),
          );
          return other
            ? {
                id: other.record.id,
                alive: other.record.status !== "dead" && !other.body.isDeceased(),
              }
            : undefined;
        },
        intent: fresh.communication,
        bulletinEventIds: bulletinIds,
        emit: (event) => this.emitIfLive(event),
      });
    }
    const now = Date.now();
    const llmDue =
      this.config.LLM_ENABLED &&
      (this.hooks.cognitionRouter ? !citizen.llmBusy : llmInFlight === 0) &&
      now - citizen.lastLlmAt > this.config.LLM_COOLDOWN_MS &&
      (scoped ||
        // It idles without a choice, so it has to be asked.
        modelDriven ||
        assignedNeeds.length > 1 ||
        (observation.food ?? 20) < 12 ||
        Boolean(observation.nearby.find((e) => e.hostile)));

    if (llmDue && this.ops.canAcceptWork()) {
      citizen.lastLlmAt = now;
      const started = Date.now();
      // Prepare all context before claiming an inference slot, so an error cannot strand it.
      const memoryRead = this.hooks.cognitionRouter
        ? { ok: true as const, value: this.store.getMemories(citizen.record.id) }
        : this.store.safeRead("getMemories", () => this.store.getMemories(citizen.record.id));
      const memories = memoryRead.ok
        ? retrieveRelevant(memoryRead.value, assignedNeeds.join(" "), 5)
        : [];
      const contextPack = informed
        ? buildCitizenContextPack({
            store: this.store,
            config: this.config,
            citizenId: citizen.record.id,
            deferDelivery: true,
            bulletinOnly: !scoped,
          })
        : undefined;
      // One clock reading, so every age in this prompt is measured from the same moment.
      const rememberedAt = Date.now();
      const persistentFacts = informed
        ? persistentFactsForCognition(this.store, citizen.record.id, rememberedAt)
        : [];
      const surroundings = citizen.body.lookAround();
      const bot = modelDriven ? citizen.body.getBot() : undefined;
      const places = bot
        ? ownPlaces({ body: citizen.body, bot, citizenId: citizen.record.id }, this.store)
        : [];
      const shelter = bot
        ? ownShelter({ body: citizen.body, bot, citizenId: citizen.record.id }, this.store)
        : undefined;
      // Its own, or one its group lets it use: the second is offered for use, and not told as a place of its own.
      const hasGroupChest =
        bot != null &&
        groupChests({ body: citizen.body, bot, citizenId: citizen.record.id }, this.store).length >
          0;
      const hasChest = places.some((place) => place.kind === "chest") || hasGroupChest;
      const mayBuildForGroup = this.store.groupBuildingsEnabled();
      // Also with the setting off, when an earlier run left such a building: what it reads of chests stays true.
      const groupBuildings =
        modelDriven &&
        this.store.getCommunityDirectory().communityOf(citizen.record.id) !== undefined &&
        (mayBuildForGroup || hasGroupChest);
      const prompt = {
        citizenName: citizen.record.name,
        health: observation.health,
        hunger: observation.food,
        ...(modelDriven && observation.closedIn ? { closedIn: true } : {}),
        community: this.store.hasCommunities()
          ? (this.store.getCommunityDirectory().communityOf(citizen.record.id) ?? "none")
          : undefined,
        communityMembers: fellowMembers(this.store, citizen.record.id),
        unavailableGoals: modelDriven
          ? [
              ...impossibleGoals(this.store, citizen.record.id, this.citizens.size),
              ...(hasChest ? [] : (["withdraw"] as const)),
              ...(hasBed(this.store, citizen.record.id, observation.inventory)
                ? []
                : (["sleep"] as const)),
              ...emptyHandedGoals(
                observation,
                hasChest || !this.store.hasScopedOwnership(),
                hasGroupChest,
              ),
              ...(groupBuildings && !mayBuildForGroup
                ? (["build_community_shelter"] as const)
                : []),
            ]
          : undefined,
        ...(groupBuildings ? { groupBuildings } : {}),
        // The label is set by the planner, not chosen: a model citizen is not told it is one.
        occupation: modelDriven ? undefined : citizen.record.occupation,
        inventory: observation.inventory.map((i) => `${i.name} x${i.count}`),
        ...(modelDriven && bot?.inventory ? { usedSlots: bot.inventory.items().length } : {}),
        // Without communities these are targets for a five-person settlement, which would be an assigned objective.
        settlementNeeds: modelDriven && !scoped ? [] : settlement.needs,
        memories: [
          ...memories.map((m) => rememberedText(m, rememberedAt)),
          ...persistentFacts,
          ...(scoped ? this.invitationLines(citizen.record.id) : []),
        ],
        nearbyCitizens: surroundings?.citizens.map((seen) => seen.name) ?? [],
        surroundings,
        ownPlaces: places.length
          ? describeOwnPlaces(citizen.body.position(), places)
          : bot && this.store.hasScopedOwnership()
            ? []
            : undefined,
        ...(shelter
          ? { ownShelter: shelter }
          : bot && this.store.hasScopedOwnership()
            ? { ownShelter: null }
            : {}),
        ...(modelDriven && citizen.resting
          ? {
              resting: {
                times: citizen.resting.times,
                minutes: Math.round((rememberedAt - citizen.resting.since) / 60_000),
              },
            }
          : {}),
        ...citizen.lastOutcome?.promptReceipts,
        ...contextPack?.promptExtras,
        ...(scoped
          ? {
              communicationGuide: communicationGuide(
                this.store.getCommunityDirectory().communityOf(citizen.record.id) !== undefined,
              ),
            }
          : {}),
      };
      llmInFlight += 1;
      citizen.llmBusy = true;
      const deathsWhenAsked = new Map(this.deaths);
      const epoch = citizen.llmEpoch ?? 0;
      let providerName = "unassigned";
      this.recorder.decisionStarted(citizen.record.id);
      const decisionWork = Promise.resolve()
        .then(() => {
          const cognition = this.cognitionFor(citizen.record.id);
          providerName = cognition.name;
          return cognition.decide(prompt);
        })
        .then((decision) => {
          lastLlmMs = Date.now() - started;
          if (!this.ops.canWrite()) return;
          if (
            (citizen.llmEpoch ?? 0) !== epoch ||
            this.cognitionScope(citizen.record.id) !== currentScope
          ) {
            this.emitIfLive(
              createEvent(
                "LLMSkipped",
                { error: "decision arrived after it was cancelled", provider: providerName },
                citizen.record.id,
              ),
            );
            return;
          }
          this.recorder.decisionEnded(citizen.record.id, decision.goal);
          if (this.modelDriven(citizen.record.id) && isHeuristicDecision(decision)) {
            // The model never answered, so the bulletin stays undelivered and nothing was chosen.
            const error = "heuristic fallback answer, not the citizen's choice";
            this.persistLlmCall({
              id: this.recorder.lastRequest(citizen.record.id),
              citizenId: citizen.record.id,
              latencyMs: lastLlmMs,
              ok: false,
              error,
            });
            this.emitIfLive(
              createEvent("LLMSkipped", { error, provider: providerName }, citizen.record.id),
            );
            return;
          }
          const acknowledged = new Set(contextPack?.acknowledge() ?? []);
          // An attack on someone who died while the model was answering was meant for that body.
          const stale = [...this.deaths].some(
            ([id, count]) => count !== deathsWhenAsked.get(id) && this.attacks(decision, id),
          );
          if (stale) this.recordStaleAttack(citizen.record.id);
          citizen.pendingLlm = stale ? undefined : decision;
          citizen.pendingScope = currentScope;
          citizen.pendingBulletinEventIds = contextPack?.bulletin.deliveredEventIds.map((id) =>
            acknowledged.has(id) ? id : "",
          );
          this.persistLlmCall({
            id: this.recorder.lastRequest(citizen.record.id),
            citizenId: citizen.record.id,
            latencyMs: lastLlmMs,
            ok: true,
            goal: decision.goal,
            reason: decision.reason,
          });
          this.emitIfLive(
            createEvent(
              "LLMDecisionMade",
              {
                goal: decision.goal,
                ...(decision.targetResource ? { targetResource: decision.targetResource } : {}),
                reason: decision.reason,
                provider: providerName,
              },
              citizen.record.id,
            ),
          );
        })
        .catch((error: unknown) => {
          lastLlmMs = Date.now() - started;
          if (!this.ops.canWrite()) return;
          // Stored and shown on the dashboard. Each provider has already removed its own key.
          const safe = redactError(error, [this.config.OPENAI_API_KEY]);
          const message = safe instanceof Error ? safe.message : String(safe);
          this.recorder.decisionEnded(citizen.record.id);
          this.persistLlmCall({
            id: this.recorder.lastRequest(citizen.record.id),
            citizenId: citizen.record.id,
            latencyMs: lastLlmMs,
            ok: false,
            error: message,
          });
          this.emitIfLive(
            createEvent(
              "LLMSkipped",
              { error: message, provider: providerName },
              citizen.record.id,
            ),
          );
        })
        .finally(() => {
          llmInFlight = Math.max(0, llmInFlight - 1);
          citizen.llmBusy = false;
        });
      void this.ops.track(decisionWork);
    }

    const plan = planCitizen({
      citizenId: citizen.record.id,
      observation,
      settlement,
      assignedNeeds,
      llmGoal: llmDecision?.goal,
      llmReason: llmDecision?.reason,
      llmTargetCitizen: llmDecision?.targetCitizenId,
      llmTargetResource: llmDecision?.targetResource,
      llmTargetCount: llmDecision?.targetCount,
      modelDriven,
      lastOutcome: citizen.lastOutcome,
      backedOffReflexes: new Set(
        [...(citizen.reflexRetryAt ?? [])]
          .filter(([, at]) => at > Date.now())
          .map(([name]) => name),
      ),
      home: (() => {
        const home = this.store.getCitizenHome(citizen.record.id);
        return home
          ? {
              homeId: home.homeId,
              bed: home.bed,
              status: home.status,
              origin: home.origin,
              entrance: home.entrance,
              personalChest: home.personalChest,
            }
          : undefined;
      })(),
      availableHomes: scoped ? observedHomeCandidates(observation) : undefined,
      knownSites: this.store.hasScopedOwnership()
        ? [
            ...scopedFarmSites(this.store, citizen.record.id, observation.dimension),
            ...scopedFishingSites(this.store, citizen.record.id, observation.dimension),
            ...scopedMiningSites(this.store, citizen.record.id, observation.dimension),
          ]
        : undefined,
      authorizedStorage: this.store.hasScopedOwnership()
        ? scopedStorageCandidate(this.store, citizen.record.id, observation.dimension)
        : undefined,
    });
    // An attack is one attempt: whatever runs now, the choice is spent, so no interrupted attack resumes.
    if (chosen && chosen.decision.goal === "attack_citizen") {
      citizen.chosen = undefined;
      if (plan.source !== "llm") {
        this.recordDisplacement(
          citizen.record.id,
          "attack_citizen",
          "drop",
          "an interrupted attack is not resumed",
        );
      }
    }
    citizen.lastPlan = plan;
    citizen.record.currentGoal = plan.goal;
    citizen.record.currentTask = plan.task;
    citizen.record.currentAction = plan.action;
    citizen.record.decisionSource = plan.source;
    citizen.record.reason = plan.reason;
    if (plan.occupation) citizen.record.occupation = plan.occupation;
    this.persistCitizen(citizen.record);
    if (plan.idle) return;

    // Only actions with a scoped executor may use community state.
    const scopedHomeUse =
      ["returnHome", "waitInsideHome", "sleep", "seekSafety"].includes(plan.action) &&
      Boolean(scoped && scopedHome(this.store, citizen.record.id, observation.dimension));
    if (
      scoped &&
      !scopedHomeUse &&
      !new Set([
        "depositItems",
        "withdrawItems",
        "buildStructure",
        "buildShelter",
        "buildCommunityShelter",
        "gatherFood",
        "eatFood",
        "mineBlock",
        "mineOre",
        "craftItem",
        "obtainItem",
        "workFarmPlot",
        "fishShore",
        "travelTowardHousing",
        "returnToSettlement",
        "blocked",
        "flee",
        "attack",
        "observeNearby",
        "wander",
        "deferCapability",
        "claimHome",
        "sleepInBed",
        "giveItem",
        "attackCitizen",
        "leaveCommunity",
        "joinCommunity",
        "inviteCitizen",
        "takeCover",
        "goHome",
      ]).has(plan.action)
    ) {
      if (plan.source === "llm") citizen.chosen = undefined;
      citizen.record.currentAction = undefined;
      citizen.record.reason = `Community action '${plan.action}' is not available in this runtime`;
      this.persistCitizen(citizen.record);
      this.emitIfLive(
        createEvent(
          "TaskFailed",
          {
            task: plan.task,
            success: false,
            code: "UNSUPPORTED_ACTION",
            summary: `Task ${plan.task} failed: ${citizen.record.reason}`,
            error: citizen.record.reason,
            visibility: { class: "actor_private" },
          },
          citizen.record.id,
        ),
      );
      return;
    }

    if (plan.task !== "observe") {
      this.emitIfLive(
        createEvent(
          "TaskStarted",
          { task: plan.task, goal: plan.goal, source: plan.source, reason: plan.reason },
          citizen.record.id,
        ),
      );
    }

    const ctx = bodyContext(citizen.body, undefined, this.events, citizen.record.id);
    if (!ctx) return;
    if (!this.ops.canAcceptWork()) return;

    const displaced = plan.modelProvenance;
    if (modelDriven && displaced?.kind === "overridden_safety") {
      this.recordDisplacement(citizen.record.id, displaced.goal, plan.action, displaced.reason);
    }
    // Ends the choice this action carried out, and never a newer one.
    const endChoice = () => {
      if (plan.source === "llm" && citizen.chosen === chosen) citizen.chosen = undefined;
    };

    citizen.busy = true;
    citizen.abort = new AbortController();
    ctx.signal = citizen.abort.signal;

    const taskStarted = Date.now();
    let damaged = false;
    const watch = ["flee", "attack", "attackCitizen", "takeCover", "goHome"].includes(plan.action)
      ? undefined
      : watchThreats(citizen.body, citizen.abort, (reason) => {
          damaged = reason.startsWith(DAMAGE_REASON);
        });
    let outcomeRecorded = false;
    const recordOutcome = (result: ActionResult, stopped?: string) => {
      outcomeRecorded = true;
      const previousOutcome = citizen.lastOutcome;
      citizen.lastOutcome = lastOutcomeFrom(plan, result, previousOutcome);
      citizen.lastOutcome.promptReceipts = recordActionReceipts(
        previousOutcome?.promptReceipts,
        citizen.lastOutcome,
        plan,
        modelDriven,
        unfinishedStep(plan.task, result),
        stopped,
      );
      this.reportWrite(
        "lastOutcome",
        this.store.safeWrite("lastOutcome", () =>
          persistCitizenLastOutcome(this.store, citizen.record.id, citizen.lastOutcome!),
        ),
      );
    };
    const taskWork = executePlan(ctx, plan, this.store, this.events, this.runtime)
      .then((rawResult) => {
        const result =
          watch?.tripped && !rawResult.success
            ? { ...rawResult, code: INTERRUPTED_BY_THREAT }
            : rawResult;
        lastTaskMs = Date.now() - taskStarted;
        if (!this.ops.canWrite()) return;
        if (modelDriven && plan.source === "llm" && watch?.tripped && !result.success) {
          this.recordDisplacement(
            citizen.record.id,
            plan.goal,
            "abort",
            "a nearby threat or damage stopped the action",
          );
        }
        if (plan.source === "reflex" && HUNGER_REFLEX_TASKS.has(plan.task)) {
          const retryAt = (citizen.reflexRetryAt ??= new Map());
          if (physicalWorkComplete(result)) retryAt.delete(plan.task);
          else if (result.success || !isStoppedCode(result.code))
            retryAt.set(plan.task, Date.now() + HUNGER_REFLEX_BACKOFF_MS);
        }
        const stopped = chosen
          ? this.settleChoice(citizen, chosen, plan, result, damaged)
          : undefined;
        recordOutcome(result, stopped);
        // Surveying is not reported, so it leaves no memory either: a memory needs the event it came from.
        if (plan.task !== "observe") {
          // The event's summary is the memory's text: that is what lets the provenance guard accept it.
          const memory = completionMemoryForTask(plan.task, result);
          const event = createEvent(
            result.success ? "TaskCompleted" : "TaskFailed",
            {
              task: plan.task,
              summary: memory,
              // A step is not a finished task: the citizen must not read "TaskCompleted" for it in its bulletin.
              visibility: {
                class: unfinishedStep(plan.task, result) ? "observer_only" : "actor_private",
              },
              success: result.success,
              persisted: result.success ? persistConfirmed(result) : false,
              code: result.success ? undefined : result.code,
              error: result.success ? undefined : result.error,
            },
            citizen.record.id,
          );
          this.emitIfLive(event);
          if (memory) {
            this.persistMemory(
              // Success and failure weigh the same: the store reads by weight first, so heavier failures would push
              // successes out. A finished shelter weighs more, so days of routine do not bury it.
              createMemory(
                citizen.record.id,
                "episodic",
                memory,
                memory === "Completed build_shelter" ? 0.6 : 0.4,
              ),
              { sourceEventId: event.id },
            );
          }
        }
        this.maybeSocial(citizen, result.success);
      })
      .catch((error: unknown) => {
        lastTaskMs = Date.now() - taskStarted;
        if (!this.ops.canWrite()) return;
        endChoice();
        // Or the citizen would go on reading the receipt of the attempt before. An action that did return keeps its own.
        if (!outcomeRecorded) {
          const code = watch?.tripped
            ? INTERRUPTED_BY_THREAT
            : ctx.signal?.aborted
              ? "CANCELLED"
              : "UNKNOWN";
          recordOutcome(fail(code, String(error), lastTaskMs));
        }
        this.emitIfLive(
          createEvent("TaskFailed", { task: plan.task, error: String(error) }, citizen.record.id),
        );
      })
      .finally(() => {
        watch?.stop();
        citizen.busy = false;
      });
    void this.ops.track(taskWork);
  }

  /**
   * After an action for a choice: a failure ends it, and so does finishing a one-off goal. Ongoing activities stand.
   * Repeated damage or repeated attempts that change nothing drop it, so it cannot go round for ever.
   * Returns why it was dropped, for the citizen to be told.
   */
  private settleChoice(
    citizen: RuntimeCitizen,
    choice: Choice,
    plan: PlannedTask,
    result: ActionResult,
    damaged: boolean,
  ): string | undefined {
    if (plan.source !== "llm" || citizen.chosen !== choice) return undefined;
    const drop = (reason: string, told: string) => {
      citizen.chosen = undefined;
      this.recordDisplacement(citizen.record.id, plan.goal, "drop", reason);
      return told;
    };
    // Daylight is not an interruption: trying again at once cannot help, so the citizen chooses anew.
    if (!result.success && (!isStoppedCode(result.code) || result.code === "NOT_SLEEP_TIME")) {
      citizen.chosen = undefined;
    } else if (finished(plan.task, result)) {
      // Before the drops below: finished work was not stopped, whatever happened during its last step.
      citizen.chosen = undefined;
    } else if (damaged && ++choice.damaged >= FAILURE_BACKOFF_STREAK) {
      return drop("damage kept interrupting it", `damage interrupted it ${choice.damaged} times`);
    } else if (madeProgress(result)) {
      choice.stalls = 0;
      if (plan.task === "defend") {
        const near = citizen.body.observe().nearby.some((e) => e.hostile && e.distance < 8);
        if (!near) citizen.chosen = undefined;
      } else if (!BUILD_TASKS.has(plan.task) && !ONGOING_TASKS.has(plan.task)) {
        citizen.chosen = undefined;
      }
    } else if (
      // A hostile leads to a flee reflex, which is not the choice stalling.
      !(result.success === false && result.code === INTERRUPTED_BY_THREAT) &&
      ++choice.stalls >= FAILURE_BACKOFF_STREAK
    ) {
      return drop(
        "repeated attempts made no progress",
        `${choice.stalls} attempts made no progress`,
      );
    }
    return undefined;
  }

  /** Private to the invited citizen: it goes into that citizen's prompt only. */
  private invitationLines(citizenId: string): string[] {
    const names = new Map(this.store.getCitizens().map((c) => [c.id, c.name]));
    const member = this.store.getCommunityDirectory().communityOf(citizenId) !== undefined;
    // A member is not offered join_community, so it is told what stands in the way.
    const how = (inviter: string) =>
      member
        ? "you cannot join while you belong to another community"
        : `join_community, naming ${inviter}`;
    return standingInvitations(this.store, citizenId).map((invitation) => {
      const minutes = Math.ceil((invitation.expiresAt - Date.now()) / 60_000);
      const inviter = names.get(invitation.inviterId) ?? invitation.inviterId;
      return `${inviter} invited you to join community ${invitation.communityId}. The invitation stands for ${minutes} more minutes (${how(inviter)}).`;
    });
  }

  private maybeSocial(citizen: RuntimeCitizen, taskSucceeded: boolean): void {
    if (!this.ops.canWrite() || !this.store.isOpen()) return;
    if (citizen.body.isDeceased() || citizen.record.status === "dead") return;
    // Canned words and trust changes are software's, not the citizen's.
    if (this.modelDriven(citizen.record.id) || this.store.hasCommunities()) return;
    const task = citizen.lastPlan?.task ?? "";
    const goal = citizen.lastPlan?.goal ?? "";
    // Deferred / unsupported voluntary goals must not fabricate help, rest, or cooperation evidence.
    if (
      task === "observe" ||
      task === "eat" ||
      task === "deposit" ||
      task === "unsupported_goal" ||
      task === "help_citizen" ||
      task === "rest" ||
      isDeferredGoal(goal)
    ) {
      this.maybeProximity(citizen);
      return;
    }

    const other = this.chooseJointWorker(citizen);
    if (!other) {
      this.maybeProximity(citizen);
      return;
    }

    // Only verified joint work — never invent "helped" from an LLM help_citizen intention.
    const trigger = "cooperated";
    const cause = "joint_work";
    const decision = this.social.considerConversation({
      cause,
      trigger,
      speaker: citizen.record.name,
      other: other.record.name,
      topic: task,
      speakChance: 0.18,
    });

    if (decision.applyRelationship && taskSucceeded) {
      const relRead = this.store.safeRead("getRelationship", () =>
        this.store.getRelationship(citizen.record.id, other.record.id),
      );
      if (!relRead.ok) return;
      const rel = applySocialEvent(relRead.value, trigger);
      const wrote = this.persistRelationship(rel);
      if (!wrote.ok) {
        // Physical/social moment may have happened; do not claim a durable relationship change.
        return;
      }
      this.social.noteRelationshipApplied(citizen.record.name, other.record.name, trigger, task);
      this.emitIfLive(
        createEvent(
          "RelationshipChanged",
          {
            otherId: other.record.id,
            trigger,
            cause,
            trust: rel.trust,
            affection: rel.affection,
            respect: rel.respect,
            resentment: rel.resentment,
            familiarity: rel.familiarity,
          },
          citizen.record.id,
        ),
      );
    }

    if (!decision.shouldSpeak || !decision.message) return;
    citizen.lastChatAt = Date.now();
    void citizen.body.chat(decision.message);
    const spoken = createEvent(
      "ConversationOccurred",
      {
        message: decision.message,
        other: other.record.name,
        cause,
        // Only the speaker may read it back, as its own line.
        visibility: { class: "actor_private" },
      },
      citizen.record.id,
    );
    this.emitIfLive(spoken);
    this.persistMemory(
      createMemory(citizen.record.id, "social", decision.message, 0.5, other.record.id),
      { sourceEventId: spoken.id },
    );
  }

  private chooseJointWorker(citizen: RuntimeCitizen): RuntimeCitizen | undefined {
    const task = citizen.lastPlan?.task;
    if (!task) return undefined;
    const origin = citizen.body.position();
    const nearby = citizen.body
      .nearbyPlayers(8)
      .map((p) => this.get(p.username))
      .filter((c): c is RuntimeCitizen => {
        if (!c) return false;
        return c.record.id !== citizen.record.id && !c.body.isDeceased();
      });
    return nearby.find((other) => {
      if (!other.busy || !other.lastPlan) return false;
      if (!origin || !other.body.position()) return false;
      return sameWorkFamily(task, other.lastPlan.task);
    });
  }

  private maybeProximity(citizen: RuntimeCitizen): void {
    if (!this.ops.canWrite() || !this.store.isOpen()) return;
    const other = citizen.body
      .nearbyPlayers(6)
      .map((p) => this.get(p.username))
      .find((c): c is RuntimeCitizen => {
        if (!c) return false;
        return c.record.id !== citizen.record.id && !c.body.isDeceased();
      });
    if (!other) return;
    const pair = [citizen.record.id, other.record.id].sort().join("::");
    const now = Date.now();
    if (now - (this.lastProximityAt.get(pair) ?? 0) < 5 * 60_000) return;
    this.lastProximityAt.set(pair, now);
    const relRead = this.store.safeRead("getRelationship", () =>
      this.store.getRelationship(citizen.record.id, other.record.id),
    );
    if (!relRead.ok) return;
    this.persistRelationship(applySocialEvent(relRead.value, "proximity"));
  }

  private handleDeathEvent(event: SimEvent): void {
    if (!this.store.isOpen()) return;
    const id = event.citizenId;
    if (!id) return;
    this.handleBodyDied(event);
    const position = asVec3(event.payload.position);
    let first = false;
    this.reportWrite(
      "markDeceased",
      this.store.safeWrite("markDeceased", () => {
        first = this.store.markDeceased(id, event.timestamp, position);
      }),
    );
    const citizen = this.citizens.get(id);
    if (citizen) {
      citizen.abort?.abort();
      citizen.busy = false;
      citizen.body.markDeceased();
      citizen.record.status = "dead";
      citizen.record.diedAt = event.timestamp;
      citizen.record.deathPosition = position;
      citizen.record.currentTask = undefined;
      citizen.record.currentAction = undefined;
      citizen.record.reason = "deceased";
    }
    if (!first) return;
  }

  private performance(): PerformanceSnapshot {
    const cutoff = Date.now() - 60_000;
    while (this.eventTimes.length > 0) {
      const oldest = this.eventTimes[0];
      if (oldest === undefined || oldest >= cutoff) break;
      this.eventTimes.shift();
    }
    const avg =
      this.tickSamples.length === 0
        ? 0
        : Math.round(this.tickSamples.reduce((sum, n) => sum + n, 0) / this.tickSamples.length);
    return {
      tickMs: this.lastTickMs,
      avgTickMs: avg,
      lastTaskMs,
      pathMs: lastPathDurationMs(),
      activePaths: activePathCount(),
      llmInFlight,
      llmLastMs: lastLlmMs,
      eventsLastMinute: this.eventTimes.length,
      reconnectAttempts: [...this.citizens.values()].reduce(
        (sum, c) => sum + c.body.reconnectAttempts(),
        0,
      ),
    };
  }

  private logPerformance(): void {
    const perf = this.performance();
    console.log(
      `[perf] tick=${perf.tickMs}ms avgTick=${perf.avgTickMs}ms task=${perf.lastTaskMs}ms path=${perf.pathMs}ms activePaths=${perf.activePaths} llmInFlight=${perf.llmInFlight} llm=${perf.llmLastMs}ms events/min=${perf.eventsLastMinute} reconnects=${perf.reconnectAttempts}`,
    );
  }

  private refreshSnapshot(): void {
    if (!this.store.isOpen()) return;
    const names: Record<string, string> = {};
    const citizens = [...this.citizens.values()].map((c) => {
      names[c.record.id] = c.record.name;
      names[c.record.name] = c.record.name;
      return {
        ...c.record,
        inventory: c.body.inventory(),
        connected: c.body.connected,
        busy: c.busy,
      };
    });
    const rawEvents = this.events.getRecent(80);
    const settlement = this.store.safeRead("snapshot.settlement", () => this.store.getSettlement());
    const memories = this.store.safeRead("snapshot.memories", () =>
      citizens.flatMap((c) => this.store.getMemories(c.id, 5)),
    );
    const relationships = this.store.safeRead("snapshot.relationships", () =>
      citizens.flatMap((c) => this.store.listRelationships(c.id)),
    );
    const llmCalls = this.store.safeRead("snapshot.llmCalls", () => this.store.recentLlmCalls(30));
    if (!settlement.ok || !memories.ok || !relationships.ok || !llmCalls.ok) return;
    this.snapshot = {
      updatedAt: new Date().toISOString(),
      population: this.citizens.size,
      activeBots: citizens.filter((c) => c.connected).length,
      citizens,
      settlement: settlement.value,
      events: rawEvents,
      presentedEvents: rawEvents.map((event) => formatSimEvent(event, names)),
      memories: memories.value,
      relationships: relationships.value,
      llmCalls: llmCalls.value,
      performance: this.performance(),
    };
  }
}

export type DashboardSnapshot = {
  updatedAt: string;
  population: number;
  activeBots: number;
  citizens: Array<
    CitizenRecord & {
      inventory: Array<{ name: string; count: number }>;
      connected: boolean;
      busy: boolean;
    }
  >;
  settlement: SettlementState;
  events: SimEvent[];
  presentedEvents: PresentedEvent[];
  memories: ReturnType<CivilizationStore["getMemories"]>;
  relationships: ReturnType<CivilizationStore["listRelationships"]>;
  llmCalls: Array<Record<string, unknown>>;
  performance: PerformanceSnapshot;
};

function emptySnapshot(): DashboardSnapshot {
  return {
    updatedAt: new Date().toISOString(),
    population: 0,
    activeBots: 0,
    citizens: [],
    settlement: {
      id: "settlement_first",
      name: "First Settlement",
      food: 0,
      wood: 0,
      stone: 0,
      beds: 0,
      housingCapacity: 0,
      tools: 0,
      shelterComplete: false,
      needs: [],
    },
    events: [],
    presentedEvents: [],
    memories: [],
    relationships: [],
    llmCalls: [],
    performance: {
      tickMs: 0,
      avgTickMs: 0,
      lastTaskMs: 0,
      pathMs: 0,
      activePaths: 0,
      llmInFlight: 0,
      llmLastMs: 0,
      eventsLastMinute: 0,
      reconnectAttempts: 0,
    },
  };
}

const ONGOING_TASKS = new Set(["gather_wood", "gather_food", "mine_stone", "explore"]);
const BUILD_TASKS = new Set(["build_shelter", "build_community_shelter", "contribute_to_project"]);

/** A step that worked while its task is not done: a build says when it is complete, other tasks say when they are not. */
function unfinishedStep(task: string, result: ActionResult): boolean {
  if (!result.success) return false;
  const data = result.data as { complete?: unknown; unfinished?: unknown } | undefined;
  return BUILD_TASKS.has(task) ? data?.complete !== true : data?.unfinished === true;
}

/**
 * Whether a one-off task is done. One placed block is a step: only the build itself says when it is complete. An ongoing
 * task never is, and a fight ends when no hostile is near.
 */
function finished(task: string, result: ActionResult): boolean {
  if (!result.success || !physicalWorkComplete(result) || unfinishedStep(task, result))
    return false;
  if (BUILD_TASKS.has(task)) return true;
  return task !== "defend" && !ONGOING_TASKS.has(task) && madeProgress(result);
}

/** Whether the attempt changed anything: a block placed, or supplies `gained` for a build that is not complete yet. */
function madeProgress(result: ActionResult): boolean {
  if (!result.success || !physicalWorkComplete(result)) return false;
  const data = result.data as
    { complete?: unknown; placedThisCall?: unknown; gained?: unknown } | undefined;
  if (typeof data?.placedThisCall === "number") return data.placedThisCall > 0;
  if (typeof data?.gained === "boolean") return data.gained;
  return data?.complete !== false;
}

function asVec3(value: unknown): Vec3 | undefined {
  if (!value || typeof value !== "object") return undefined;
  const pos = value as { x?: unknown; y?: unknown; z?: unknown };
  if (typeof pos.x !== "number" || typeof pos.y !== "number" || typeof pos.z !== "number")
    return undefined;
  return { x: pos.x, y: pos.y, z: pos.z };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export { CivilizationStore } from "./store.js";
