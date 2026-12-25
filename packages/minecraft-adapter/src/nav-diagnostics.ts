import type { Bot } from "mineflayer";
import { Vec3 } from "vec3";

/**
 * Log-only diagnostics for stuck/failed moves and far path choices (#120).
 * Nothing here changes navigation behaviour; every helper swallows its own errors.
 */

export const MAX_TERRAIN_DUMPS_PER_RUN = 10;
export const MAX_PATH_LOGS_PER_RUN = 10;
/** Paths shorter than this are not "far trips" and are not logged. */
export const FAR_PATH_MIN_CELLS = 16;

const DIAG_FAIL_CODES = new Set(["STUCK", "HAZARD_BLOCKED", "PATH_FAILED", "TIMEOUT"]);

let terrainDumps = 0;
let pathLogs = 0;
/** One trip can fail ten times from the same spot, and would use up every line on it. */
const dumpedAt = new Set<string>();

export function resetNavDiagnostics(): void {
  terrainDumps = 0;
  pathLogs = 0;
  dumpedAt.clear();
}

type Cell = { x: number; y: number; z: number };

function abbreviate(name: string | undefined): string {
  if (!name || name === "air" || name === "cave_air" || name === "void_air") return ".";
  return name.replace(/^minecraft:/, "");
}

/** 5x5 column from 6 below to 3 above the bot, one line per y level, rows joined with "/". */
export function describeTerrainColumn(bot: Bot, center: Cell): string {
  const cx = Math.floor(center.x);
  const cy = Math.floor(center.y);
  const cz = Math.floor(center.z);
  const legend = new Map<string, string>();
  const symbolFor = (name: string): string => {
    if (name === ".") return ".";
    let symbol = legend.get(name);
    if (!symbol) {
      symbol = String.fromCharCode("a".charCodeAt(0) + legend.size);
      legend.set(name, symbol);
    }
    return symbol;
  };
  const layers: string[] = [];
  for (let dy = 3; dy >= -6; dy -= 1) {
    const rows: string[] = [];
    for (let dz = -2; dz <= 2; dz += 1) {
      let row = "";
      for (let dx = -2; dx <= 2; dx += 1) {
        // Mineflayer calls methods of the position it is given, so a plain { x, y, z } throws.
        const block = bot.blockAt?.(new Vec3(cx + dx, cy + dy, cz + dz));
        row += block ? symbolFor(abbreviate(block.name)) : "?";
      }
      rows.push(row);
    }
    layers.push(`y${dy >= 0 ? "+" : ""}${dy}:${rows.join("/")}`);
  }
  const key = [...legend.entries()].map(([name, symbol]) => `${symbol}=${name}`).join(",");
  return `${layers.join(" ")} key[${key}]`;
}

/** One terrain line per place and failure code, max {@link MAX_TERRAIN_DUMPS_PER_RUN} per run. */
export function logStuckTerrain(
  bot: Bot,
  code: string,
  target: Cell,
  log: (line: string) => void = console.log,
): boolean {
  if (!DIAG_FAIL_CODES.has(code) || terrainDumps >= MAX_TERRAIN_DUMPS_PER_RUN) return false;
  const pos = bot.entity?.position;
  if (!pos) return false;
  const place = `${code} ${Math.floor(pos.x)},${Math.floor(pos.y)},${Math.floor(pos.z)}`;
  if (dumpedAt.has(place)) return false;
  try {
    dumpedAt.add(place);
    terrainDumps += 1;
    const dy = target.y - pos.y;
    log(
      `[diag terrain ${terrainDumps}/${MAX_TERRAIN_DUMPS_PER_RUN}] ${code} bot=${pos.x.toFixed(1)},${pos.y.toFixed(1)},${pos.z.toFixed(1)} goal=${target.x},${target.y},${target.z} dy_to_goal=${dy.toFixed(1)} ${describeTerrainColumn(bot, pos)}`,
    );
    return true;
  } catch {
    return false;
  }
}

/** First/last cell plus max rise and max drop of a planned path, for far trips only. */
export function logChosenPath(
  path: readonly Cell[],
  target: Cell,
  log: (line: string) => void = console.log,
): boolean {
  if (path.length < FAR_PATH_MIN_CELLS || pathLogs >= MAX_PATH_LOGS_PER_RUN) return false;
  try {
    let maxRise = 0;
    let maxDrop = 0;
    for (let i = 1; i < path.length; i += 1) {
      const step = path[i]!.y - path[i - 1]!.y;
      if (step > maxRise) maxRise = step;
      if (-step > maxDrop) maxDrop = -step;
    }
    const first = path[0]!;
    const last = path[path.length - 1]!;
    pathLogs += 1;
    log(
      `[diag path ${pathLogs}/${MAX_PATH_LOGS_PER_RUN}] cells=${path.length} first=${first.x},${first.y},${first.z} last=${last.x},${last.y},${last.z} goal=${target.x},${target.y},${target.z} max_rise=${maxRise} max_drop=${maxDrop}`,
    );
    return true;
  } catch {
    return false;
  }
}
