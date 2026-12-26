import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createScriptedClaudeTransport, createScriptedOpenAiFetch } from "@civ/cognition/routing";
import { liveClaudeTransportFactory } from "@civ/cognition/routing/claude-live";
import type { MinecraftBody, MinecraftBodyOptions } from "@civ/minecraft-adapter";
import { runReport, type AgentManager } from "@civ/agent-core";
import { boundCloudAttemptCostUsd } from "@civ/cognition";
import { BLOCK_GROUPS, createEvent, fail, ok, resolveFromRoot, VIEW_PARTS } from "@civ/shared";
import type { ProcessLike } from "../signals.js";
import { parseDemoConfig, type DemoConfig } from "./config.js";
import { placeCitizens } from "./place.js";
import { prepareDemo, type PrepareOptions } from "./prepare.js";
import { runDemo } from "./run-demo.js";

const example = readFileSync(resolveFromRoot("demo/demo.example.json"), "utf8");
const trial = readFileSync(resolveFromRoot("demo/demo-1v1.example.json"), "utf8");
const solo = readFileSync(resolveFromRoot("demo/demo-solo.example.json"), "utf8");
const env = {
  DEMO_KEY_ATLAS: "synthetic-gpt-1",
  DEMO_KEY_MAYA: "synthetic-gpt-2",
  DEMO_KEY_THEO: "sk-ant-api03-synthetic-1",
  DEMO_KEY_AVA: "sk-ant-api03-synthetic-2",
};

type Raw = {
  runMinutes: number;
  decisionCooldownSeconds?: number;
  spend?: unknown;
  communities: Array<{ id: string; memberIds: string[] }>;
  citizens: Array<Record<string, unknown>>;
};

function edited(edit: (raw: Raw) => void, from = example): string {
  const raw = JSON.parse(from) as Raw;
  edit(raw);
  return JSON.stringify(raw);
}

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "civ-demo-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function bodies(failing?: string) {
  const connected = new Set<string>();
  const made: string[] = [];
  const bodyFactory = ({ username }: MinecraftBodyOptions) => {
    made.push(username);
    const body = {
      connected: false,
      isDeceased: () => false,
      connect: async () => {
        if (username === failing) return fail("TIMEOUT", "no spawn", 0, true);
        body.connected = true;
        connected.add(username);
        return ok({ username }, 0);
      },
      observe: () => ({
        username,
        connected: true,
        spawned: false,
        inventory: [],
        players: [],
        nearby: [],
      }),
      inventory: () => [],
      reconnectAttempts: () => 0,
      disconnect: async () => {
        body.connected = false;
        connected.delete(username);
      },
    };
    return body as unknown as MinecraftBody;
  };
  return { bodyFactory, connected, made };
}

function offline(over: Partial<PrepareOptions> = {}): PrepareOptions {
  return {
    demo: parseDemoConfig(example),
    env,
    paidApproval: undefined,
    dataDir,
    claudeTransports: () => () => createScriptedClaudeTransport(() => ({})),
    fetchImpl: createScriptedOpenAiFetch(() => ({})).fetchImpl,
    bodyFactory: bodies().bodyFactory,
    ...over,
  };
}

