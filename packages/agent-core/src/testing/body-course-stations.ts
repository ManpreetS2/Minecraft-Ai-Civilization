/**
 * The stations of the body test course (body-course.ts). Each one has its own ground, 128 blocks from the next, built by
 * console commands: feet stand at y 0 and the ground reaches from x -20 to 28 and z -20 to 20. The body starts at x 0
 * and looks towards +x. The body's work is always the production code; only the choice of what to do is fixed here.
 */
import {
  climbLadder,
  craftItem,
  depositItems,
  eatFood,
  moveTo,
  placeBlock,
  sleep,
  smeltItem,
  tillAndPlant,
  withdrawItems,
} from "@civ/skills";
import type { Vec3 } from "@civ/shared";
import type { Attempt, Station, StationTools } from "./body-course.js";

const SIDE = 20;

const why = (result: Attempt) =>
  [result.code ?? "no code", result.error].filter(Boolean).join(": ").slice(0, 160);

/** The body must do it, and what the body says is checked against the server afterwards. */
async function expectAct(
  tools: StationTools,
  label: string,
  action: Parameters<StationTools["act"]>[1],
): Promise<Attempt> {
  const result = await tools.act(label, action);
  if (!result.success) throw new Error(`${label}: ${why(result)}`);
  return result;
}

/**
 * Walk to a place as a citizen does: when a try fails, it first flees or eats if it must, then tries again.
 * Arrived means that the server says so.
 */
async function goTo(tools: StationTools, to: [number, number, number], tries = 3): Promise<string> {
  const target = tools.at(...to);
  let result: Attempt = { success: false };
  for (let i = 1; i <= tries && !tools.over(); i++) {
    if (i > 1) await tools.reflexes();
    result = await tools.act(`walk#${i}`, (ctx) => moveTo(ctx, target));
    if (result.success) {
      await tools.wait(500);
      const p = await tools.serverPosition();
      const off = Math.hypot(p.x - target.x - 0.5, p.z - target.z - 0.5);
      if (off > 2.8 || Math.abs(p.y - target.y) > 1.6)
        throw new Error(
          `the body says it arrived, the server says ${p.x.toFixed(1)},${p.y.toFixed(1)},${p.z.toFixed(1)}`,
        );
      return i === 1 ? "arrived" : `arrived on try ${i}`;
    }
    // A refusal can come back at once.
    await tools.wait(500);
  }
  throw new Error(`did not arrive in ${tries} tries, last ${why(result)}`);
}

/**
 * How a body gets across a ditch one block wide and one deep, from its position after every tick. It counts only when
 * the body came from the near side and left on the far side on its own feet: not when it was put there or fell in from
 * above, and not when it went across level, as over a ditch that is not there.
 */
export function watchCrossing(ditch: Vec3) {
  let before: Vec3 | undefined;
  let heights: number[] | undefined;
  let how: string | undefined;
  return {
    look(p: Vec3 | undefined): void {
      // No walk, jump or fall this short moves a whole block in one tick.
      const moved = before && p && Math.hypot(p.x - before.x, p.y - before.y, p.z - before.z) < 1;
      const near = before && before.x < ditch.x;
      before = p;
      if (!p || p.x < ditch.x || !moved) heights = undefined;
      if (!p || !moved || p.x < ditch.x) return;
      if (p.x < ditch.x + 1) {
        if (near) heights = [];
        heights?.push(p.y - ditch.y);
        return;
      }
      if (!heights) return;
      if (Math.min(...heights) < -0.9) how = "stepped through it";
      else if (Math.max(...heights) > 0.2) how = "jumped over it";
      heights = undefined;
    },
    how: () => how,
  };
}

/** Blocks. A body that nothing pushes stays closer than this to its straight way. */
const PUSHED_ASIDE = 0.5;

async function dropOf(tools: StationTools, depth: number): Promise<void> {
  await tools.fill([4, -depth, -SIDE], [28, -1, SIDE], "air");
}

