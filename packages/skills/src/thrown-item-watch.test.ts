/**
 * Which thrown items count as received. Mineflayer's own entity tracking reads made-up server packets; nothing here
 * is a recording of a real server.
 */
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";
import { describe, expect, it } from "vitest";
import { watchThrownItem } from "./thrown-item-watch.js";

const require = createRequire(createRequire(import.meta.url).resolve("mineflayer"));
const registry = require("prismarine-registry")("1.21.11");
const Item = require("prismarine-item")(registry);

const GIVER = 1;
const MAYA = 2;
const OTHER = 3;
const HAND = { x: 0, y: 65.32, z: 0 };

function server() {
  const client = Object.assign(new EventEmitter(), { write: () => undefined });
  const bot = Object.assign(new EventEmitter(), {
    _client: client,
    registry,
    version: "1.21.11",
    supportFeature: (feature: string) => registry.supportFeature(feature),
  }) as unknown as Bot;
  require("./lib/plugins/entities.js")(bot, {});
  bot.entity = { id: GIVER, position: new Vec3(0, 64, 0) } as unknown as Bot["entity"];
  const stack = (id: number, name: string, count: number) =>
    client.emit("entity_metadata", {
      entityId: id,
      metadata: [
        {
          key: registry.supportFeature("metadataIxOfItem"),
          type: "item_stack",
          value: Item.toNotch(new Item(registry.itemsByName[name].id, count)),
        },
      ],
    });
  return {
    bot,
    stack,
    drop(id: number, name: string, count: number, at = HAND) {
      client.emit("spawn_entity", {
        entityId: id,
        objectUUID: `item-${id}`,
        type: registry.entitiesByName.item.internalId,
        ...at,
        pitch: 0,
        yaw: 0,
        headPitch: 0,
        objectData: 0,
        velocity: { x: 0, y: 0, z: 0 },
      });
      stack(id, name, count);
    },
    collect: (id: number, by: number) =>
      client.emit("collect", { collectedEntityId: id, collectorEntityId: by, pickupItemCount: 1 }),
    gone: (id: number) => client.emit("entity_destroy", { entityIds: [id] }),
  };
}

type Server = ReturnType<typeof server>;

async function outcome(count: number, happens: (s: Server) => void, before?: (s: Server) => void) {
  const s = server();
  before?.(s);
  const watch = watchThrownItem(s.bot, "bread", count, MAYA);
  happens(s);
  const result = await watch.settle(30);
  watch.stop();
  for (const name of ["playerCollect", "itemDrop", "entityGone", "end"])
    expect(s.bot.listenerCount(name as "end"), name).toBe(0);
  return result;
}

const take = (s: Server, id: number, by = MAYA) => {
  s.collect(id, by);
  s.gone(id);
};

describe("watchThrownItem confirms", () => {
  it("a whole stack taken by the recipient", async () => {
    const seen = await outcome(3, (s) => {
      s.drop(10, "bread", 3);
      take(s, 10);
    });
    expect(seen).toEqual({ received: 3, confirmed: true, takenByOther: false });
  });

  it("several pieces, separately or merged with each other", async () => {
    const seen = await outcome(3, (s) => {
      for (const id of [10, 11, 12]) s.drop(id, "bread", 1);
      s.stack(10, "bread", 2);
      s.gone(11);
      take(s, 10);
      take(s, 12);
    });
    expect(seen).toMatchObject({ received: 3, confirmed: true });
  });

  it("a thrown stack that stayed apart from the same item lying nearby", async () => {
    const seen = await outcome(
      2,
      (s) => {
        s.drop(10, "bread", 2);
        take(s, 9);
        take(s, 10);
      },
      (s) => s.drop(9, "bread", 2, { x: 2, y: 64, z: 0 }),
    );
    expect(seen).toMatchObject({ received: 2, confirmed: true });
  });
});