describe("demo file", () => {
  it("accepts the committed example: neutral 2v2, paid off, 60 minutes", async () => {
    const demo = parseDemoConfig(example);
    expect(demo.paidRequests).toBeNull();
    expect(demo.runMinutes).toBe(60);
    const prepared = prepareDemo(offline({ demo }));
    expect(prepared.config.DEMO_PROFILE).toBe("none");
    expect(prepared.config.COMMUNITIES_JSON).not.toMatch(/cooperat/i);
    await close(prepared);
  });

  it("records every launch under the demo's run id, so a restart stays one run", async () => {
    const prepared = prepareDemo(offline());
    expect(prepared.config.SIM_RUN_ID).toBe(parseDemoConfig(example).runId);
    await close(prepared);
  });

  it.each<[string, (raw: Raw) => void, RegExp]>([
    ["three citizens", (r) => void r.citizens.pop(), /citizens/],
    ["one community", (r) => void r.communities.pop(), /two communities/],
    [
      "a community of three",
      (r) => void r.communities[0]!.memberIds.push("citizen_theo"),
      /memberIds/,
    ],
    ["uneven communities", (r) => void r.communities[0]!.memberIds.pop(), /two each/],
    [
      "a citizen in both",
      (r) => (r.communities[1]!.memberIds = ["citizen_atlas", "citizen_ava"]),
      /two each/,
    ],
    ["an illegal user name", (r) => (r.citizens[0]!.citizenName = "GPT-A"), /Minecraft user name/],
    ["no spend block", (r) => delete r.spend, /spend/],
    ["no citizen limit", (r) => delete r.citizens[0]!.limits, /limits/],
    ["a fallback", (r) => (r.citizens[0]!.fallback = { kind: "heuristic" }), /fallback/],
  ])("refuses %s", (_name, edit, message) => {
    expect(() => parseDemoConfig(edited(edit))).toThrow(message);
  });
});

describe("1v1 technical trial", () => {
  it("accepts the committed example: one GPT, one Claude, one per community, paid off", async () => {
    const demo = parseDemoConfig(trial);
    expect(demo.citizens.map((c) => c.family)).toEqual(["gpt", "claude"]);
    expect(demo.communities.map((c) => c.memberIds.length)).toEqual([1, 1]);
    expect(demo.paidRequests).toBeNull();
    expect(() => prepareDemo(offline({ demo, fetchImpl: undefined }))).toThrow(/are OFF/);
    const prepared = prepareDemo(offline({ demo }));
    expect(prepared.config.SIM_CITIZEN_COUNT).toBe(2);
    await close(prepared);
  });

  it.each<[string, (raw: Raw) => void, RegExp]>([
    [
      "two of one family",
      (r) => Object.assign(r.citizens[1]!, { family: "gpt", model: "gpt-6-luna" }),
      /exactly 1 gpt/,
    ],
    ["both in one community", (r) => (r.communities[1]!.memberIds = ["citizen_atlas"]), /one each/],
    ["a pair in one community", (r) => void r.communities[0]!.memberIds.push("x"), /one each/],
  ])("refuses %s", (_name, edit, message) => {
    expect(() => parseDemoConfig(edited(edit, trial))).toThrow(message);
  });

  it("spawns the two citizens, each with its own model, and stops after the run length", async () => {
    const { world, proc, lines, running } = launch(undefined, trial);
    await running;
    expect(world.made).toEqual(["Atlas", "Theo"]);
    expect(await proc.exited).toBe(0);
    expect(world.connected.size).toBe(0);
    expect(lines.join("\n")).toMatch(/Atlas=gpt-\S+ Theo=claude-[\s\S]*run length reached/);
  }, 20_000);
});

describe("groupBuildings", () => {
  it("is off unless the demo file turns it on, whatever the environment says", async () => {
    const setting = async (json: string) => {
      const own = offline({
        demo: parseDemoConfig(json),
        env: { ...env, DEMO_KEY_ATLAS: "sk-ant-api03-synthetic-solo", SIM_GROUP_BUILDINGS: "true" },
      });
      const prepared = prepareDemo(own);
      const { config, manager } = prepared;
      const on = manager.store.groupBuildingsEnabled();
      expect(config.SIM_GROUP_BUILDINGS).toBe(on);
      await close(prepared);
      return on;
    };
    expect(await setting(solo)).toBe(false);
    expect(
      await setting(edited((r) => void Object.assign(r, { groupBuildings: true }), solo)),
    ).toBe(true);
  });
});

