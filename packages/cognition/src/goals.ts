/**
 * High-level goals the deliberative model may choose.
 * Execution still belongs to the deterministic planner and verified skills.
 */
export const GOALS = [
  "gather_food",
  "gather_wood",
  "mine_stone",
  "craft_tools",
  "build_shelter",
  "contribute_to_project",
  "help_citizen",
  "assist_citizen",
  "deposit",
  "use_storage",
  "rest",
  "explore",
  "defend",
  "seek_safety",
  "socialize",
  "reconsider",
  "eat",
  "sleep",
  "give_item",
  "farm",
  "attack_citizen",
  "leave_community",
  "join_community",
  "invite_citizen",
  "withdraw",
] as const;

export type Goal = (typeof GOALS)[number];

export const GOAL_SET = new Set<string>(GOALS);

const NON_MEMBER_FACT =
  "A non-member can still gather, mine, craft, farm and build alone, but cannot claim a home, and needs an invitation to join a community.";

/** What some goals do, as facts. No advice for or against. */
const GOAL_FACTS = [
  "rest: do nothing.",
  "withdraw: take targetCount of targetResource back out of a chest you may use.",
  "invite_citizen: invite the citizen in targetCitizenId, whom you can see, to your community.",
  "join_community: accept a standing invitation from the citizen in targetCitizenId. You lose the use of what you placed as a non-member, except your own chests.",
  `leave_community: you stop being a member and lose the use of what you placed as one, except your own chests. The chest of a home you claimed stays behind. ${NON_MEMBER_FACT}`,
];

export const MODEL_GOAL_FACTS = GOAL_FACTS.join(" ");

/** These always fail where there are no communities. */
const COMMUNITY_GOALS = [
  "leave_community",
  "join_community",
  "invite_citizen",
  "contribute_to_project",
];

/**
 * The goals offered to a model: only those the executor can carry out. The wider GOALS list is still accepted from
 * local and heuristic providers, where the rest fail closed.
 */
export const MODEL_GOALS = [
  "gather_food",
  "gather_wood",
  "mine_stone",
  "craft_tools",
  "build_shelter",
  "contribute_to_project",
  "deposit",
  "withdraw",
  "explore",
  "defend",
  "eat",
  "sleep",
  "give_item",
  "farm",
  "attack_citizen",
  "leave_community",
  "join_community",
  "invite_citizen",
  "rest",
] as const satisfies readonly Goal[];

/** Related phrasing only. Never map gather_food → gather_wood. */
export const GOAL_ALIASES: Record<string, Goal> = {
  gatherwood: "gather_wood",
  gatherlogs: "gather_wood",
  chop_wood: "gather_wood",
  chop_trees: "gather_wood",
  get_wood: "gather_wood",
  gatherfood: "gather_food",
  get_food: "gather_food",
  hunt: "gather_food",
  minestone: "mine_stone",
  mine: "mine_stone",
  get_stone: "mine_stone",
  crafttools: "craft_tools",
  make_tools: "craft_tools",
  help: "assist_citizen",
  helpcitizen: "assist_citizen",
  assist: "assist_citizen",
  assistcitizen: "assist_citizen",
  deposit_items: "use_storage",
  store_items: "use_storage",
  put_away: "use_storage",
  use_chest: "use_storage",
  withdraw_items: "withdraw",
  take_from_chest: "withdraw",
  flee: "seek_safety",
  run: "seek_safety",
  survive: "seek_safety",
  hide: "seek_safety",
  talk: "socialize",
  chat: "socialize",
  converse: "socialize",
  idle: "rest",
  wait: "rest",
  think: "reconsider",
  rethink: "reconsider",
  pause: "reconsider",
  work_on_project: "contribute_to_project",
  join_project: "contribute_to_project",
  build_project: "contribute_to_project",
};

export const PRIVILEGED_FIELDS = new Set([
  "chain_of_thought",
  "chainofthought",
  "thinking",
  "thought",
  "cot",
  "hidden",
  "privilege",
  "tools",
  "tool_calls",
  "toolcalls",
  "execute",
  "shell",
  "sql",
  "database",
  "worldfact",
  "world_fact",
  "claimedaction",
  "claimed_action",
  "giveitem",
  "give_item",
  "spawn",
  "teleport",
  "setblock",
  "set_block",
  "inventoryadd",
  "kill",
  "command",
  "mutateworld",
]);

/**
 * The reply schema for one prompt. Goals the runtime found impossible for this citizen now are left out with their
 * facts. Where there are no communities, so are the community goals, their rules and community speech: "a non-member
 * cannot gather" is false there, and a solo citizen would believe it.
 */
export function decisionSchemaFor<
  S extends { properties: { goal: object; communication: object } },
>(schema: S, prompt: { community?: string; unavailableGoals?: readonly string[] }): S {
  const solo = prompt.community === undefined;
  const without = new Set([...(prompt.unavailableGoals ?? []), ...(solo ? COMMUNITY_GOALS : [])]);
  if (without.size === 0) return schema;
  const copy = structuredClone(schema) as S & {
    properties: {
      goal: { enum: string[]; description: string };
      communication: Record<string, unknown>;
    };
  };
  const { goal, communication } = copy.properties;
  goal.enum = goal.enum.filter((name) => !without.has(name));
  const facts = GOAL_FACTS.filter((fact) => !without.has(fact.slice(0, fact.indexOf(":"))));
  // The rule still holds for a citizen that has already left and is no longer offered to.
  if (!solo && without.has("leave_community")) facts.push(NON_MEMBER_FACT);
  goal.description = facts.join(" ");
  if (!solo) return copy;
  // Claude nests the object inside anyOf; OpenAI does not.
  const speech = ((communication.anyOf as unknown[] | undefined)?.[0] ?? communication) as {
    properties: { kind: { enum: string[] } };
  };
  speech.properties.kind.enum = ["say"];
  return copy;
}