describe("watchThrownItem does not confirm", () => {
  const near = { x: 2, y: 64, z: 0 };
  const cases: Array<[string, number, (s: Server) => void, ((s: Server) => void)?]> = [
    ["nobody taking it", 2, (s) => s.drop(10, "bread", 2)],
    ["no item appearing at all", 2, () => {}],
    [
      "the same item from the ground instead",
      2,
      (s) => {
        s.drop(10, "bread", 2);
        take(s, 9);
      },
      (s) => s.drop(9, "bread", 2, near),
    ],
    [
      "the same item dropped by someone else meanwhile",
      2,
      (s) => {
        s.drop(10, "bread", 2);
        s.drop(11, "bread", 2, near);
        take(s, 11);
      },
    ],
    [
      "a different item",
      2,
      (s) => {
        s.drop(10, "dirt", 2);
        take(s, 10);
      },
    ],
    [
      "too few",
      3,
      (s) => {
        s.drop(10, "bread", 2);
        take(s, 10);
      },
    ],
    [
      "too many",
      1,
      (s) => {
        s.drop(10, "bread", 1);
        s.drop(11, "bread", 1);
        take(s, 10);
        take(s, 11);
      },
    ],
    [
      "a full inventory that took only part of the stack",
      3,
      (s) => {
        s.drop(10, "bread", 3);
        s.collect(10, MAYA);
        s.stack(10, "bread", 1);
      },
    ],
    [
      "part taken, with the rest still lying there unannounced",
      3,
      (s) => {
        s.drop(10, "bread", 3);
        s.collect(10, MAYA);
      },
    ],
    [
      "a stack shared by two collectors",
      3,
      (s) => {
        s.drop(10, "bread", 3);
        s.collect(10, OTHER);
        take(s, 10);
      },
    ],
    [
      "removal without a pickup, as by a hopper, fire or despawning",
      1,
      (s) => {
        s.drop(10, "bread", 1);
        s.gone(10);
      },
    ],
    [
      "a stack merged into someone else's",
      2,
      (s) => {
        s.drop(10, "bread", 2);
        s.stack(9, "bread", 6);
        s.gone(10);
        take(s, 9);
      },
      (s) => s.drop(9, "bread", 4, near),
    ],
    [
      "a piece that grew while another stack was around",
      2,
      (s) => {
        s.drop(10, "bread", 1);
        s.drop(11, "bread", 1);
        s.stack(10, "bread", 2);
        s.gone(9);
        s.gone(11);
        take(s, 10);
      },
      (s) => s.drop(9, "bread", 1, near),
    ],
    [
      "a connection lost before the item was gone",
      1,
      (s) => {
        s.drop(10, "bread", 1);
        s.collect(10, MAYA);
        s.bot.emit("end", "lost");
        s.gone(10);
      },
    ],
  ];
  it.each(cases)("%s", async (_name, count, happens, before) => {
    expect((await outcome(count, happens, before)).confirmed).toBe(false);
  });

  it("someone else taking it, and says so", async () => {
    const seen = await outcome(1, (s) => {
      s.drop(10, "bread", 1);
      take(s, 10, OTHER);
    });
    expect(seen).toEqual({ received: 0, confirmed: false, takenByOther: true });
  });

  it("a rest that vanishes some time after part was taken", async () => {
    const s = server();
    const watch = watchThrownItem(s.bot, "bread", 3, MAYA);
    s.drop(10, "bread", 3);
    s.collect(10, MAYA);
    await new Promise((resolve) => setTimeout(resolve, 550));
    s.gone(10);
    expect(await watch.settle(30)).toMatchObject({ received: 0, confirmed: false });
    watch.stop();
  });

  it("anything once cancelled, and stops waiting at once", async () => {
    const s = server();
    const watch = watchThrownItem(s.bot, "bread", 1, MAYA);
    s.drop(10, "bread", 1);
    const stop = new AbortController();
    const settled = watch.settle(60_000, stop.signal);
    stop.abort();
    expect(await settled).toMatchObject({ confirmed: false });
    watch.stop();
  });
});