describe("solo run", () => {
  const soloEnv = { ...env, DEMO_KEY_ATLAS: "sk-ant-api03-synthetic-solo" };

  it("accepts the committed example: one citizen, no community, paid off", async () => {
    const demo = parseDemoConfig(solo);
    expect(demo.citizens).toHaveLength(1);
    expect(demo.paidRequests).toBeNull();
    const own = offline({ demo, env: { ...soloEnv, COMMUNITIES_JSON: "[]" } });
    const prepared = prepareDemo(own);
    expect(prepared.config.COMMUNITIES_JSON).toBeUndefined();
    expect(prepared.manager.store.hasScopedOwnership()).toBe(true);
    expect(prepared.manager.store.hasCommunities()).toBe(false);
    await close(prepared);
  });

  it("accepts a GPT citizen too, and refuses a community", () => {
    const gpt = edited((r) => {
      Object.assign(r.citizens[0]!, { family: "gpt", model: "gpt-6-luna", effort: undefined });
    }, solo);
    expect(parseDemoConfig(gpt).citizens[0]!.family).toBe("gpt");
    const grouped = edited(
      (r) => void r.communities.push({ id: "a", memberIds: ["citizen_atlas"] }),
      solo,
    );
    expect(() => parseDemoConfig(grouped)).toThrow(/solo citizen has no communities/);
  });

  it.each(["claude", "gpt"] as const)(
    "sends a full %s request that fits the input limit, the 40 requests and the $0.25",
    async (family) => {
      const demo = parseDemoConfig(
        edited((r) => {
          if (family === "gpt")
            Object.assign(r.citizens[0]!, { family, model: "gpt-6-luna", effort: undefined });
        }, solo),
      );
      const claude = createScriptedClaudeTransport(() => ({}));
      const openai = createScriptedOpenAiFetch(() => ({}));
      const prepared = prepareDemo(
        offline({
          demo,
          env: family === "claude" ? soloEnv : env,
          claudeTransports: () => () => claude,
          fetchImpl: openai.fetchImpl,
        }),
      );
      const seen = (prefix: string) =>
        Array.from({ length: 50 }, (_, i) => ({
          name: `${prefix}${i}_${"x".repeat(32)}`,
          distance: 20,
          direction: "north-east, higher up",
        }));
      // Everything at the most it can be: memories at the cut in memory-age.ts, a bulletin of 12 lines.
      await prepared.registry.providerFor("citizen_atlas").decide({
        citizenName: "Atlas",
        health: 20,
        hunger: 20,
        inventory: Array.from(
          { length: 40 },
          (_, i) => `waxed_weathered_cut_copper_stairs${i} x64`,
        ),
        settlementNeeds: [],
        memories: Array.from({ length: 16 }, () => "m".repeat(350)),
        nearbyCitizens: [],
        surroundings: {
          range: 32,
          timeOfDay: 1_000,
          weather: "clear",
          unlit: "unknown",
          incomplete: [...VIEW_PARTS],
          hostiles: seen("h"),
          animals: seen("a"),
          otherCreatures: seen("o"),
          citizens: seen("c"),
          blocks: BLOCK_GROUPS.flatMap((group) => seen("b").map((s) => ({ ...s, group }))),
        },
        lastChosenActionOutcome: { task: "build_shelter", action: "buildShelter", success: true },
        bulletin: Array.from({ length: 12 }, () => `- ${"b".repeat(140)}`).join("\n"),
      });
      const sent =
        family === "claude" ? JSON.stringify(claude.calls[0]) : (openai.calls[0]?.body ?? "");
      expect(sent).toContain("What you see now");
      expect(sent).not.toMatch(/communit|non-member|NEED_|\bgroups?\b/i);
      const citizen = demo.citizens[0]!;
      const most = boundCloudAttemptCostUsd({
        model: citizen.model,
        // The admission rule refuses anything above this, counting a token for every byte.
        inputTokens: citizen.maxInputTokens,
        outputTokens: citizen.maxOutputTokens,
      });
      expect(Buffer.byteLength(sent)).toBeLessThan(citizen.maxInputTokens);
      expect(demo.spend.maxRequestsPerRun).toBe(40);
      expect(40 * most).toBeLessThan(demo.spend.spendAllowanceUsd);
      await close(prepared);
    },
  );

  const quick = edited((r) => {
    r.runMinutes = 0.1;
    r.decisionCooldownSeconds = 1;
  }, solo);
  const present = (options: MinecraftBodyOptions) => {
    const body = bodies().bodyFactory(options);
    const seen = body.observe();
    return Object.assign(body, {
      observe: () => ({ ...seen, spawned: true, health: 20, food: 20 }),
      getBot: () => undefined,
      lookAround: () => ({
        range: 32,
        incomplete: [],
        hostiles: [],
        animals: [],
        otherCreatures: [],
        citizens: [],
        blocks: [],
      }),
    });
  };

  it("asks its model without mentioning a community or giving it settlement targets", async () => {
    const asked: string[] = [];
    const { proc, running } = launch(undefined, solo, {
      demo: parseDemoConfig(quick),
      env: soloEnv,
      bodyFactory: present,
      claudeTransports: () => () =>
        createScriptedClaudeTransport((call) => {
          asked.push(JSON.stringify(call));
          return { hang: true };
        }),
    });
    await running;
    expect(await proc.exited).toBe(0);
    expect(asked.length).toBeGreaterThan(0);
    for (const prompt of asked) {
      expect(prompt).toContain("Citizen: Atlas");
      expect(prompt).toContain("Settlement needs: none");
      expect(prompt).toContain("What you see now");
      expect(prompt).not.toMatch(/community|non-member|NEED_|\bgroups?\b/);
    }
  }, 20_000);

  it("says on the console, once, why the model gave no decision", async () => {
    let asked = 0;
    const { proc, lines, running } = launch(undefined, solo, {
      demo: parseDemoConfig(quick),
      env: soloEnv,
      bodyFactory: present,
      claudeTransports: () => () =>
        createScriptedClaudeTransport(() => {
          asked += 1;
          return { status: 401 };
        }),
    });
    await running;
    expect(await proc.exited).toBe(0);
    expect(asked).toBeGreaterThan(1);
    const said = lines.filter((line) => line.startsWith("Atlas got no decision"));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/401/);
    const advice = lines.filter((line) => line.startsWith("What to do: "));
    expect(advice).toHaveLength(1);
    expect(advice[0]).toMatch(/key is wrong/);
  }, 20_000);

  it("ignores amounts that change between two reasons, but not the HTTP status", async () => {
    const reasons = [
      "spend allowance cannot cover it ($0.002624 needed, $0.001200 available)",
      "spend allowance cannot cover it ($0.002624 needed, $0.000071 available)",
      "cloud request input bound 16010 exceeds the input limit 16000",
      "cloud request input bound 17500 exceeds the input limit 16000",
      "Claude HTTP 401 (authentication_error)",
      "Claude HTTP 429 (rate_limit_error)",
      "Claude HTTP 429",
      "Claude HTTP 500",
    ];
    const { proc, lines, running } = launch(undefined, solo, { env: soloEnv }, (manager) => {
      for (const error of reasons)
        manager.events.emit(createEvent("LLMSkipped", { error }, "citizen_atlas"));
    });
    await running;
    await proc.exited;
    const said = lines.filter((line) => line.startsWith("Atlas got no decision"));
    expect(said).toEqual(
      reasons
        .filter((_, i) => i !== 1 && i !== 3)
        .map((why) => `Atlas got no decision from its model: ${why}`),
    );
  }, 20_000);
});

