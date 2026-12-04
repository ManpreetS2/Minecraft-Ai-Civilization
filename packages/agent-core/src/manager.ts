import { runtimeDecisionBinding, type PaidRequestGate } from "@civ/cognition/routing";
import { MinecraftBody, VALID_USERNAME, activePathCount, lastPathDurationMs, pathMetrics } from "@civ/minecraft-adapter";
import { createCognition, isDecisionStale, type CognitionProvider, type CognitionPrompt, type DecisionAssumptions, type HighLevelDecision, type LastActionFeedback } from "@civ/cognition";
import { createMemory, retrieveRelevant } from "@civ/memory";
import { applySocialEvent, sameWorkFamily, SocialDirector } from "@civ/society";
import {
  createEvent,
  DEFAULT_CITIZENS,
  isMechanicsProbeUsername,
  isThreeCitizenDemo,
  validateThreeCitizenDemo,
  EventBus,
  EventLoopMonitor,
  FOOD_ITEM_NAMES,
  formatSimEvent,
  yieldEventLoop,
  type AppConfig,
  type BodyObservation,
  type CitizenRecord,
  type PresentedEvent,
  type SettlementNeed,
  type SettlementState,
  type SimEvent,
  type Vec3,
} from "@civ/shared";
import { buildCitizenContextPack, ensureCitizenPersonality, persistentFactsForCognition } from "./citizen-context.js";
import {
  COMMUNICATION_GUIDE,
  hearersOf,
  performCommunicationIntent,
  scopeSettlementForCitizen,
  sitesKnownTo,
  speakNearby,
} from "./community-comms.js";
import { seedCommunitiesOnce } from "./community-config.js";
import { minecraftKnowledge } from "@civ/minecraft-knowledge";
import { Vec3 as Vec3Class } from "vec3";
import { authorizedWorkStorage } from "./activity-choice.js";
import { listAvailableHomes } from "./available-homes.js";
import { OWNED_SHELTER_DEFERRAL_CODES } from "./failure-backoff.js";
import { experimentWorkAssignment, planCitizen, type LastOutcome, type PlannedTask, type WorkRole } from "./planner.js";
import { shouldAbortActiveWorkForCurfew } from "./curfew-runtime.js";
import {
  cancelCitizenWork,
  decisionKind,
  lastOutcomeFrom,
  loadCitizenLastOutcome,
  physicalWorkComplete,
  persistCitizenLastOutcome,
  skillStatusOf,
  taskEventType,
} from "./task-recovery.js";
import { listDiscoveredSites, visibleShoresFromWorld } from "./discovered-sites.js";
import { bindActionEvidence, type ActionEvidenceSink } from "./action-evidence.js";
import { actionBoundaryFor } from "./action-boundary.js";
import { emptyWorkstations, knownScopedFurnaces } from "./workstations.js";
import { bodyContext, completeVerifiedTransfer, completionMemoryForTask, executePlan } from "./executor.js";
import { deriveSettlementInventory, type SettlementInventoryView } from "./inventory-view.js";
import { SettlementRuntime } from "./settlement-runtime.js";
import type { SettlementProject } from "./projects.js";
import { CivilizationStore, type StoreWriteResult } from "./store.js";
import { openOfflineRuntimeStore } from "./runtime-launch-policy.js";
import { DirectiveBoard } from "./directives.js";
import { applyBodyRespawn, applyTemporaryBodyDeath, applyTerminalDeath } from "./lifecycle.js";
import { OperationTracker, registerEventOperationTracker, type DrainResult } from "./operation-tracker.js";
import type { DirectiveMode, HumanDirective } from "./directive-parse.js";

/** One provider per citizen. Structural, so a registry from @civ/cognition/routing satisfies it directly. */
export type CitizenCognitionRouter = {
  readonly ownerGate?: PaidRequestGate;
  providerFor(citizenId: string): CognitionProvider & { cancel(): void; suspend?(reason: string): void; resume?(): void };
  closeAll(): void;
};

export type AgentManagerHooks = {
  drainTimeoutMs?: number;
  /** The same owner gate supplied to the registry; persistence is owned by the provider. */
  ownerGate?: PaidRequestGate;
  /** Run identity supplied by the trusted registry composition root. */
  cognitionRunId?: string;
  /** When set, every citizen decides through its own provider and the shared provider is never used. */
  cognitionRouter?: CitizenCognitionRouter;
  /** Trusted operator roster, never model/tool input. Names are Minecraft usernames. */
  roster?: readonly { id: string; name: string }[];
  /** Dependency injection for offline bodies; normal runtime uses MinecraftBody. */
  createBody?: (options: ConstructorParameters<typeof MinecraftBody>[0]) => MinecraftBody;
};

