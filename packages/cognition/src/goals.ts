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
  "take_cover",
  "go_home",
  "build_community_shelter",
] as const;

export type Goal = (typeof GOALS)[number];

export const GOAL_SET = new Set<string>(GOALS);

const NON_MEMBER_FACT =
  "A non-member can still gather, mine, craft, farm and build alone, but cannot claim a home, and needs an invitation to join a community.";

const DEPOSIT_FACT =
  "deposit: put targetCount of targetResource into your own chest. With no targetResource, all but tools, armor, a bed and 8 pieces of food goes in.";

/** What some goals do, as facts. No advice for or against. */
const GOAL_FACTS = [
  "rest: do nothing.",
  "mine_stone: dig stone, down through the earth if none is in sight. Only a pickaxe yields any.",
  "craft_tools: make targetResource, one item with a recipe, gathering what it takes nearby. If null: the next pickaxe, axe or sword you lack, of stone if you carry 3 cobblestone, else of wood. A white_bed takes 3 white_wool and 3 planks.",
  "sleep: at night, in a bed you own or carry.",
  "take_cover: dig straight down where you stand and close the hole over you. In earth this takes a few seconds and needs no tool. No mob can reach or shoot you there, and you stay until you choose other work.",
  "go_home: walk into your own finished shelter and shut the door behind you. Mobs stay outside.",
  DEPOSIT_FACT,
  "withdraw: take targetCount of targetResource back out of your own chest. With no targetResource you take the food you last saw in it.",
  "invite_citizen: invite the citizen in targetCitizenId, whom you can see, to your community.",
  "join_community: accept a standing invitation from the citizen in targetCitizenId. You lose the use of what you placed as a non-member, except your own chests.",
  `leave_community: you stop being a member and lose the use of what you placed as one, except your own chests. The chest of a home you claimed stays behind. ${NON_MEMBER_FACT}`,
];

/**
 * What a member reads instead or as well where buildings for a community exist or may be started. Kept out of the lists
 * above, so that every other prompt stays as it is.
 */
const GROUP_BUILDING_GOAL = "build_community_shelter" satisfies Goal;
const GROUP_BUILDING_FACTS: Record<string, string> = {
  withdraw:
    "withdraw: take targetCount of targetResource back out of your own chest, or, when yours has none, out of the chest of a building made for your community. With no targetResource you take the food you last saw in your own.",
  deposit: `${DEPOSIT_FACT} With no chest of your own to use, what you put away goes into the chest of a building made for your community.`,
  [GROUP_BUILDING_GOAL]:
    "build_community_shelter: build a shelter with a chest for your community, apart from your own shelter. Every current member may put things into that chest and take them out. If you leave, it stays with the community and you lose the use of it. build_shelter builds your own, whose chest stays yours alone.",
};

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
  "take_cover",
  "go_home",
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
  hide: "take_cover",
  return_home: "go_home",
  go_inside: "go_home",
  dig_in: "take_cover",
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
>(
  schema: S,
  prompt: {
    community?: string;
    unavailableGoals?: readonly string[];
    groupBuildings?: boolean;
  },
): S {
  const solo = prompt.community === undefined;
  const group = !solo && prompt.groupBuildings === true;
  const without = new Set([...(prompt.unavailableGoals ?? []), ...(solo ? COMMUNITY_GOALS : [])]);
  if (without.size === 0 && !group) return schema;
  const copy = structuredClone(schema) as S & {
    properties: {
      goal: { enum: string[]; description: string };
      communication: Record<string, unknown>;
    };
  };
  const { goal, communication } = copy.properties;
  if (group) goal.enum.push(GROUP_BUILDING_GOAL);
  goal.enum = goal.enum.filter((name) => !without.has(name));
  const goalOf = (fact: string) => fact.slice(0, fact.indexOf(":"));
  const facts = [
    ...GOAL_FACTS.filter((fact) => !group || !Object.hasOwn(GROUP_BUILDING_FACTS, goalOf(fact))),
    ...(group ? Object.values(GROUP_BUILDING_FACTS) : []),
  ].filter((fact) => !without.has(goalOf(fact)));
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