describe("launch refusals", () => {
  it("refuses a Claude citizen whose key is not a Console API key", () => {
    const wrong = { ...env, DEMO_KEY_THEO: "sk-ant-oat01-subscription" };
    expect(() => prepareDemo(offline({ env: wrong }))).toThrow(/citizen_theo.*Console API key/);
  });

  it("keeps paid requests off without both the approval and the console variable", async () => {
    const live = offline({ fetchImpl: undefined });
    expect(() => prepareDemo(live)).toThrow(/paid requests are OFF/);
    expect(() => prepareDemo({ ...live, paidApproval: "rehearsal-1" })).toThrow(/OFF/);
    const demo = approved(parseDemoConfig(example), 1);
    expect(() => prepareDemo({ ...live, demo })).toThrow(/CIV_APPROVE_PAID_RUN/);
    await close(prepareDemo({ ...live, demo, paidApproval: "rehearsal-1" }));
  });

  it("asks the paid gate before every attempt of either family", async () => {
    const network = vi.fn(async () => new Response("{}", { status: 400 }));
    vi.stubGlobal("fetch", network);
    const claudeNetwork = vi.fn(async () => new Response("{}", { status: 400 }));
    const prepared = prepareDemo(
      offline({
        demo: approved(parseDemoConfig(example), 1),
        paidApproval: "rehearsal-1",
        fetchImpl: undefined,
        claudeTransports: (gate) => liveClaudeTransportFactory(gate, claudeNetwork),
      }),
    );
    const decide = (id: string, citizenName: string) =>
      prepared.registry.providerFor(id).decide({
        citizenName,
        inventory: [],
        settlementNeeds: [],
        memories: [],
        nearbyCitizens: [],
      });
    await expect(decide("citizen_atlas", "Atlas")).rejects.toThrow();
    await expect(decide("citizen_maya", "Maya")).rejects.toThrow(/ceiling is used up/);
    await expect(decide("citizen_theo", "Theo")).rejects.toThrow(/ceiling is used up/);
    expect(network).toHaveBeenCalledTimes(1);
    expect(claudeNetwork).not.toHaveBeenCalled();
    await close(prepared);
  });

  it("refuses a second run on the same database", async () => {
    let clock = Date.parse("2026-01-01T00:00:00Z");
    const options = offline({ now: () => new Date(clock) });
    const first = prepareDemo(options);
    expect(() => prepareDemo(options)).toThrow(/already running/);
    expect(first.beginClock()).toBe(60 * 60_000);
    await close(first);

    clock += 20 * 60_000;
    const resumed = prepareDemo(options);
    expect(resumed.beginClock()).toBe(40 * 60_000);
    await close(resumed);

    unlinkSync(join(dataDir, "rehearsal-1", "sessions.json"));
    expect(() => prepareDemo(options)).toThrow(/spending is unknown/);

    clock += 40 * 60_000;
    expect(() => prepareDemo(options)).toThrow(/already ended/);
  });
});