async function staysOnLedge(tools: StationTools, depth: number): Promise<string> {
  const result = await tools.act("walk", (ctx) => moveTo(ctx, tools.at(10, -depth, 0)));
  await tools.wait(1_000);
  const { y } = await tools.serverPosition();
  if (y < tools.at(0, 0, 0).y - 0.5) throw new Error(`went over the edge, now at y ${y}`);
  if (result.success) throw new Error("says it arrived, but still stands on the ledge");
  return `stayed on the ledge (${result.code})`;
}

/**
 * The pond in which Atlas drowned, from the terrain maps of smoke test 7. Per row z: the first x that is air at y -1,
 * then the first that is water at y -2, -3 and -4, all as far as x 5. The ledge level with the water is the only way
 * out: a bank one block above the surface block cannot be climbed by swimming up to it.
 */
const POND = [
  [-2, 1, 1, 2, 2],
  [-1, -1, 0, 0, 1],
  [0, -2, -1, 0, 1],
  [1, -2, -1, 0, 1],
  [2, -2, -1, 1, 2],
] as const;

const cellKey = ({ x, y, z }: Vec3) => `${x},${y},${z}`;

/**
 * Which of these blocks the server sent this body the break effect for. The dig takes that effect as proof that someone
 * else broke the block, so a server that also sends it to the breaker makes every own dig look foreign.
 */
function hearBreaks(tools: StationTools) {
  const heard = new Set<string>();
  const stop = tools.onBreakEffect((cell) => void heard.add(cellKey(cell)));
  return {
    count: (cells: readonly Vec3[]) => cells.filter((cell) => heard.has(cellKey(cell))).length,
    stop,
  };
}
/** After the last dig, before the effects are counted: one that comes late counts too. */
const LATE_EFFECT_MS = 2_000;

/** Single stones on open grass, each with room around it. Three are to be mined and the others have to stay. */
const STONES = [
  [4, 0, -4],
  [4, 0, 0],
  [4, 0, 4],
  [8, 0, -4],
  [8, 0, 0],
  [8, 0, 4],
] as const;
const STONES_TO_MINE = 3;

const TRUNKS = [
  [11, -2],
  [14, 3],
] as const;

/** Water is left by trying again until the time is up, as a citizen would. */
const outOfWater = (tools: StationTools, x: number) => goTo(tools, [x, 0, 0], 50);

