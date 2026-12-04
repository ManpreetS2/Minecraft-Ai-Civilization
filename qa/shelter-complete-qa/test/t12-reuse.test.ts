/**
 * QA T11: the "recognised existing structure" shortcut of buildShelter (unchanged by the candidate; run on baseline and candidate).
 */
import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { EVIDENCE, buildTick, cleanupRig, clearPad, makeCitizen, makeWorld } from "./support/rig.js";

mkdirSync(EVIDENCE, { recursive: true });
afterAll(() => cleanupRig());

describe("T11 the recognised-existing-structure shortcut (not changed by the candidate)", () => {
  it("T11.1 [DESIRED, PRE-EXISTING] a lone door with air behind it and one roof plank above (no walls, no floor) is not accepted as a COMPLETE shelter", async () => {
    const { world } = makeWorld();
    const c = makeCitizen({ world, inventory: [{ name: "oak_planks", count: 60 }] });
    clearPad(world.blocks);
    // hollow fake: door lower/upper at (4,64,4)/(4,65,4), one plank roof two above behind it
    world.blocks.set("4,64,4", "oak_door");
    world.blocks.set("4,65,4", "oak_door");
    world.blocks.set("4,66,5", "oak_planks");
    const r = await buildTick(c);
    writeFileSync(join(EVIDENCE, "t11-hollow-reuse.json"), JSON.stringify({ result: r.success ? "ok" : (r as { code?: string }).code, data: (r as { data?: unknown }).data, shelterComplete: c.store.getSettlement().shelterComplete, status: c.runtime.project?.status, placed: c.fx.stats.placed.length }, null, 2));
    expect(c.store.getSettlement().shelterComplete, "hollow fake accepted as a verified shelter").toBe(false);
  });
});