function decide(prepared: ReturnType<typeof prepareDemo>, id: string, citizenName: string) {
  return prepared.registry.providerFor(id).decide({
    citizenName,
    inventory: [],
    settlementNeeds: [],
    memories: [],
    nearbyCitizens: [],
  });
}

async function close(prepared: ReturnType<typeof prepareDemo>): Promise<void> {
  await prepared.manager.stop();
  prepared.release();
}

describe("paid runs across a relaunch", () => {
  const paid = (maxRequests: number) => {
    const openai = createScriptedOpenAiFetch(() => ({}));
    const options = offline({
      demo: approved(parseDemoConfig(example), maxRequests),
      paidApproval: "rehearsal-1",
      fetchImpl: openai.fetchImpl,
    });
    return { openai, options };
  };

  it.each(["empty", "missing citizen", "foreign run", "wrong citizen"] as const)(
    "refuses %s session accounting before a relaunch can reset spending",
    async (kind) => {
      const { openai, options } = paid(2);
      const first = prepareDemo(options);
      await decide(first, "citizen_atlas", "Atlas");
      await close(first);

      const path = join(dataDir, "rehearsal-1", "sessions.json");
      let records = JSON.parse(readFileSync(path, "utf8")) as Record<
        string,
        { runId: string; citizenId: string }
      >;
      if (kind === "empty") records = {};
      else if (kind === "missing citizen") delete records.citizen_atlas;
      else if (kind === "foreign run") records.citizen_atlas!.runId = "other-run";
      else records.citizen_atlas!.citizenId = "citizen_maya";
      const corrupted = JSON.stringify(records);
      writeFileSync(path, corrupted);

      expect(() => prepareDemo(options)).toThrow(/spending is unknown/);
      expect(openai.calls).toHaveLength(1);
      expect(readFileSync(path, "utf8")).toBe(corrupted);
    },
  );

  it("refuses orphaned session accounting without matching run metadata", () => {
    const { openai, options } = paid(2);
    const dir = join(dataDir, "rehearsal-1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "sessions.json"), "{}");

    expect(() => prepareDemo(options)).toThrow(/spending is unknown/);
    expect(openai.calls).toHaveLength(0);
  });

  it("keeps the approval's request count, and refuses to launch once it is used up", async () => {
    const { openai, options } = paid(2);
    const first = prepareDemo(options);
    await decide(first, "citizen_atlas", "Atlas");
    await close(first);

    const second = prepareDemo(options);
    await decide(second, "citizen_atlas", "Atlas");
    await expect(decide(second, "citizen_maya", "Maya")).rejects.toThrow(/used up/);
    await close(second);

    expect(() => prepareDemo(options)).toThrow(/used up/);
    expect(openai.calls).toHaveLength(2);
  });

  it("holds no spend for a request the gate refused", async () => {
    const { options } = paid(1);
    const prepared = prepareDemo(options);
    await decide(prepared, "citizen_atlas", "Atlas");
    await expect(decide(prepared, "citizen_maya", "Maya")).rejects.toThrow(/used up/);
    expect(prepared.registry.accounting().citizens["citizen_maya"]?.unverifiedHoldUsd).toBe(0);
    await close(prepared);
  });

  describe("a request the gate refuses", () => {
    /** One paid request is approved, so whatever comes after the first attempt is refused. */
    const run = async (status: number, id: string, name: string) => {
      const { options } = paid(1);
      const attempts: string[] = [];
      options.fetchImpl = async (_url, init) => {
        attempts.push(String(init?.body));
        return status === 200
          ? Response.json({
              output_text: '{"goal":"explore","priority":1,"reason":"look"}',
              usage: { input_tokens: 100, output_tokens: 20 },
            })
          : new Response("{}", { status });
      };
      options.claudeTransports = (gate) =>
        liveClaudeTransportFactory(gate, async () => {
          throw new Error("the gate should have refused this");
        });
      const prepared = prepareDemo(options);
      const recorder = prepared.manager["recorder"];
      const roster = options.demo.citizens.map((c) => ({ id: c.citizenId, name: c.citizenName }));
      recorder.begin(roster, () => []);
      const ask = async (citizenId: string, citizenName: string) => {
        recorder.decisionStarted(citizenId);
        const answer = await decide(prepared, citizenId, citizenName).catch(() => undefined);
        recorder.decisionEnded(citizenId, answer?.goal);
      };
      await ask("citizen_atlas", "Atlas");
      if (id !== "citizen_atlas") await ask(id, name);
      const accounting = prepared.registry.accounting();
      const calls = prepared.manager.store.db
        .prepare("SELECT ok, not_sent FROM model_calls WHERE citizen_id = ?")
        .all(id);
      const sessions = JSON.parse(
        readFileSync(join(dataDir, options.demo.runId, "sessions.json"), "utf8"),
      ) as Record<string, { paidRequestsTaken?: number }>;
      await close(prepared);
      const report = runReport(join(dataDir, options.demo.runId, "civilization.sqlite"));
      return { attempts, accounting, calls, taken: sessions[id]?.paidRequestsTaken, report };
    };

    it.each([
      ["gpt", "citizen_maya", "Maya"],
      ["claude", "citizen_theo", "Theo"],
    ])("is recorded and reported as not sent, for %s", async (_family, id, name) => {
      const { attempts, calls, report } = await run(200, id, name);
      expect(attempts).toHaveLength(1);
      expect(calls).toEqual([{ ok: 0, not_sent: 1 }]);
      const [whole, own] = ["# Run", `## ${name}`].map(
        (title) => report.slice(report.indexOf(title)).split("\n\n## ")[0],
      );
      expect(whole).toContain(
        "Model calls: 1 (gpt-6-luna ok 1)\nRefused before sending (local limits): 1",
      );
      expect(own).toContain("Model calls: none sent\nRefused before sending (local limits): 1");
      expect(own).toContain("Cost: not measured (no call was sent)");
    });

    // Written before the record was corrected: these numbers must be the same with and without it.
    it("leaves spending, holds and what remains of the allowance as they were", async () => {
      const { accounting, taken } = await run(200, "citizen_maya", "Maya");
      expect({ accounting, taken }).toMatchInlineSnapshot(`
        {
          "accounting": {
            "citizens": {
              "citizen_atlas": {
                "estimatedSpendUsd": 0.00002475,
                "inputTokens": 100,
                "outputTokens": 20,
                "refused": 0,
                "requests": 1,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
              "citizen_ava": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 0,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
              "citizen_maya": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 1,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
              "citizen_theo": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 0,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
            },
            "experiment": {
              "availableUsd": 4.99997525,
              "closed": false,
              "closedReason": undefined,
              "heldUsd": 0,
              "inFlight": 0,
              "maxConcurrency": 4,
              "maxRequestsPerRun": 300,
              "requestsUsed": 2,
              "reservedUsd": 0,
              "spendAllowanceUsd": 5,
              "spendUsd": 0.00002475,
            },
          },
          "taken": 1,
        }
      `);
    });

    it("still counts and holds an earlier attempt that did leave", async () => {
      const { attempts, accounting, calls, taken } = await run(503, "citizen_atlas", "Atlas");
      expect(attempts).toHaveLength(1);
      expect(calls).toEqual([{ ok: 0, not_sent: 0 }]);
      expect({ accounting, taken }).toMatchInlineSnapshot(`
        {
          "accounting": {
            "citizens": {
              "citizen_atlas": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 2,
                "reservedUsd": 0,
                "retries": 1,
                "unverifiedHoldUsd": 0.00043231,
              },
              "citizen_ava": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 0,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
              "citizen_maya": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 0,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
              "citizen_theo": {
                "estimatedSpendUsd": 0,
                "inputTokens": 0,
                "outputTokens": 0,
                "refused": 0,
                "requests": 0,
                "reservedUsd": 0,
                "retries": 0,
                "unverifiedHoldUsd": 0,
              },
            },
            "experiment": {
              "availableUsd": 4.99956769,
              "closed": false,
              "closedReason": undefined,
              "heldUsd": 0.00043231,
              "inFlight": 0,
              "maxConcurrency": 4,
              "maxRequestsPerRun": 300,
              "requestsUsed": 2,
              "reservedUsd": 0,
              "spendAllowanceUsd": 5,
              "spendUsd": 0,
            },
          },
          "taken": 1,
        }
      `);
    });
  });

  it.each([
    ["gpt", "citizen_atlas", "Atlas"],
    ["claude", "citizen_theo", "Theo"],
  ])(
    "saves what %s was sent, not what the gate refused, and never the approval",
    async (family, id, name) => {
      const { options } = paid(1);
      options.demo.paidRequests!.ownerApprovalReference = "OWNER-APPROVAL-MARKER";
      options.paidApproval = options.demo.runId;
      if (family === "claude")
        options.claudeTransports = (gate) =>
          liveClaudeTransportFactory(gate, async () => new Response("{}", { status: 400 }));
      const prepared = prepareDemo(options);
      const recorder = prepared.manager["recorder"];
      recorder.begin([{ id, name }], () => []);
      await decide(prepared, id, name).catch(() => undefined);
      await expect(decide(prepared, id, name)).rejects.toThrow(/used up/);
      const rows = prepared.manager.store.db.prepare("SELECT * FROM llm_calls").all();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ citizen_id: id, prompt: expect.stringContaining(name) });
      const text = JSON.stringify(rows);
      for (const secret of ["OWNER-APPROVAL-MARKER", options.demo.runId, ...Object.values(env)])
        expect(text).not.toContain(secret);
      await close(prepared);
    },
  );

  it("refuses other citizens under the same runId, which would forget their spending", async () => {
    const options = offline();
    await close(prepareDemo(options));
    const renamed = parseDemoConfig(example.replaceAll("citizen_atlas", "citizen_new"));
    expect(() => prepareDemo({ ...options, demo: renamed })).toThrow(/different citizens/);
    await close(prepareDemo(options));
  });

  it("refuses to start when the Claude transport would refuse every request", () => {
    const options = offline({ env: { ...env, ANTHROPIC_CUSTOM_HEADERS: "x-extra: 1" } });
    expect(() => prepareDemo(options)).toThrow(/ANTHROPIC_CUSTOM_HEADERS/);
  });
});

