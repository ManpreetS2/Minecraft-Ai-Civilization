import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { applyV1DemoCommunityConfig, CivilizationStore } from "@civ/agent-core";
import { createJsonFileCitizenSessionStore, OFFLINE_2V2_ASSIGNMENTS } from "@civ/cognition/routing";
import { navigationBackend, setNavigationBackend, type MinecraftBody, type NavigationBackend } from "@civ/minecraft-adapter";
import { createMineflayerCraftFixture, createSharedCraftWorld } from "@civ/skills/testing";
import { loadConfig, ok, validateV1DemoRoster, type BodyObservation, type V1DemoComposition } from "@civ/shared";
import { createIndependentOfflineRuntime } from "./independent-offline-runtime.js";

export function createV1OfflineDemo({ mode, roster, executionKind }: V1DemoComposition) {
  const validated = validateV1DemoRoster(mode, roster);
  if (!validated.ok) throw new Error(validated.errors.join("; "));
  if (executionKind !== "offline_simulation") throw new Error("The V1 runtime requires offline simulation");

  const directory = mkdtempSync(join(tmpdir(), "civ-v1-demo-"));
  const previousNavigation = navigationBackend();
  let store: CivilizationStore | undefined;
  try {
    const database = new CivilizationStore(join(directory, "demo.sqlite"));
    store = database;
    const runId = randomUUID();
    applyV1DemoCommunityConfig(database, roster);

    const assignments = roster.map((citizen, index) => {
      const template = OFFLINE_2V2_ASSIGNMENTS.find((a) => a.citizenId === citizen.citizenId && a.family === citizen.family)
        ?? OFFLINE_2V2_ASSIGNMENTS.find((a) => a.family === citizen.family)!;
      return { ...template, citizenId: citizen.citizenId, citizenName: citizen.minecraftUsername, credential: { env: `KEY_OFFLINE_${index}` } };
    });
    const world = createSharedCraftWorld();
    const bodies = new Map(roster.map((citizen, index) => {
      const x = index * 64;
      const fixture = createMineflayerCraftFixture({ sharedWorld: world, start: { x: x + 0.5, y: 64, z: 0.5 }, trees: [] });
      fixture.bot.food = 6;
      Object.assign(fixture.bot, { username: citizen.minecraftUsername });
      world.blocks.set(`${x + 3},64,3`, "sweet_berry_bush");
      const body: { fixture: typeof fixture; connected: boolean } = { fixture, connected: false };
      return [citizen.citizenId, body] as const;
    }));
    const nav = { name: "v1-offline-demo" } as NavigationBackend;
    for (const name of ["navigateToPosition", "navigateNear", "navigateToInteractWithBlock", "navigateToPlaceBlock", "followEntity", "escapeFrom", "probeReachability", "stop"] as const) {
      Object.assign(nav, { [name]: (bot: unknown, ...args: unknown[]) => {
        const body = [...bodies.values()].find(({ fixture }) => fixture.ctx.bot === bot);
        if (!body) throw new Error("Unknown offline body");
        return Reflect.apply(body.fixture.nav[name], body.fixture.nav, [bot, ...args]);
      } });
    }
    setNavigationBackend(nav);
    const createBody = ({ citizenId, username }: ConstructorParameters<typeof MinecraftBody>[0]) => {
      const body = bodies.get(citizenId ?? "");
      if (!body) throw new Error("Missing offline body for roster identity");
      const { fixture } = body;
      return {
        get connected() { return body.connected; },
        on: () => undefined,
        reconnectAttempts: () => 0,
        connectionTelemetry: () => ({ health: body.connected ? "HEALTHY" : "OFFLINE" }),
        connect: async () => { body.connected = true; return ok({}, 0); },
        disconnect: async () => { body.connected = false; },
        isDeceased: () => false,
        isAwaitingRespawn: () => false,
        getBot: () => fixture.ctx.bot,
        inventory: () => fixture.items,
        position: () => fixture.bot.entity.position,
        nearbyEntities: () => [],
        nearbyPlayers: () => [],
        stopPathfinding: () => undefined,
        unreachable: { has: () => false, mark: () => undefined },
        observe: (): BodyObservation => ({
          username, connected: body.connected, spawned: body.connected, health: 20, food: fixture.bot.food,
          position: fixture.bot.entity.position, inventory: fixture.items, nearby: [], players: [], gameTime: 1000, isNight: false,
        }),
      } as unknown as MinecraftBody;
    };
    const config = loadConfig({
      SIM_CITIZEN_COUNT: String(roster.length), SIM_RUN_ID: runId, SIM_TICK_MS: "150",
      DEMO_PROFILE: "none", LLM_ENABLED: "true", LLM_PROVIDER: "none", CLOUD_LLM_ENABLED: "false",
      LLM_COOLDOWN_MS: "250", CLOUD_MAX_CONCURRENCY: "4", CLOUD_MAX_REQUESTS_PER_RUN: "20",
      HUMAN_DIRECTIVES_ENABLED: "false",
    });
    const sessionStore = createJsonFileCitizenSessionStore(join(directory, "sessions.json"));
    const simulatedApproval = { ownerApprovalReference: `offline-${runId}`, runId, maxRequests: 20, expiresAt: new Date(Date.now() + 120_000).toISOString() };
    const args: Parameters<typeof createIndependentOfflineRuntime>[0] = {
      config, store: database, assignmentsJson: JSON.stringify(assignments), sessionStore,
      simulatedApproval, resolveSecret: ({ env }) => `synthetic-${env}`, script: () => ({ goal: "observe" }), createBody,
    };
    const runtime = createIndependentOfflineRuntime(args);
    return {
      ...runtime, args, assignments, bodies, store: database, world,
      async close() {
        try { await runtime.manager.stop(); }
        finally {
          setNavigationBackend(previousNavigation);
          try { if (database.isOpen()) database.close(); }
          finally { rmSync(directory, { recursive: true, force: true }); }
        }
      },
    };
  } catch (error) {
    setNavigationBackend(previousNavigation);
    try { if (store?.isOpen()) store.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
    throw error;
  }
}

export async function runV1OfflineDemo(composition: V1DemoComposition) {
  const demo = createV1OfflineDemo(composition);
  try {
    const initial = new Map([...demo.bodies].map(([id, { fixture }]) => [id, {
      hunger: fixture.bot.food, inventoryCount: fixture.totalItems(),
    }]));
    await demo.manager.start();
    const cutoff = Date.now() + 15_000;
    const callsFor = (id: string, env: string) =>
      demo.claude.get(id)?.calls.length ?? demo.openai.calls.filter((call) => call.apiKey === `synthetic-${env}`).length;
    while (Date.now() < cutoff) {
      const citizens = demo.manager.list().map(({ record }) => {
        const { fixture } = demo.bodies.get(record.id)!;
        const assignment = demo.assignments.find((candidate) => candidate.citizenId === record.id)!;
        return {
          citizenId: record.id, username: record.minecraftUsername, family: assignment.family,
          initial: initial.get(record.id)!, hunger: fixture.bot.food,
          berryPickupEvents: fixture.stats.pickups.filter((item) => item === "sweet_berries").length,
          scriptedRequests: callsFor(record.id, assignment.credential.env),
        };
      });
      if (citizens.length === composition.roster.length && citizens.every((c) =>
        c.initial.inventoryCount === 0 && c.berryPickupEvents > 0 && c.hunger > c.initial.hunger && c.scriptedRequests > 0)) {
        return { environment: "offline_simulated", physicalMinecraft: "NOT_PROVEN", actualPaidRequests: 0, mode: composition.mode, citizens };
      }
      await delay(25);
    }
    throw new Error("Offline simulation did not observe food acquisition, consumption and a scripted request for every roster citizen");
  } finally {
    await demo.close();
  }
}