type RuntimeCitizen = {
  record: CitizenRecord;
  body: MinecraftBody;
  busy: boolean;
  /** True until the current physical action has lost permission to mutate, even if busy was cleared. */
  actionLive?: boolean;
  abort?: AbortController;
  lastLlmAt: number;
  /** A decision of this citizen's own is pending. Used only with a cognitionRouter. */
  llmBusy?: boolean;
  /** Bumped when a pending decision stops applying, so one that arrives later is discarded. */
  llmEpoch?: number;
  /** What the pending decision was based on. */
  pendingLlmAssumptions?: DecisionAssumptions;
  lastChatAt: number;
  lastPlan?: PlannedTask;
  lastOutcome?: LastOutcome;
  pendingLlm?: HighLevelDecision;
  /** The bulletin shown in the prompt that produced pendingLlm: all a share_bulletin_line can refer to. */
  pendingBulletinEventIds?: readonly string[];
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

function decisionAssumptions(observation: BodyObservation): DecisionAssumptions {
  return {
    version: 1,
    createdAtMs: Date.now(),
    hunger: observation.food,
    health: observation.health,
    hasFoodInInventory: observation.inventory.some((item) => FOOD_ITEM_NAMES.has(item.name) && item.count > 0),
    nearbyHostile: observation.nearby.some((entity) => entity.hostile && (entity.distance ?? 0) < 12),
  };
}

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
  private stopPromise?: Promise<void>;
  private lastDrain?: DrainResult;
  private readonly ops = new OperationTracker();
  private readonly hooks: AgentManagerHooks;
  private snapshot: DashboardSnapshot;
  private lastTickMs = 0;
  private runId = "";
  private ownerStopped = false;
  private readonly stoppedCitizens = new Set<string>();
  private readonly loop = new EventLoopMonitor();
  private readonly runtime = new SettlementRuntime();
  private readonly directives: DirectiveBoard;
  private readonly pendingDrops = new Map<string, { item: string; count: number; giverId: string; giverBefore: number }>();

  constructor(config: AppConfig, store?: CivilizationStore, hooks?: AgentManagerHooks) {
    this.config = { ...config };
    const routerGate = hooks?.cognitionRouter?.ownerGate;
    if (hooks?.ownerGate && hooks.cognitionRouter && routerGate !== hooks.ownerGate) {
      throw new Error("Manager and registry must use the same gate object");
    }
    this.hooks = { ...hooks, ownerGate: hooks?.ownerGate ?? routerGate };
    if (this.hooks.cognitionRunId !== undefined && this.hooks.cognitionRunId !== this.config.SIM_RUN_ID) {
      throw new Error("Registry and manager require the same explicit run ID");
    }
    if (this.hooks.ownerGate) {
      const gateRun = this.hooks.ownerGate.snapshot.runId;
      if (!config.SIM_RUN_ID || (gateRun !== undefined && gateRun !== config.SIM_RUN_ID)) {
        throw new Error("Owner gate and manager require the same explicit run ID");
      }
      this.hooks.ownerGate.signal.addEventListener("abort", () => {
        this.ownerStopped = true;
        for (const citizen of this.citizens.values()) this.cancelCognition(citizen.record.id, "owner-revoked");
      }, { once: true });
    }
    if (this.hooks.roster) {
      const ids = new Set<string>();
      const names = new Set<string>();
      if (!this.hooks.roster.length || this.config.DEMO_PROFILE !== "none") throw new Error("Explicit roster requires nonempty identities and demo profile none");
      for (const identity of this.hooks.roster) {
        if (!identity.id.trim() || ids.has(identity.id) || !VALID_USERNAME.test(identity.name) || names.has(identity.name.toLowerCase()) || isMechanicsProbeUsername(identity.name) || isMechanicsProbeUsername(identity.id)) throw new Error("Invalid or duplicate roster identity/username");
        ids.add(identity.id); names.add(identity.name.toLowerCase());
      }
      // Caller mutation cannot silently replace an identity after validation.
      this.hooks = { ...this.hooks, roster: this.hooks.roster.map((identity) => ({ ...identity })) };
    }
    this.store = store ?? openOfflineRuntimeStore(config.DATABASE_PATH);
    this.cognition = this.hooks.cognitionRouter
      ? { name: "router-only", decide: async () => { throw new Error("A routed citizen must use its assigned provider"); } }
      : createCognition(config);
    this.snapshot = emptySnapshot();
    this.directives = new DirectiveBoard(
      this.store,
      this.events,
      () => this.config.HUMAN_DIRECTIVES_ENABLED,
      () => this.runId,
    );
    registerEventOperationTracker(this.events, this.ops);
    this.events.on((event) => {
      this.eventTimes.push(Date.now());
      if (!this.ops.canWrite() || !this.store.isOpen()) return;
      const wrote = this.store.safeWrite("appendEvent", () => this.store.appendEvent(event));
      if (!wrote.ok) return;
      if (event.type === "CitizenDied") this.handleDeathEvent(event);
      if (event.type === "CitizenBodyDied") this.handleBodyDied(event);
      if (event.type === "CitizenRespawned") this.handleRespawned(event);
      if (event.type === "CitizenDisconnected" || event.type === "CitizenKicked") {
        this.cancelCognition(event.citizenId ?? "", event.type);
        const disconnected = this.citizens.get(event.citizenId ?? "");
        if (disconnected) cancelCitizenWork(disconnected);
      }
      if (event.type === "CitizenSpawned") this.resumeCognition(event.citizenId ?? "");
      if (event.type === "ItemTransferred" || event.type === "ItemDropped") this.notePendingDrop(event);
    });
  }

  pendingOps(): number {
    return this.ops.size;
  }

  /** Last shutdown drain outcome (undefined until stop() runs). */
  lastShutdownDrain(): DrainResult | undefined {
    return this.lastDrain;
  }

  private canRun(): boolean {
    return this.running && this.ops.canAcceptWork() && this.store.isOpen();
  }

  private reportWrite(label: string, result: StoreWriteResult): boolean {
    if (result.ok) return true;
    if (result.reason === "closed") {
      console.warn(`[shutdown] skipped durable write after close: ${label}`);
      return false;
    }
    console.error(`[store] durable write failed (${label})`, result.error);
    return false;
  }

  private writeCitizen(record: CitizenRecord): boolean {
    if (!this.ops.canWrite() || !this.store.isOpen()) return false;
    return this.reportWrite(
      "upsertCitizen",
      this.store.safeWrite("upsertCitizen", () => this.store.upsertCitizen(record)),
    );
  }

  private writeMemory(...args: Parameters<CivilizationStore["addMemory"]>): boolean {
    if (!this.ops.canWrite() || !this.store.isOpen()) return false;
    return this.reportWrite(
      "addMemory",
      this.store.safeWrite("addMemory", () => this.store.addMemory(...args)),
    );
  }

  private writeRelationship(...args: Parameters<CivilizationStore["saveRelationship"]>): boolean {
    if (!this.ops.canWrite() || !this.store.isOpen()) return false;
    return this.reportWrite(
      "saveRelationship",
      this.store.safeWrite("saveRelationship", () => this.store.saveRelationship(...args)),
    );
  }

  private writeLlmCall(...args: Parameters<CivilizationStore["logLlmCall"]>): boolean {
    if (!this.ops.canWrite() || !this.store.isOpen()) return false;
    return this.reportWrite(
      "logLlmCall",
      this.store.safeWrite("logLlmCall", () => this.store.logLlmCall(...args)),
    );
  }

  private emitIfLive(event: SimEvent): void {
    if (!this.ops.canWrite() || !this.store.isOpen()) return;
    this.events.emit(event);
  }

  getSnapshot(): DashboardSnapshot {
    return this.snapshot;
  }

  list(): RuntimeCitizen[] {
    return [...this.citizens.values()];
  }

  /** Records each physical gather on this manager's event bus as it executes. Pass undefined to detach. */
  setActionEvidence(sink: ActionEvidenceSink | undefined): void {
    bindActionEvidence(this.events, sink);
  }

  get(name: string): RuntimeCitizen | undefined {
    return [...this.citizens.values()].find((c) => c.record.name.toLowerCase() === name.toLowerCase());
  }

  /**
   * Connect roster bodies. `deferTicks` skips the first planner tick so a
   * WORLD-LAB launcher can inspect spawn (pond vs house) before Atlas acts.
   * Default remains: connect then tick immediately.
   */
  async start(count = this.hooks.roster?.length ?? this.config.SIM_CITIZEN_COUNT, options?: { deferTicks?: boolean }): Promise<void> {
    if (this.ops.isShuttingDown || this.ops.isClosed) {
      throw new Error("Cannot start AgentManager while shutting down or after stop");
    }
    if (this.running) return;
    if (this.ownerStopped || this.hooks.ownerGate?.signal.aborted) throw new Error("Owner approval revoked; runtime start refused");
    if (this.hooks.roster && count !== this.hooks.roster.length) throw new Error("Explicit roster count must match all assigned identities");
    if (this.config.SIM_RUN_ID !== undefined && !this.config.SIM_RUN_ID.trim()) throw new Error("Experiment run ID must not be empty");
    for (const identity of this.hooks.roster ?? []) {
      const persisted = this.store.getCitizen(identity.id);
      if (persisted && persisted.minecraftUsername !== identity.name) throw new Error("Roster identity conflicts with persisted Minecraft username");
    }
    if (isThreeCitizenDemo(this.config)) {
      const demo = validateThreeCitizenDemo(this.config);
      if (!demo.ok) {
        throw new Error(`Invalid three_citizen demo configuration:\n- ${demo.errors.join("\n- ")}`);
      }
      count = 3;
      this.store.setMeta("demoProfile", "three_citizen");
      this.store.setMeta("demoPersonalitySeed", demo.profile.personalitySeed);
      this.store.setMeta("demoSharedObjective", demo.profile.sharedObjective);
      this.store.setMeta("demoKeepInventory", "false");
      this.store.setMeta("demoGovernance", "false");
      this.store.setMeta("demoEconomy", "false");
    }
    this.running = true;
    this.loop.start();
    seedCommunitiesOnce(this.store, this.config);
    this.runId = this.config.SIM_RUN_ID ?? crypto.randomUUID();
    this.store.setMeta("runId", this.runId);
    this.store.setMeta("humanDirectives", String(this.config.HUMAN_DIRECTIVES_ENABLED));
    this.store.setMeta("permadeath", String(this.config.SIM_PERMADEATH_ENABLED));
    const wanted = (this.hooks.roster ?? DEFAULT_CITIZENS).slice(0, count).filter((identity) => !isMechanicsProbeUsername(identity.name));
    this.emitIfLive(
      createEvent("SimulationStarted", {
        citizens: wanted.map((c) => c.name),
        runId: this.runId,
        permadeath: this.config.SIM_PERMADEATH_ENABLED,
        humanDirectives: this.config.HUMAN_DIRECTIVES_ENABLED,
        demoProfile: this.config.DEMO_PROFILE,
        visibility: { class: "world_public", audience: { scope: "world" } },
      }),
    );

    for (const identity of wanted) {
      if (!this.canRun()) break;
      if (isMechanicsProbeUsername(identity.name) || isMechanicsProbeUsername(identity.id)) continue;
      const record = this.store.getCitizen(identity.id) ?? {
        id: identity.id,
        name: identity.name,
        minecraftUsername: identity.name,
        createdAt: new Date().toISOString(),
        status: "offline" as const,
      };
      if (!this.config.SIM_PERMADEATH_ENABLED && record.status === "dead") {
        this.store.restoreLivingIdentity(record.id, "development mode; identity restored");
        const restored = this.store.getCitizen(identity.id);
        if (restored) {
          record.status = restored.status;
          record.diedAt = restored.diedAt;
          record.deathPosition = restored.deathPosition;
          record.reason = restored.reason;
        }
      }
      // A newly configured identity must exist before personality initialization can persist its seed.
      if (!this.store.getCitizen(identity.id)) this.writeCitizen(record);
      ensureCitizenPersonality(this.store, identity.id, this.config.DEMO_PERSONALITY_SEED);
      const withPersonality = this.store.getCitizen(identity.id) ?? record;
      const bodyOptions: ConstructorParameters<typeof MinecraftBody>[0] = {
        username: identity.name,
        config: this.config,
        events: this.events,
        citizenId: identity.id,
        reconnect: withPersonality.status !== "dead",
        allowRespawn: !this.config.SIM_PERMADEATH_ENABLED,
        eventLoopLag: () => this.loop.lagMs,
      };
      const body = this.hooks.createBody ? this.hooks.createBody(bodyOptions) : new MinecraftBody(bodyOptions);
      // Guarantee an `error` listener so transport faults stay observable without crashing Node.
      body.on("error", (error) => {
        console.warn(`[body] ${identity.name} error: ${error.message}`);
      });
      if (withPersonality.status === "dead") {
        body.markDeceased();
      }
      this.citizens.set(identity.id, {
        record: withPersonality,
        body,
        busy: false,
        lastLlmAt: Date.now(),
        lastChatAt: 0,
        lastOutcome: loadCitizenLastOutcome(this.store, identity.id),
      });
      if (record.status === "dead") {
        continue;
      }
      const connecting = body.connect();
      void this.ops.track(connecting);
      const result = await connecting;
      if (!this.canRun() || !this.store.isOpen()) {
        if (result.success || body.connected) await body.disconnect("startup-interrupted");
        break;
      }
      record.status = result.success ? "online" : "error";
      record.reason = result.success ? "connected" : result.error;
      this.writeCitizen(record);
      await delay(1500);
    }

    this.perfTimer = setInterval(() => this.logPerformance(), 30_000);
    if (options?.deferTicks) return;
    if (!this.canRun()) return;
    await this.resumeTicks();
  }

  /** Arm the planner loop after a `start(..., { deferTicks: true })` spawn check. */
  async resumeTicks(): Promise<void> {
    if (!this.canRun() || this.tickTimer) return;
    this.tickTimer = setInterval(() => {
      void this.tick();
    }, this.config.SIM_TICK_MS);
    await this.tick();
  }

  plannerTicksArmed(): boolean {
    return Boolean(this.tickTimer);
  }

  /** Concurrent callers share one shutdown promise. */
  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.ownerStopped = true;
    try {
      this.hooks.ownerGate?.revoke("manager-stop");
    } catch {
      this.stopPromise = this.performStop().then(() => { throw new Error("Owner revocation failed; runtime stopped"); });
      return this.stopPromise;
    }
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.running = false;
    this.loop.stop();
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = undefined;
    if (this.perfTimer) clearInterval(this.perfTimer);
    this.perfTimer = undefined;
    for (const citizen of this.citizens.values()) {
      citizen.abort?.abort();
      this.cancelCognition(citizen.record.id, "simulation-stop");
    }
    this.hooks.cognitionRouter?.closeAll();
    this.lastDrain = await this.ops.drainAndClose(this.hooks.drainTimeoutMs ?? 8_000);
    if (!this.lastDrain.fullyDrained) {
      console.warn(
        `[shutdown] drain incomplete: attempted=${this.lastDrain.attempted} remaining=${this.lastDrain.remaining} timedOut=${this.lastDrain.timedOut}`,
      );
    }
    for (const citizen of this.citizens.values()) {
      if (!citizen.body.isDeceased()) {
        await citizen.body.disconnect("simulation-stop");
        if (citizen.record.status !== "dead") citizen.record.status = "offline";
        this.writeCitizen(citizen.record);
      }
    }
    this.emitIfLive(createEvent("SimulationStopped", {}));
    this.store.close();
  }

  private async tick(): Promise<void> {
    if (!this.canRun()) return;
    const work = this.runTick();
    void this.ops.track(work);
    await work;
  }

  private async runTick(): Promise<void> {
    if (!this.canRun()) return;
    const started = Date.now();
    const online = [...this.citizens.values()].filter((c) => c.body.connected && !c.body.isDeceased());
    const settlement = this.store.getSettlement();
    if (settlement.projectJson && !this.runtime.project && !this.store.hasCommunities()) {
      try {
        this.runtime.project = JSON.parse(settlement.projectJson) as SettlementProject;
      } catch {
        this.runtime.project = undefined;
      }
    }
    const { roles, assignedNeeds: assignments } = experimentWorkAssignment(
      online.map((c) => c.record.id),
      settlement.needs,
      this.config.SIM_ASSIGN_WORK_ROLES,
    );

    for (const citizen of this.citizens.values()) {
      try {
        await this.tickCitizen(citizen, settlement, assignments.get(citizen.record.id) ?? [], roles.get(citizen.record.id));
        await yieldEventLoop();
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
          this.writeCitizen(citizen.record);
        }
      }
    }
    this.lastTickMs = Date.now() - started;
    this.tickSamples.push(this.lastTickMs);
    if (this.tickSamples.length > 40) this.tickSamples.shift();
    this.refreshSnapshot();
  }

  private async tickCitizen(
    citizen: RuntimeCitizen,
    sharedSettlement: SettlementState,
    sharedNeeds: SettlementNeed[],
    sharedWorkRole?: WorkRole,
  ): Promise<void> {
    if (!this.ops.canAcceptWork() || this.ownerStopped || this.stoppedCitizens.has(citizen.record.id) || this.hooks.ownerGate?.signal.aborted) return;
    // SEC-001: with communities configured, the shared settlement row and work split derived from it stay out of this tick.
    seedCommunitiesOnce(this.store, this.config);
    const { scoped, settlement } = scopeSettlementForCitizen(this.store, citizen.record.id, sharedSettlement);
    const assignedNeeds = scoped ? [] : sharedNeeds;
    const workRole = scoped ? undefined : sharedWorkRole;
    if (citizen.body.isDeceased() || (this.config.SIM_PERMADEATH_ENABLED && citizen.record.status === "dead")) {
      citizen.record.status = "dead";
      return;
    }
    if (citizen.body.isAwaitingRespawn()) {
      citizen.record.status = "respawning";
      this.writeCitizen(citizen.record);
      return;
    }

    const observation = citizen.body.observe();
    citizen.record.lastKnownPosition = observation.position;
    citizen.record.health = observation.health;
    citizen.record.hunger = observation.food;
    citizen.record.status = observation.spawned ? "online" : citizen.body.connected ? "connecting" : "offline";

    if (citizen.busy || citizen.actionLive || !observation.spawned) {
      if (
        citizen.busy &&
        observation.spawned &&
        shouldAbortActiveWorkForCurfew({
          busy: true,
          lastAction: citizen.lastPlan?.action,
          lastTask: citizen.lastPlan?.task,
          home: this.store.getCitizenHome(citizen.record.id),
          position: observation.position,
          timeOfDay: observation.gameTime,
          isNight: observation.isNight,
        })
      ) {
        cancelCitizenWork(citizen);
      }
      this.writeCitizen(citizen.record);
      return;
    }

    const activeDirective = this.directives.activeFor(citizen.record.id);
    const suggestions = this.directives.suggestionsFor(citizen.record.id);
    const llmDecision = this.takeCurrentDecision(citizen, observation);
    if (llmDecision?.communication) {
      performCommunicationIntent({
        store: this.store,
        speakerId: citizen.record.id,
        body: citizen.body,
        resolve: (username) => this.resolveCitizen(username),
        intent: llmDecision.communication,
        bulletinEventIds: citizen.pendingBulletinEventIds ?? [],
        emit: (event) => this.emitIfLive(event),
      });
    }
    const now = Date.now();
    const llmDue =
      this.config.LLM_ENABLED &&
      (this.hooks.cognitionRouter ? !citizen.llmBusy : llmInFlight === 0) &&
      now - citizen.lastLlmAt > this.config.LLM_COOLDOWN_MS &&
      !(activeDirective && activeDirective.mode !== "SUGGESTION") &&
      // Scoped citizens have no shared needs list, so that list can't be what keeps them thinking.
      (scoped || assignedNeeds.length > 1 || (observation.food ?? 20) < 12 || Boolean(observation.nearby.find((e) => e.hostile)));

    if (llmDue && this.ops.canAcceptWork()) {
      citizen.lastLlmAt = now;
      const started = Date.now();
      const memories = retrieveRelevant(this.store.getMemories(citizen.record.id), assignedNeeds.join(" "), 5);
      const gameFacts = minecraftKnowledge().getRelevantRules({
        goal: assignedNeeds[0] ?? citizen.record.currentGoal,
        inventory: observation.inventory,
        nearbyEntities: observation.nearby.map((entity) => entity.name),
        hunger: observation.food,
        hasPickaxe: observation.inventory.some((item) => item.name.includes("pickaxe")),
        hasCraftingTableNearby: Boolean(settlement.workstations?.craftingTables.length),
      }).facts;
      const contextPack = buildCitizenContextPack({
        store: this.store,
        config: this.config,
        citizenId: citizen.record.id,
        deferDelivery: true,
      });
      const persistentFacts = persistentFactsForCognition(this.store, citizen.record.id);
      const cognition = this.cognitionFor(citizen.record.id);
      const lastActionFeedback: LastActionFeedback | undefined = citizen.lastOutcome
        ? {
            action: citizen.lastOutcome.action,
            task: citizen.lastOutcome.task,
            success: Boolean(citizen.lastOutcome.success),
            code: citizen.lastOutcome.code ? String(citizen.lastOutcome.code) : undefined,
            retryable: citizen.lastOutcome.retryable !== undefined ? Boolean(citizen.lastOutcome.retryable) : undefined,
          }
        : undefined;
      const prompt: CognitionPrompt = {
        citizenName: citizen.record.name,
        health: observation.health,
        hunger: observation.food,
        occupation: citizen.record.occupation,
        inventory: observation.inventory.map((i) => `${i.name} x${i.count}`),
        lastAction: lastActionFeedback,
        lastOutcome: lastActionFeedback,
        settlementNeeds: settlement.needs,
        memories: [
          ...suggestions.map((item) => `Human suggestion: ${item.rawText}`),
          ...memories.map((m) => m.content),
          ...persistentFacts,
        ],
        nearbyCitizens: observation.players.map((p) => p.username),
        gameFacts,
        ...contextPack.promptExtras,
        ...(scoped ? { communicationGuide: COMMUNICATION_GUIDE } : {}),
      };
      llmInFlight += 1;
      citizen.llmBusy = true;
      const epoch = citizen.llmEpoch ?? 0;
      const assumptions = decisionAssumptions(observation);
      // Catch synchronous adapter failures as well as rejected provider promises.
      const decisionWork = Promise.resolve()
        .then(() => cognition.decide(prompt))
        .then((decision) => {
          lastLlmMs = Date.now() - started;
          if (!this.ops.canWrite() || this.ownerStopped || this.hooks.ownerGate?.signal.aborted) return;
          if ((citizen.llmEpoch ?? 0) !== epoch) {
            this.emitIfLive(createEvent("LLMSkipped", { error: "decision arrived after it stopped applying", decisionBinding: runtimeDecisionBinding(decision) ?? null, decisionCorrelationId: runtimeDecisionBinding(decision)?.correlationId ?? null, provider: cognition.name }, citizen.record.id));
            return;
          }
          if (citizen.pendingLlm) {
            this.emitIfLive(createEvent("LLMSkipped", { error: "decision superseded before dispatch",
              decisionBinding: runtimeDecisionBinding(citizen.pendingLlm) ?? null,
              decisionCorrelationId: runtimeDecisionBinding(citizen.pendingLlm)?.correlationId ?? null }, citizen.record.id));
          }
          citizen.pendingLlm = decision;
          citizen.pendingLlmAssumptions = assumptions;
          contextPack.acknowledge();
          // Keep the list as shown: the model's line numbers refer to it, even if a line was withdrawn meanwhile.
          citizen.pendingBulletinEventIds = contextPack.bulletin.deliveredEventIds;
          this.writeLlmCall({
            citizenId: citizen.record.id,
            latencyMs: lastLlmMs,
            ok: true,
            goal: decision.goal,
            reason: decision.reason,
          });
          this.emitIfLive(
            createEvent(
              "LLMDecisionMade",
              { goal: decision.goal, reason: decision.reason, provider: runtimeDecisionBinding(decision)?.provider ?? cognition.name, decisionBinding: runtimeDecisionBinding(decision) ?? null, decisionCorrelationId: runtimeDecisionBinding(decision)?.correlationId ?? null, decisionSessionId: runtimeDecisionBinding(decision)?.sessionId ?? null },
              citizen.record.id,
            ),
          );
        })
        .catch((error: unknown) => {
          lastLlmMs = Date.now() - started;
          if (!this.ops.canWrite() || this.ownerStopped || this.hooks.ownerGate?.signal.aborted) return;
          this.writeLlmCall({
            citizenId: citizen.record.id,
            latencyMs: lastLlmMs,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
          this.emitIfLive(
            createEvent(
              "LLMSkipped",
              { error: error instanceof Error ? error.message : String(error), provider: cognition.name },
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

    const claimedHome = this.store.getCitizenHome(citizen.record.id);
    const bot = scoped ? citizen.body.getBot() : undefined;
    const furnaces = bot ? knownScopedFurnaces({ bot, citizenId: citizen.record.id }, this.store) : [];
    const planningSettlement = scoped
      ? {
          ...settlement,
          workstations: { ...(settlement.workstations ?? emptyWorkstations()), furnaces },
        }
      : settlement;
    const communityId = scoped ? this.store.getCommunityDirectory().communityOf(citizen.record.id) : undefined;
    const project = scoped
      ? communityId ? this.runtime.forCommunity(communityId, this.store).project : undefined
      : this.runtime.project;
    const ownedProject = project && (!scoped || project.ownerCitizenId === citizen.record.id) ? project : undefined;
    const plan = planCitizen({
      canAttributeHunt: "collectHuntDrop" in citizen.body && typeof citizen.body.collectHuntDrop === "function",
      citizenId: citizen.record.id,
      observation,
      settlement: planningSettlement,
      assignedNeeds,
      workRole,
      llmGoal: llmDecision?.goal,
      llmReason: llmDecision?.reason,
      projectStatus: scoped && ownedProject?.type !== "STARTER_SHELTER" ? undefined : ownedProject?.status,
      constructionProject: ownedProject,
      lastOutcome: citizen.lastOutcome,
      home: claimedHome
        ? {
            homeId: claimedHome.homeId,
            bed: claimedHome.bed,
            status: claimedHome.status,
            origin: claimedHome.origin,
            entrance: claimedHome.entrance,
            personalChest: claimedHome.personalChest,
          }
        : undefined,
      knownSites: sitesKnownTo(this.store, citizen.record.id, listDiscoveredSites(this.store), scoped),
      visibleShores: visibleShoresFor(citizen.body, observation.position),
      authorizedStorage: authorizedWorkStorage(this.store, citizen.record.id),
      // The prepared World-Lab catalog is not observation evidence in a new community experiment.
      availableHomes: scoped ? [] : listAvailableHomes(this.store),
      humanDirective:
        activeDirective?.intent && activeDirective.mode !== "SUGGESTION"
          ? {
              id: activeDirective.id,
              intent: activeDirective.intent,
              mode: activeDirective.mode,
              args: activeDirective.args,
            }
          : undefined,
    });
    citizen.lastPlan = plan;
    citizen.record.currentGoal = plan.goal;
    citizen.record.currentTask = plan.task;
    citizen.record.currentAction = plan.action;
    citizen.record.decisionSource = plan.source;
    citizen.record.reason = plan.reason;
    if (llmDecision && plan.source !== "llm") this.emitIfLive(createEvent("LLMSkipped", {
      error: "higher-priority plan selected", decisionBinding: runtimeDecisionBinding(llmDecision) ?? null,
      decisionCorrelationId: runtimeDecisionBinding(llmDecision)?.correlationId ?? null },citizen.record.id));
    if (plan.occupation) citizen.record.occupation = plan.occupation;
    this.writeCitizen(citizen.record);

    if (plan.task !== "observe") {
      this.emitIfLive(
        createEvent(
          "TaskStarted",
          {
            task: plan.task,
            goal: plan.goal,
            source: plan.source,
            reason: plan.reason,
            item: plan.item,
            target: plan.target,
            blocked: plan.blocked,
            options: plan.trace?.options.map((entry) => entry.action),
            chosen: plan.trace?.chosen?.action,
            decisionKind: decisionKind(citizen.record.id, "intent"),
          },
          citizen.record.id,
        ),
      );
    }

    if (!this.ops.canAcceptWork() || this.ownerStopped || this.stoppedCitizens.has(citizen.record.id) || this.hooks.ownerGate?.signal.aborted) return;

    const ctx = bodyContext(citizen.body, undefined, this.events, citizen.record.id);
    if (!ctx) return;
    ctx.runId = this.runId || undefined;
    const decisionBinding = llmDecision ? runtimeDecisionBinding(llmDecision) : undefined;
    if (plan.source === "llm" && decisionBinding?.runId === this.runId && decisionBinding.citizenId === citizen.record.id) {
      ctx.decisionBinding = decisionBinding;
    }

    citizen.busy = true;
    citizen.actionLive = true;
    citizen.abort = new AbortController();

    const taskStarted = Date.now();
    const taskWork = actionBoundaryFor(citizen.body)
      .run(
        plan.action,
        (signal) => {
          ctx.signal = signal;
          return executePlan(ctx, plan, this.store, this.events, this.runtime);
        },
        { signal: citizen.abort.signal, timeoutMs: ctx.timeoutMs ?? 22_000 },
      )
      .then((result) => {
        lastTaskMs = Date.now() - taskStarted;
        if (!this.ops.canWrite()) return;
        citizen.lastOutcome = lastOutcomeFrom(plan, result, citizen.lastOutcome);
        if (plan.action === "buildShelter" && ownedProject?.type === "STARTER_SHELTER") {
          if (
            !citizen.lastOutcome.success &&
            citizen.lastOutcome.code &&
            OWNED_SHELTER_DEFERRAL_CODES.has(citizen.lastOutcome.code)
          ) {
            citizen.lastOutcome.ownedShelterStall = {
              code: citizen.lastOutcome.code,
              placed: ownedProject.placed ?? 0,
            };
          } else if (citizen.lastOutcome.success && result.success) {
            const data = result.data;
            const progressed =
              (typeof data === "object" &&
                data &&
                typeof (data as { placedThisCall?: number }).placedThisCall === "number" &&
                (data as { placedThisCall: number }).placedThisCall > 0) ||
              ownedProject.status === "COMPLETED" ||
              (ownedProject.placed ?? 0) > (citizen.lastOutcome.ownedShelterStall?.placed ?? -1);
            if (progressed) delete citizen.lastOutcome.ownedShelterStall;
          }
        }
        persistCitizenLastOutcome(this.store, citizen.record.id, citizen.lastOutcome);
        const rememberedOutcome = result.success
          ? completionMemoryForTask(plan.task, result)
          : shouldRememberFailure(result.code, plan.item)
            ? `Task ${plan.task} failed: ${result.error}`
            : undefined;
        let outcomeEvent: SimEvent | undefined;
        if (plan.task !== "observe") {
          outcomeEvent = createEvent(
            taskEventType(result),
            {
                task: plan.task,
                success: result.success,
                code: result.success ? undefined : result.code,
                error: result.success ? undefined : result.error,
                decisionKind: decisionKind(citizen.record.id, "result"),
                skillStatus: skillStatusOf(result),
                workComplete: citizen.lastOutcome.workComplete,
                collected: citizen.lastOutcome.collected,
                summary: rememberedOutcome,
                visibility: { class: "actor_private" },
            },
            citizen.record.id,
          );
          this.emitIfLive(outcomeEvent);
        }
        if (rememberedOutcome && outcomeEvent) {
          this.writeMemory(
            createMemory(citizen.record.id, "episodic", rememberedOutcome, result.success ? 0.4 : 0.45),
            { sourceEventId: outcomeEvent.id },
          );
        }
        this.maybeCollectDropped(citizen);
        this.maybeSocial(citizen, physicalWorkComplete(result));
      })
      .catch((error: unknown) => {
        lastTaskMs = Date.now() - taskStarted;
        if (!this.ops.canWrite()) return;
        citizen.lastOutcome = {
          task: plan.task,
          action: plan.action,
          success: false,
          error: String(error),
          item: plan.item,
          streak: citizen.lastOutcome?.task === plan.task ? (citizen.lastOutcome.streak ?? 0) + 1 : 1,
          workComplete: false,
          skillStatus: "FAILED",
          unresolved: citizen.lastOutcome?.unresolved,
          cookingFailures: citizen.lastOutcome?.cookingFailures,
        };
        persistCitizenLastOutcome(this.store, citizen.record.id, citizen.lastOutcome);
        this.emitIfLive(
          createEvent(
            "TaskFailed",
            {
              task: plan.task,
              error: String(error),
              decisionKind: decisionKind(citizen.record.id, "result"),
              workComplete: false,
              skillStatus: "FAILED",
            },
            citizen.record.id,
          ),
        );
      })
      .finally(() => {
        citizen.actionLive = false;
        citizen.busy = false;
      });
    void this.ops.track(taskWork);
  }

  private maybeSocial(citizen: RuntimeCitizen, taskSucceeded: boolean): void {
    if (!this.ops.canWrite() || !this.store.isOpen()) return;
    if (citizen.body.isDeceased() || citizen.record.status === "dead") return;
    const task = citizen.lastPlan?.task ?? "";
    if (task === "observe" || task === "eat" || task === "deposit") {
      this.maybeProximity(citizen);
      return;
    }

    const other = this.chooseJointWorker(citizen);
    if (!other) {
      this.maybeProximity(citizen);
      return;
    }

    const llmHelp = citizen.lastPlan?.source === "llm" && citizen.lastPlan.goal === "help_citizen";
    const trigger = llmHelp ? "helped" : "cooperated";
    const cause = llmHelp ? "llm_decision" : "joint_work";
    const decision = this.social.considerConversation({
      cause,
      trigger,
      speaker: citizen.record.name,
      other: other.record.name,
      topic: task,
      speakChance: 0.18,
    });

    if (decision.applyRelationship && taskSucceeded) {
      let rel = this.store.getRelationship(citizen.record.id, other.record.id);
      rel = applySocialEvent(rel, trigger);
      if (!this.writeRelationship(rel)) return;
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
    // SEC-001: never server-wide chat. Only citizens within hearing get this; if it can't be sent, nothing was said.
    const spoken = speakNearby({
      speakerId: citizen.record.id,
      body: citizen.body,
      hearers: hearersOf(citizen.record.id, citizen.body, (username) => this.resolveCitizen(username)),
      message: decision.message,
      emit: (event) => this.emitIfLive(event),
      detail: { other: other.record.name, cause },
    });
    if (!spoken.ok) return;
    citizen.lastChatAt = Date.now();
    this.writeMemory(createMemory(citizen.record.id, "social", decision.message, 0.5, other.record.id),
      { sourceEventId: spoken.event.id });
  }

  private resolveCitizen(username: string): { id: string; alive: boolean } | undefined {
    const citizen = this.get(username);
    return citizen ? { id: citizen.record.id, alive: !citizen.body.isDeceased() } : undefined;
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
    let rel = this.store.getRelationship(citizen.record.id, other.record.id);
    rel = applySocialEvent(rel, "proximity");
    this.writeRelationship(rel);
  }

  private handleDeathEvent(event: SimEvent): void {
    if (!this.config.SIM_PERMADEATH_ENABLED) {
      this.handleBodyDied(event);
      return;
    }
    const citizen = this.citizens.get(event.citizenId ?? "");
    if (citizen) this.cancelCognition(citizen.record.id);
    applyTerminalDeath({ event, store: this.store, runtime: this.runtime, citizen });
    if (citizen) this.directives.cancelForCitizen(citizen.record.id, "terminal_death");
  }

  /** Never falls back to the shared provider: an unassigned citizen simply cannot think. */
  private cognitionFor(citizenId: string): CognitionProvider {
    const router = this.hooks.cognitionRouter;
    if (!router) return this.cognition;
    try {
      return router.providerFor(citizenId);
    } catch (error) {
      return { name: "unassigned", decide: () => Promise.reject(error) };
    }
  }

  /** Whatever this citizen was deciding no longer applies. Any late reply is discarded by its session. */
  /** Takes the pending decision unless the situation it was based on has changed. */
  private takeCurrentDecision(citizen: RuntimeCitizen, observation: BodyObservation): HighLevelDecision | undefined {
    const decision = citizen.pendingLlm;
    const assumptions = citizen.pendingLlmAssumptions;
    citizen.pendingLlm = undefined;
    citizen.pendingLlmAssumptions = undefined;
    if (!decision || !assumptions) return decision;
    const stale = isDecisionStale(assumptions, decisionAssumptions(observation));
    if (!stale.stale) return decision;
    this.emitIfLive(createEvent("LLMSkipped", { error: `decision is stale: ${stale.reason}`, decisionBinding: runtimeDecisionBinding(decision) ?? null, decisionCorrelationId: runtimeDecisionBinding(decision)?.correlationId ?? null, provider: this.cognitionFor(citizen.record.id).name }, citizen.record.id));
    return undefined;
  }

  private cancelCognition(citizenId: string, suspendedFor?: string): void {
    const citizen = this.citizens.get(citizenId);
    if (!citizen) return;
    citizen.llmEpoch = (citizen.llmEpoch ?? 0) + 1;
    if (citizen.pendingLlm) this.emitIfLive(createEvent("LLMSkipped", { error: "decision cancelled before dispatch",
      decisionBinding: runtimeDecisionBinding(citizen.pendingLlm) ?? null,
      decisionCorrelationId: runtimeDecisionBinding(citizen.pendingLlm)?.correlationId ?? null }, citizenId));
    citizen.pendingLlm = undefined;
    citizen.pendingLlmAssumptions = undefined;
    citizen.pendingBulletinEventIds = undefined;
    const router = this.hooks.cognitionRouter;
    if (!router) return;
    try {
      const provider = router.providerFor(citizenId);
      if (suspendedFor && provider.suspend) provider.suspend(suspendedFor);
      else provider.cancel();
    } catch {
      // An unassigned citizen has nothing in flight.
    }
  }

  private resumeCognition(citizenId: string): void {
    if (!this.citizens.has(citizenId)) return;
    try { this.hooks.cognitionRouter?.providerFor(citizenId).resume?.(); }
    catch { /* Unassigned citizens remain unable to think. */ }
  }

  private handleBodyDied(event: SimEvent): void {
    const citizen = this.citizens.get(event.citizenId ?? "");
    if (!citizen) return;
    this.cancelCognition(citizen.record.id);
    applyTemporaryBodyDeath({ citizen, store: this.store, runtime: this.runtime });
    this.directives.cancelForCitizen(citizen.record.id, "body_died");
    this.writeCitizen(citizen.record);
  }

  private handleRespawned(event: SimEvent): void {
    const citizen = this.citizens.get(event.citizenId ?? "");
    if (!citizen) return;
    applyBodyRespawn(citizen);
    this.resumeCognition(citizen.record.id);
    this.writeCitizen(citizen.record);
  }

  issueDirective(input: { target: string; mode: DirectiveMode; instruction: string; selectedIds?: string[] }) {
    const result = this.directives.issue({
      ...input,
      citizens: [...this.citizens.values()].map((c) => ({ id: c.record.id, name: c.record.name })),
    });
    if (result.ok && input.mode === "ADMIN_OVERRIDE") {
      for (const directive of result.directives) {
        for (const id of directive.targetIds) {
          const citizen = this.citizens.get(id);
          if (!citizen) continue;
          cancelCitizenWork(citizen);
          this.cancelCognition(citizen.record.id);
          citizen.body.stopPathfinding();
          citizen.busy = false;
          this.runtime.releaseCitizen(id);
        }
      }
    }
    return result;
  }

  cancelDirective(id: string) {
    return this.directives.cancel(id);
  }

  stopCitizen(nameOrId: string) {
    const citizen =
      this.citizens.get(nameOrId) ??
      [...this.citizens.values()].find((c) => c.record.name.toLowerCase() === nameOrId.toLowerCase());
    if (!citizen) return { ok: false as const, reason: "Citizen not found", status: 404 };
    this.stoppedCitizens.add(citizen.record.id);
    cancelCitizenWork(citizen);
    this.cancelCognition(citizen.record.id, "owner-stop");
    citizen.body.stopPathfinding();
    citizen.busy = false;
    this.runtime.releaseCitizen(citizen.record.id);
    this.directives.cancelForCitizen(citizen.record.id, "stopped by human");
    citizen.record.currentTask = undefined;
    citizen.record.reason = "stopped by human for this run";
    this.writeCitizen(citizen.record);
    return { ok: true as const, citizenId: citizen.record.id };
  }

  listDirectives(): HumanDirective[] {
    return this.directives.list();
  }

  private notePendingDrop(event: SimEvent): void {
    if (!event.citizenId) return;
    const item = typeof event.payload.item === "string" ? event.payload.item : undefined;
    const count = typeof event.payload.count === "number" ? event.payload.count : 1;
    if (!item) return;
    const giver = this.citizens.get(event.citizenId);
    const after = giver?.body.inventory().find((i) => i.name === item)?.count ?? 0;
    this.pendingDrops.set(event.citizenId, {
      item,
      count,
      giverId: event.citizenId,
      giverBefore: after + count,
    });
  }

  private maybeCollectDropped(citizen: RuntimeCitizen): void {
    for (const [giverId, pending] of this.pendingDrops) {
      if (giverId === citizen.record.id) continue;
      const giver = this.citizens.get(giverId);
      if (!giver) continue;
      const receiverItem = citizen.body.inventory().find((i) => i.name === pending.item)?.count ?? 0;
      const giverItem = giver.body.inventory().find((i) => i.name === pending.item)?.count ?? 0;
      void completeVerifiedTransfer({
        giverBefore: pending.giverBefore,
        giverAfter: giverItem,
        receiverBefore: Math.max(0, receiverItem - pending.count),
        receiverAfter: receiverItem,
        item: pending.item,
        count: pending.count,
        giverId,
        receiverId: citizen.record.id,
        purpose: "food_share",
        events: this.events,
      }).then((ok) => {
        if (ok) this.pendingDrops.delete(giverId);
      });
    }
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
      reconnectAttempts: [...this.citizens.values()].reduce((sum, c) => sum + c.body.reconnectAttempts(), 0),
    };
  }

  private logPerformance(): void {
    let perf: PerformanceSnapshot;
    try {
      perf = this.performance();
    } catch {
      // Telemetry is observational. An unavailable body metric must not crash inference or claim a zero count.
      console.warn("[perf] unavailable: body telemetry failed");
      return;
    }
    console.log(
      `[perf] tick=${perf.tickMs}ms avgTick=${perf.avgTickMs}ms task=${perf.lastTaskMs}ms path=${perf.pathMs}ms activePaths=${perf.activePaths} llmInFlight=${perf.llmInFlight} llm=${perf.llmLastMs}ms events/min=${perf.eventsLastMinute} reconnects=${perf.reconnectAttempts}`,
    );
  }

  private refreshSnapshot(): void {
    const names: Record<string, string> = {};
    const citizens = [...this.citizens.values()].map((c) => {
      names[c.record.id] = c.record.name;
      names[c.record.name] = c.record.name;
      return {
        ...c.record,
        inventory: c.body.inventory(),
        connected: c.body.connected,
        busy: c.busy,
        connectionHealth: c.body.connectionTelemetry().health,
      };
    });
    const rawEvents = this.events.getRecent(80);
    const settlement = this.store.getSettlement();
    const inventories = citizens.map((c) => c.inventory);
    const inventoryView = deriveSettlementInventory(inventories, settlement.storageContents, this.runtime.reservations);
    const loop = this.loop.snapshot();
    const paths = pathMetrics();
    this.snapshot = {
      updatedAt: new Date().toISOString(),
      population: this.citizens.size,
      activeBots: citizens.filter((c) => c.connected).length,
      runId: this.runId,
      permadeath: this.config.SIM_PERMADEATH_ENABLED,
      humanDirectivesEnabled: this.config.HUMAN_DIRECTIVES_ENABLED,
      developmentMode: !this.config.SIM_PERMADEATH_ENABLED,
      citizens,
      settlement,
      project: this.store.hasCommunities() ? undefined : this.runtime.project,
      inventoryView,
      workers: citizens
        .filter((c) => c.status !== "dead")
        .map((c) => ({ name: c.name, task: c.currentTask ?? "idle", occupation: c.occupation })),
      directives: this.directives.list(20),
      events: rawEvents,
      presentedEvents: rawEvents.map((event) => formatSimEvent(event, names)),
      memories: citizens.flatMap((c) => this.store.getMemories(c.id, 5)),
      relationships: citizens.flatMap((c) => this.store.listRelationships(c.id)),
      llmCalls: this.store.recentLlmCalls(30),
      performance: {
        ...this.performance(),
        eventLoopLagMs: loop.lagMs,
        worstEventLoopLagMs: loop.worstLagMs,
        pathAttempts: paths.attempts,
        pathSuccess: paths.success,
        pathTimeouts: paths.timeout,
        pathStuck: paths.stuck,
        congestionYields: paths.yields,
      },
    };
  }
}

export type DashboardSnapshot = {
  updatedAt: string;
  population: number;
  activeBots: number;
  runId?: string;
  permadeath?: boolean;
  humanDirectivesEnabled?: boolean;
  developmentMode?: boolean;
  citizens: Array<
    CitizenRecord & {
      inventory: Array<{ name: string; count: number }>;
      connected: boolean;
      busy: boolean;
      connectionHealth?: string;
    }
  >;
  settlement: SettlementState;
  project?: SettlementProject;
  inventoryView?: SettlementInventoryView;
  workers?: Array<{ name: string; task: string; occupation?: string }>;
  directives?: HumanDirective[];
  events: SimEvent[];
  presentedEvents: PresentedEvent[];
  memories: ReturnType<CivilizationStore["getMemories"]>;
  relationships: ReturnType<CivilizationStore["listRelationships"]>;
  llmCalls: Array<Record<string, unknown>>;
  performance: PerformanceSnapshot & {
    eventLoopLagMs?: number;
    worstEventLoopLagMs?: number;
    pathAttempts?: number;
    pathSuccess?: number;
    pathTimeouts?: number;
    pathStuck?: number;
    congestionYields?: number;
  };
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

function visibleShoresFor(body: MinecraftBody, position: Vec3 | undefined): Array<{ stand: Vec3; water: Vec3 }> {
  const bot = body.getBot();
  if (!bot || !position) return [];
  try {
    return visibleShoresFromWorld(position, (pos: Vec3) => {
      const block = bot.blockAt(new Vec3Class(Math.floor(pos.x), Math.floor(pos.y), Math.floor(pos.z)));
      if (!block) return undefined;
      return { name: block.name, boundingBox: block.boundingBox };
    });
  } catch {
    return [];
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const INFRA_FAILURES = new Set([
  "TIMEOUT",
  "NOT_CONNECTED",
  "KICKED",
  "CANCELLED",
  "INTERRUPTED",
  "CURFEW_STOP",
  "NOT_SLEEP_TIME",
  "PATH_FAILED",
  "PATH_BLOCKED",
  "HAZARD_BLOCKED",
  "INTERIOR_UNREACHABLE",
]);

function shouldRememberFailure(code: string, item?: string): boolean {
  if (INFRA_FAILURES.has(code)) return false;
  if (code === "PURPOSELESS_PLACEMENT") return false;
  if ((code === "NO_RECIPE" || code === "UNKNOWN_RECIPE") && item && minecraftKnowledge().recipeExists(item)) {
    return false;
  }
  return true;
}

export { CivilizationStore } from "./store.js";