describe("placement", () => {
  const start = (failing?: string) => {
    const world = bodies(failing);
    const proc = new FakeProcess();
    const lines: string[] = [];
    const running = placeCitizens({
      demo: parseDemoConfig(example),
      env: {},
      bodyFactory: world.bodyFactory,
      proc,
      logger: { log: (m) => void lines.push(m), error: (m) => void lines.push(String(m)) },
    });
    return { world, proc, lines, running };
  };

  it("holds all four connected, with no keys or approval, until Ctrl+C", async () => {
    const { world, proc, running } = start();
    await running;
    expect([...world.connected]).toEqual(["Atlas", "Maya", "Theo", "Ava"]);
    proc.emit("SIGINT", "SIGINT");
    expect(await proc.exited).toBe(0);
    expect(world.connected.size).toBe(0);
  }, 20_000);

  it("leaves nobody connected when a citizen does not spawn", async () => {
    const { world, proc, lines, running } = start("Theo");
    await running;
    expect(await proc.exited).toBe(1);
    expect(world.connected.size).toBe(0);
    expect(lines.join("\n")).toMatch(/Theo/);
  }, 20_000);
});

function approved(demo: DemoConfig, maxRequests: number): DemoConfig {
  return {
    ...demo,
    paidRequests: {
      ownerApprovalReference: "test",
      maxRequests,
      expiresAt: "2999-01-01T00:00:00Z",
    },
  };
}