export const STATIONS: readonly Station[] = [
  {
    name: "walk",
    what: "walk and sprint 24 blocks",
    limitMs: 25_000,
    async run(tools) {
      let sprinted = false;
      const stop = tools.eachTick((now) => (sprinted ||= now.sprinting));
      try {
        const arrived = await goTo(tools, [24, 0, 0]);
        if (!sprinted) throw new Error(`${arrived}, but never sprinted`);
        return `${arrived}, sprinted`;
      } finally {
        stop();
      }
    },
  },
  {
    name: "steps",
    what: "four steps up and four down",
    limitMs: 30_000,
    async build(tools) {
      for (let y = 0; y < 4; y++) await tools.fill([4 + y, y, -SIDE], [15 - y, y, SIDE], "stone");
    },
    run: (tools) => goTo(tools, [20, 0, 0]),
  },
  {
    // A walk does not jump over a hole deeper than one block (#238), so there has to be a way round.
    name: "gap",
    what: "round a one-block gap, 3 deep",
    limitMs: 25_000,
    async build(tools) {
      await tools.fill([5, -3, -6], [5, -1, 6], "air");
    },
    run: (tools) => goTo(tools, [12, 0, 0]),
  },
  {
    // One block deep is what a walk may cross. It reaches from side to side, so there is no way round.
    name: "ditch",
    what: "over or through a one-block ditch",
    limitMs: 14_000,
    async build(tools) {
      await tools.fill([5, -1, -SIDE], [5, -1, SIDE], "air");
    },
    async run(tools) {
      const crossing = watchCrossing(tools.at(5, 0, 0));
      const stop = tools.eachTick(({ position }) => crossing.look(position));
      try {
        const arrived = await goTo(tools, [12, 0, 0]);
        if (!(await tools.serverBlockIs(tools.at(5, -1, 0), "air")))
          throw new Error(`${arrived}, but the ditch is no longer open`);
        const how = crossing.how();
        if (how) return `${arrived}, ${how}`;
        throw new Error(`${arrived}, but was not seen to jump over the ditch or step through it`);
      } finally {
        stop();
      }
    },
  },
  {
    name: "ladder",
    what: "climb a ladder",
    limitMs: 25_000,
    async build(tools) {
      await tools.fill([4, 0, -1], [4, 7, 1], "stone");
      await tools.fill([3, 0, 0], [3, 7, 0], "ladder[facing=west]");
    },
    async run(tools) {
      await expectAct(tools, "climb", (ctx) => climbLadder(ctx, "up", tools.at(3, 0, 0)));
      return "climbed 3 blocks";
    },
  },
  {
    name: "door",
    what: "through a closed door",
    limitMs: 25_000,
    async build(tools) {
      await tools.fill([5, 0, -SIDE], [5, 2, SIDE], "stone");
      await tools.fill([5, 0, 0], [5, 0, 0], "oak_door[half=lower,facing=east]");
      await tools.fill([5, 1, 0], [5, 1, 0], "oak_door[half=upper,facing=east]");
    },
    run: (tools) => goTo(tools, [10, 0, 0]),
  },
  {
    // A walk goes down one block at a time. Deeper is a fall, which it must refuse, also where it would not hurt.
    name: "drop_3",
    what: "refuse a 3-block drop",
    limitMs: 25_000,
    build: (tools) => dropOf(tools, 3),
    run: (tools) => staysOnLedge(tools, 3),
  },
  {
    name: "unsafe_drop",
    what: "refuse an 8-block drop",
    limitMs: 25_000,
    build: (tools) => dropOf(tools, 8),
    run: (tools) => staysOnLedge(tools, 8),
  },
  {
    name: "tunnel",
    what: "a bent tunnel, 1 wide and 2 high",
    limitMs: 30_000,
    async build(tools) {
      await tools.fill([3, 0, -SIDE], [14, 3, SIDE], "stone");
      await tools.fill([3, 0, 0], [8, 1, 0], "air");
      await tools.fill([8, 0, 0], [8, 1, 4], "air");
      await tools.fill([8, 0, 4], [14, 1, 4], "air");
    },
    run: (tools) => goTo(tools, [18, 0, 4]),
  },
  {
    name: "pond",
    what: "out of the pond of smoke test 7",
    limitMs: 45_000,
    start: [0, -3, 0],
    async build(tools) {
      for (const [z, ...from] of POND)
        for (const [i, x] of from.entries())
          await tools.fill([x, -1 - i, z], [5, -1 - i, z], i === 0 ? "air" : "water");
      await tools.fill([-1, -1, 3], [1, -1, 3], "air");
    },
    async run(tools) {
      // Atlas drowned while no walk was running, so for longer than a breath the body gets nothing to do.
      await tools.wait(17_000);
      const { y } = await tools.serverPosition();
      if (y < tools.at(0, -1, 0).y - 0.1) throw new Error("left alone, it stayed in the water");
      return `${await outOfWater(tools, 8)}, ashore by itself before`;
    },
  },
  {
    name: "deep_water",
    what: "up from 5 deep and out",
    limitMs: 35_000,
    start: [0, -5, 0],
    async build(tools) {
      await tools.fill([-5, -9, -5], [5, -1, 5], "water");
    },
    run: (tools) => outOfWater(tools, 10),
  },
  {
    name: "covered_pool",
    what: "out from under a roof over water",
    limitMs: 35_000,
    start: [-2, -3, 0],
    async build(tools) {
      await tools.fill([-4, -4, -1], [6, -1, 1], "water");
      await tools.fill([-4, 0, -1], [2, 0, 1], "stone");
    },
    run: (tools) => outOfWater(tools, 12),
  },
  {
    name: "leaves",
    what: "over and under leaves",
    limitMs: 30_000,
    async build(tools) {
      const leaves = "oak_leaves[persistent=true]";
      await tools.fill([5, 0, -SIDE], [9, 0, SIDE], leaves);
      await tools.fill([6, 1, -SIDE], [8, 1, SIDE], leaves);
      await tools.fill([11, 2, -SIDE], [13, 3, SIDE], leaves);
    },
    run: (tools) => goTo(tools, [18, 0, 0]),
  },
  {
    name: "pushed",
    what: "keep going when knocked aside twice",
    limitMs: 30_000,
    async run(tools) {
      const pushes: number[] = [];
      let walking = true;
      let z = 0;
      const stop = tools.eachTick(({ position }) => void (z = Math.max(z, position?.z ?? z)));
      const pushing = (async () => {
        for (const x of [5, 12]) {
          const there = () => (tools.see().position?.x ?? -Infinity) >= tools.at(x, 0, 0).x;
          while (walking && !tools.over() && !there()) await tools.wait(50);
          const p = tools.see().position;
          if (!p || !walking || tools.over()) return;
          z = p.z;
          const from = `${p.x.toFixed(2)} ${p.y.toFixed(2)} ${(p.z - 1.5).toFixed(2)}`;
          const hit = await tools.command(
            `damage ${tools.name} 1 minecraft:mob_attack at ${from}`,
            /Applied [\d.]+ damage/i,
          );
          if (!hit) continue;
          // The hit comes from the side: only a body that is moved by it ends up this far off its straight way.
          await tools.until(1_500, () => z - p.z > PUSHED_ASIDE);
          pushes.push(z - p.z);
        }
      })();
      let arrived: string;
      try {
        arrived = await goTo(tools, [24, 0, 0]);
      } finally {
        walking = false;
        await pushing;
        stop();
      }
      if (pushes.length < 2) throw new Error(`${arrived}, but was hit only ${pushes.length} times`);
      const aside = pushes.map((far) => far.toFixed(1)).join(" and ");
      if (pushes.some((far) => far <= PUSHED_ASIDE))
        throw new Error(`${arrived}, but the hits moved the body only ${aside} blocks aside`);
      return `${arrived}, pushed aside twice`;
    },
  },
  {
    name: "wood",
    what: "get 2 logs from trees on a hill",
    limitMs: 75_000,
    async build(tools) {
      await tools.fill([5, 0, -8], [20, 0, 8], "grass_block");
      await tools.fill([7, 1, -7], [18, 1, 7], "grass_block");
      await tools.fill([9, 2, -6], [16, 2, 6], "grass_block");
      for (const [x, z] of TRUNKS) {
        await tools.fill([x - 1, 6, z - 1], [x + 1, 7, z + 1], "oak_leaves[persistent=true]");
        await tools.fill([x, 3, z], [x, 6, z], "oak_log");
      }
    },
    async run(tools) {
      const trunks = TRUNKS.flatMap(([x, z]) => [3, 4, 5, 6].map((y) => tools.at(x, y, z)));
      const effects = hearBreaks(tools);
      const heard = () => `event 2001 came for ${effects.count(trunks)} logs`;
      try {
        let last: Attempt = { success: false };
        for (let i = 1; i <= 6 && !tools.over(); i++) {
          last = await tools.choose("gather_wood");
          const logs = await tools.serverCount("oak_log");
          if (logs < 2) continue;
          await tools.wait(LATE_EFFECT_MS);
          const facts = `${logs} logs after ${i} tries; ${heard()}`;
          // The logs are surely his own work only while nobody else is on the server.
          const alone =
            effects.count(trunks) > 0 && (await tools.command("list", /There are (\d+)/i));
          if (alone && alone[1] === "1")
            throw new Error(`${facts}, and only he can have broken them`);
          return facts;
        }
        const logs = await tools.serverCount("oak_log");
        throw new Error(
          `only ${logs} logs after 6 tries; ${heard()}; last ${last.success ? "ok" : why(last)}`,
        );
      } finally {
        effects.stop();
      }
    },
  },
  {
    name: "stone",
    what: "mine 3 stones and know them as his own digs",
    limitMs: 45_000,
    onlyByName: true,
    async build(tools) {
      // The course's ground is stone under the grass, and a citizen goes for the nearest stone there is.
      await tools.fill([-20, -14, -20], [28, -2, 20], "dirt");
      for (const [x, y, z] of STONES) await tools.fill([x, y, z], [x, y, z], "stone");
    },
    async run(tools) {
      await tools.give("stone_pickaxe", 1);
      const cells = STONES.map(([x, y, z]) => tools.at(x, y, z));
      const left = new Set(cells.map(cellKey));
      const effects = hearBreaks(tools);
      try {
        let own = 0;
        let problem = "";
        while (own < STONES_TO_MINE && !problem) {
          const result = await tools.choose("mine_stone");
          const dug = (result.data ?? {}) as { position?: Vec3; brokenBy?: string };
          if (!result.success) problem = why(result);
          else if (dug.brokenBy) problem = `does not know who broke it (${dug.brokenBy})`;
          else if (!dug.position || !left.delete(cellKey(dug.position)))
            problem = "names no stone of this station that was still there";
          else own += 1;
        }
        // Also time for a fourth block to go, and for the last drop to be picked up.
        await tools.wait(LATE_EFFECT_MS);
        const cobblestone = await tools.serverCount("cobblestone");
        const mined: Vec3[] = [];
        for (const cell of cells) if (!(await tools.serverBlockIs(cell, "stone"))) mined.push(cell);
        const gone = mined.length;
        const came = effects.count(mined);
        const facts = `event 2001 came for ${came} of ${gone} stones gone; ${own} reported as his own; server counts ${cobblestone} cobblestone`;
        if (problem) throw new Error(`${facts}; ${problem}`);
        if (gone !== STONES_TO_MINE || cobblestone !== STONES_TO_MINE)
          throw new Error(`${facts}, and both should be ${STONES_TO_MINE}`);
        if (came > 0) throw new Error(`${facts}; the breaker must not get that event`);
        return facts;
      } finally {
        effects.stop();
      }
    },
  },
  {
    name: "hand_craft",
    what: "craft 20 times by hand",
    limitMs: 60_000,
    async run(tools) {
      await tools.give("oak_log", 10);
      const bad: string[] = [];
      // Ten times planks from a log, and ten times sticks from two of those planks.
      for (let i = 1; i <= 20; i++) {
        if (tools.over()) break;
        const item = i % 2 ? "oak_planks" : "stick";
        const result = await tools.act(`craft#${i}`, (ctx) => craftItem(ctx, item, 4));
        if (!result.success) bad.push(`#${i} ${item} ${why(result)}`);
      }
      const held = [
        await tools.serverCount("oak_log"),
        await tools.serverCount("oak_planks"),
        await tools.serverCount("stick"),
      ];
      const has = `server counts ${held[0]} logs, ${held[1]} planks, ${held[2]} sticks`;
      if (bad.length) throw new Error(`${bad.length} of 20 failed, first ${bad[0]}; ${has}`);
      if (held.join() !== "0,20,40") throw new Error(`all 20 said yes, but the ${has}`);
      return `20 of 20; ${has}`;
    },
  },
  {
    name: "table_craft",
    what: "craft a pickaxe at a table",
    limitMs: 30_000,
    async build(tools) {
      await tools.fill([4, 0, 0], [4, 0, 0], "crafting_table");
    },
    async run(tools) {
      await tools.give("oak_planks", 3);
      await tools.give("stick", 2);
      await expectAct(tools, "craft", (ctx) => craftItem(ctx, "wooden_pickaxe", 1));
      if ((await tools.serverCount("wooden_pickaxe")) !== 1)
        throw new Error("says it crafted a pickaxe, the server counts none");
      return "crafted";
    },
  },
  {
    name: "place",
    what: "place 4 blocks, one on another",
    limitMs: 30_000,
    async run(tools) {
      await tools.give("cobblestone", 4);
      for (const [x, y, z] of [
        [3, 0, -1],
        [3, 0, 0],
        [3, 0, 1],
        [3, 1, 0],
      ] as const) {
        const spot = tools.at(x, y, z);
        await expectAct(tools, `place ${x},${y},${z}`, (ctx) =>
          placeBlock(ctx, "cobblestone", spot),
        );
        if (!(await tools.serverBlockIs(spot, "cobblestone")))
          throw new Error(`says it placed ${x},${y},${z}, the server has no block there`);
      }
      return "4 of 4";
    },
  },
  {
    name: "chest",
    what: "put 5 in a chest and take 3 out",
    limitMs: 30_000,
    async build(tools) {
      await tools.fill([4, 0, 0], [4, 0, 0], "chest[facing=west]");
    },
    async run(tools) {
      await tools.give("cobblestone", 5);
      const chest = tools.at(4, 0, 0);
      await expectAct(tools, "put in", (ctx) => depositItems(ctx, "cobblestone", chest));
      const left = await tools.serverCount("cobblestone");
      if (left) throw new Error(`says it put all in, the server counts ${left} still held`);
      await expectAct(tools, "take out", (ctx) => withdrawItems(ctx, "cobblestone", 3, chest));
      const held = await tools.serverCount("cobblestone");
      if (held !== 3) throw new Error(`took 3, the server counts ${held}`);
      return "5 in, 3 out";
    },
  },
  {
    name: "eat",
    what: "eat when hungry",
    limitMs: 35_000,
    async run(tools) {
      await tools.give("bread", 2);
      await tools.must(`effect give ${tools.name} minecraft:hunger 30 100`, /Applied effect/i);
      const hungry = await tools.until(20_000, () => tools.see().food <= 14);
      await tools.command(`effect clear ${tools.name}`, /Removed|no effects/i);
      const before = tools.see().food;
      if (!hungry) throw new Error(`never became hungry (food ${before})`);
      await expectAct(tools, "eat", (ctx) => eatFood(ctx));
      const bread = await tools.serverCount("bread");
      if (bread !== 1) throw new Error(`says it ate, the server counts ${bread} of 2 bread`);
      return `food ${before} to ${tools.see().food}`;
    },
  },
  {
    name: "bed",
    what: "sleep through the night",
    limitMs: 45_000,
    async build(tools) {
      await tools.fill([4, 0, 0], [4, 0, 0], "red_bed[part=foot,facing=east]");
      await tools.fill([5, 0, 0], [5, 0, 0], "red_bed[part=head,facing=east]");
    },
    async run(tools) {
      // No mob may spoil this one: the fight has its own station.
      await tools.must("difficulty peaceful", /difficulty/i);
      await tools.must("time set 13000", /Set the time/i);
      await tools.until(5_000, () => tools.see().timeOfDay >= 12_600);
      await expectAct(tools, "sleep", (ctx) => sleep(ctx, tools.at(4, 0, 0)));
      if (!(await tools.until(5_000, () => tools.see().timeOfDay < 12_000)))
        throw new Error(`slept, but it is still night (time ${tools.see().timeOfDay})`);
      return "slept until morning";
    },
  },
  {
    name: "furnace",
    what: "cook 1 beef",
    limitMs: 40_000,
    async build(tools) {
      await tools.fill([4, 0, 0], [4, 0, 0], "furnace[facing=west]");
    },
    async run(tools) {
      await tools.give("beef", 1);
      await tools.give("coal", 1);
      await expectAct(tools, "cook", (ctx) =>
        smeltItem(ctx, "beef", "cooked_beef", 1, tools.at(4, 0, 0), 20_000),
      );
      if ((await tools.serverCount("cooked_beef")) !== 1)
        throw new Error("says it cooked, the server counts no cooked beef");
      return "cooked";
    },
  },
  {
    name: "plant",
    what: "till soil and plant wheat",
    limitMs: 30_000,
    async run(tools) {
      await tools.give("wooden_hoe", 1);
      await tools.give("wheat_seeds", 1);
      await expectAct(tools, "plant", (ctx) => tillAndPlant(ctx, tools.at(3, -1, 0), "wheat"));
      if (!(await tools.serverBlockIs(tools.at(3, 0, 0), "wheat")))
        throw new Error("says it planted, the server has no wheat there");
      return "planted";
    },
  },
  {
    name: "fight",
    what: "beat one zombie with a stone sword",
    limitMs: 50_000,
    async run(tools) {
      await tools.give("stone_sword", 1);
      const { x, y, z } = tools.at(6, 0, 0);
      // The helmet keeps the sun from killing it. The tag tells it from others: in the dark under the course's ground,
      // far below, the server lets zombies live even by day.
      await tools.must(
        `summon minecraft:zombie ${x} ${y} ${z} {IsBaby:0b,PersistenceRequired:1b,Tags:["course_fight"],equipment:{head:{id:"minecraft:iron_helmet",count:1}}}`,
        /Summoned new Zombie/i,
      );
      await tools.wait(1_000);
      let last: Attempt = { success: false };
      for (let i = 1; i <= 3 && !last.success && !tools.over(); i++)
        last = await tools.choose("defend");
      if (!last.success) throw new Error(`did not win: ${why(last)}`);
      const { hits } = (last.data ?? {}) as { hits?: number };
      if (!hits) throw new Error("the zombie went away without being hit");
      await tools.wait(1_500);
      const mine = "@e[type=minecraft:zombie,tag=course_fight,limit=1]";
      const [said] = await tools.must(`execute if entity ${mine}`, /Test (passed|failed)/i);
      if (/passed/i.test(said)) {
        const health = await tools.command(
          `data get entity ${mine} Health`,
          /entity data: ([\d.]+)f/,
        );
        throw new Error(
          `says it won, but the server has its zombie alive with ${health?.[1] ?? "unknown"} health`,
        );
      }
      return `won in ${hits} swings, health ${tools.see().health.toFixed(1)}`;
    },
  },
  {
    name: "death",
    what: "die, respawn and walk again",
    limitMs: 45_000,
    diesOnce: true,
    async run(tools) {
      const before = tools.respawns();
      await tools.must(`kill ${tools.name}`, /Killed/i);
      if (!(await tools.until(25_000, () => tools.respawns() > before)))
        throw new Error("did not respawn within 25 s");
      await tools.wait(1_500);
      // Back to known ground: it respawns wherever the world or the last bed puts it.
      const { x, y, z } = tools.at(0, 0, 0);
      await tools.must(`tp ${tools.name} ${x + 0.5} ${y} ${z + 0.5} -90 0`, /Teleported/i);
      await tools.wait(1_500);
      return `respawned, ${await goTo(tools, [6, 0, 0])}`;
    },
  },
];

/** The named stations in the course's own order, or all that do not have to be named. Throws for a name that is none. */
export function pickStations(names: readonly string[]): Station[] {
  const unknown = names.filter((name) => !STATIONS.some((s) => s.name === name));
  if (unknown.length)
    throw new Error(
      `No station is called ${unknown.join(", ")}. Stations: ${STATIONS.map((s) => s.name).join(", ")}`,
    );
  return STATIONS.filter((s) => (names.length ? names.includes(s.name) : !s.onlyByName));
}
