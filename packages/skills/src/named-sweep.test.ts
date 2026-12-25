/** A sword also hurts what stands beside its target, so none is swung at an animal with a named one next to it. */
import { afterEach, describe, expect, it } from "vitest";
import { ok } from "@civ/shared";
import {
  createNavigationBackend,
  setNavigationBackend,
  type NavigationBackend,
} from "@civ/minecraft-adapter";
import { Vec3 } from "vec3";
import type { SkillContext } from "./context.js";
import { attackHostile, huntAnimal } from "./combat.js";

afterEach(() => setNavigationBackend(createNavigationBackend("pathfinder")));

type Animal = { name?: string; x: number; y?: number; tag?: string };

/** The animal with id 1 is the prey and takes three hits. The hotbar comes first, as in mineflayer. */
function field(animals: Animal[], hotbar: string[], stored: string[] = []) {
  const self = new Vec3(0, 64, 0);
  const entities = Object.fromEntries(
    animals.map(({ name = "cow", x, y = 64, tag }, i) => [
      i + 1,
      { id: i + 1, name, position: new Vec3(x, y, 0), metadata: [undefined, undefined, tag] },
    ]),
  );
  const go = async () => ok({ position: self, distance: 0 }, 0);
  setNavigationBackend({
    navigateNear: go,
    navigateToPosition: go,
    navigateToInteractWithBlock: go,
  } as unknown as NavigationBackend);
  const slots = Array<string | null>(45).fill(null);
  hotbar.forEach((name, i) => (slots[36 + i] = name));
  stored.forEach((name, i) => (slots[9 + i] = name));
  const at = (slot: number) =>
    slots[slot] ? { name: slots[slot], count: 1, type: 1, slot } : undefined;
  const swings: string[] = [];
  const thrown: string[] = [];
  const bot = {
    entity: { position: self },
    entities,
    health: 20,
    quickBarSlot: 0,
    get heldItem() {
      return at(36 + bot.quickBarSlot) ?? null;
    },
    inventory: {
      items: () => slots.flatMap((_name, slot) => at(slot) ?? []),
      get slots() {
        return slots.map((_name, slot) => at(slot) ?? null);
      },
      firstEmptyInventorySlot: () => slots.findIndex((name, slot) => slot >= 9 && !name),
    },
    equip: async (item: { slot: number }) => {
      if (item.slot >= 36) bot.quickBarSlot = item.slot - 36;
      else {
        const hand = 36 + bot.quickBarSlot;
        [slots[hand], slots[item.slot]] = [slots[item.slot]!, slots[hand]!];
      }
    },
    // As mineflayer does it: with no room anywhere, what is held is thrown away.
    unequip: async () => {
      const free = slots.findIndex((name, slot) => slot >= 36 && !name);
      const hand = 36 + bot.quickBarSlot;
      if (free >= 0) bot.quickBarSlot = free - 36;
      else {
        const room = slots.findIndex((name, slot) => slot >= 9 && !name);
        if (room < 0) thrown.push(slots[hand]!);
        else slots[room] = slots[hand]!;
        slots[hand] = null;
      }
    },
    blockAt: (p: Vec3) => ({
      name: p.y < 64 ? "dirt" : "air",
      boundingBox: p.y < 64 ? "block" : "empty",
      position: p,
    }),
    lookAt: async () => undefined,
    attack: ({ id }: { id: number }) => {
      swings.push(bot.heldItem?.name ?? "hand");
      if (swings.length === 3) delete entities[id];
    },
  };
  const ctx = {
    bot,
    body: {
      position: () => self,
      nearbyEntities: () => [],
      trackEntity: () => undefined,
      clearTrackedEntity: () => undefined,
    },
  } as unknown as SkillContext;
  return { ctx, swings, thrown, entities, slots };
}

const SWORD = "iron_sword";
const full = Array<string>(27).fill("dirt");
const three = (what: string) => [what, what, what];

describe("a named animal beside the prey", () => {
  it.each<[string, Animal]>([
    ["of the same kind", { x: 3, tag: "Bessie" }],
    ["of a kind that is never hunted", { name: "wolf", x: 0, tag: "Rex" }],
    ["just inside the reach of a sweep", { name: "horse", x: 4.4, tag: "Star" }],
  ])(
    "puts the sword away when it is %s",
    async (_what, named) => {
      const t = field([{ x: 2 }, named], [SWORD]);
      expect(await huntAnimal(t.ctx, 1)).toMatchObject({ success: true });
      expect(t.swings).toEqual(three("hand"));
      expect(t.slots).toContain(SWORD);
    },
    10_000,
  );

  it.each<[string, Animal]>([
    ["without a name", { x: 3 }],
    ["far enough away", { x: 9, tag: "Bessie" }],
    ["well below", { x: 2, y: 58, tag: "Bessie" }],
  ])(
    "keeps the sword when the other animal is %s",
    async (_what, other) => {
      const t = field([{ x: 2 }, other], [SWORD]);
      expect(await huntAnimal(t.ctx, 1)).toMatchObject({ success: true });
      expect(t.swings).toEqual(three(SWORD));
    },
    10_000,
  );

  it("keeps an axe, which has no sweep", async () => {
    const t = field([{ x: 2 }, { x: 3, tag: "Bessie" }], ["iron_axe", SWORD]);
    expect(await huntAnimal(t.ctx, 1)).toMatchObject({ success: true });
    expect(t.swings).toEqual(three("iron_axe"));
  }, 10_000);

  it("looks again before every hit", async () => {
    const t = field([{ x: 2 }, { x: 12, tag: "Bessie" }], [SWORD]);
    let looks = 0;
    t.ctx.bot.lookAt = async () => {
      looks += 1;
      if (looks === 2) t.entities[2]!.position.x = 3;
    };
    expect(await huntAnimal(t.ctx, 1)).toMatchObject({ success: true });
    expect(t.swings).toEqual([SWORD, "hand", "hand"]);
  }, 10_000);

  it("throws nothing away when there is no free slot", async () => {
    const t = field([{ x: 2 }, { x: 3, tag: "Bessie" }], [SWORD, ...full.slice(0, 8)], full);
    expect(await huntAnimal(t.ctx, 1)).toMatchObject({ success: true });
    expect([t.swings, t.thrown]).toEqual([three("dirt"), []]);
  }, 10_000);

  it("leaves the animal alone when it can hold nothing but swords", async () => {
    const swords = Array<string>(27).fill(SWORD);
    const t = field([{ x: 2 }, { x: 3, tag: "Bessie" }], swords.slice(0, 9), swords);
    expect(await huntAnimal(t.ctx, 1)).toMatchObject({
      success: false,
      code: "TARGET_UNREACHABLE",
      error: "An animal with a name tag is too close to it to use a sword",
    });
    expect([t.swings, t.thrown]).toEqual([[], []]);
  });

  it("still takes the sword against a hostile mob, also right after such a hunt", async () => {
    const t = field([{ x: 2 }, { x: 3, tag: "Bessie" }, { name: "zombie", x: 2 }], [SWORD]);
    await huntAnimal(t.ctx, 1);
    t.swings.length = 0;
    await attackHostile(t.ctx, ["zombie"], { collect: false });
    expect(t.swings).toEqual(three(SWORD));
  }, 10_000);
});