class FakeProcess extends EventEmitter implements ProcessLike {
  exitCode: number | string | null | undefined;
  private done!: (code: number) => void;
  readonly exited = new Promise<number>((resolve) => (this.done = resolve));
  exit(code?: number): void {
    this.done(code ?? 0);
  }
}

function launch(
  failing?: string,
  from = example,
  over: Partial<PrepareOptions> = {},
  onManager: (manager: AgentManager) => void = () => undefined,
) {
  const world = bodies(failing);
  const proc = new FakeProcess();
  const lines: string[] = [];
  const logger = {
    log: (m: string) => void lines.push(m),
    error: (...a: unknown[]) => void lines.push(a.map(String).join(" ")),
  };
  const running = runDemo({
    ...offline({
      // 0.6 seconds of run.
      demo: parseDemoConfig(edited((r) => (r.runMinutes = 0.01), from)),
      bodyFactory: world.bodyFactory,
      ...over,
    }),
    proc,
    logger,
    ensurePaper: async () => ({
      ready: true,
      spawned: false,
      keptRunning: false,
      stop: async () => undefined,
    }),
    startDashboard: async (manager) => {
      onManager(manager);
      return { url: "test", close: async () => undefined };
    },
  });
  return { world, proc, lines, running };
}

describe("demo run", () => {
  it("spawns four citizens and stops cleanly after the run length", async () => {
    const { world, proc, lines, running } = launch();
    await running;
    expect(world.made).toEqual(["Atlas", "Maya", "Theo", "Ava"]);
    expect(await proc.exited).toBe(0);
    expect(world.connected.size).toBe(0);
    expect(lines.join("\n")).toMatch(/run length reached[\s\S]*Model accounting/);
  }, 20_000);

  it("stops, leaving nobody connected, when a citizen does not spawn", async () => {
    const { world, proc, lines, running } = launch("Theo");
    await running;
    expect(await proc.exited).toBe(1);
    expect(world.connected.size).toBe(0);
    expect(lines.join("\n")).toMatch(/did not spawn: Theo \(no spawn\)/);
  }, 20_000);
});
