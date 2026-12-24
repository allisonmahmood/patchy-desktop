// Patchy prototype: how a thread reaches Patchy, decided here and nowhere else: its session's tools,
// its instructions, its terminals and every door listing and call ask. Patchy is the agent's own
// server only at `all` on an agent that takes one; otherwise the apps door. Anything stale, missing
// or failed resolves to less reach.
import type { ThreadToolOverrides } from "@patchy-desktop/contracts/agentTools";
import {
  type AssistantReachLevel,
  PATCHY_KNOWLEDGE_TOOLS,
  PATCHY_MCP_SERVER_NAME,
} from "@patchy-desktop/contracts/patchy";
import type { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import type { ServerSettings } from "@patchy-desktop/contracts/settings";

import type { PatchyRoute, PatchySessionRoute } from "@patchy-desktop/provider-core/server/patchy";

import { assistantById, assistantForTools, type ThreadInFamily } from "./AssistantRegistry.ts";

export type ReachLevel = AssistantReachLevel;

/** How an agent can be handed a connection: as its own server, only through the door, or not at all. */
export type AgentReach = "native" | "door" | "none";

/**
 * How a session reaches Patchy: `none` (not connected, or an agent server the person runs), `off`,
 * `native` (its own `patchy` server, at `all`), or through the door at a level.
 */
export type { PatchyRoute } from "@patchy-desktop/provider-core/server/patchy";

/**
 * How a thread's agent can take Patchy. Pi and Muse get only the app's own server, so the door. An
 * agent server the person runs themselves (an OpenCode instance with a `serverUrl`, either
 * generation) gets nothing: it would be sent our server and its bearer, and it gets no app server
 * either. A default instance's id is its driver kind.
 */
export function agentReach(
  settings: ServerSettings,
  instanceId: ProviderInstanceId | undefined,
): AgentReach {
  if (instanceId === undefined) return "native";
  const instance = settings.providerInstances[instanceId];
  const driver = instance?.driver ?? instanceId;
  if (driver === "pi" || driver === "muse") return "door";
  const config = instance?.config;
  const serverUrl =
    typeof config === "object" && config !== null && "serverUrl" in config
      ? config.serverUrl
      : undefined;
  return driver === "opencode" && typeof serverUrl === "string" && serverUrl.trim() !== ""
    ? "none"
    : "native";
}

/**
 * Whether taking Patchy away also takes the signed-in `patchy` command away from this agent's shell.
 * Pi, Muse, Cursor and a local OpenCode keep it: one process or one environment serves every
 * conversation (OpenCode's generation is known only once it runs, so both count). There read-only
 * and off cover only Patchy's tools.
 */
export function shellFollowsReach(
  settings: ServerSettings,
  instanceId: ProviderInstanceId | undefined,
): boolean {
  if (instanceId === undefined) return true;
  const driver = settings.providerInstances[instanceId]?.driver ?? instanceId;
  return !["pi", "muse", "cursor", "opencode"].includes(driver);
}

/** A thread's own Patchy switch as its overrides say: on unless they turn `patchy` off, in any spelling. */
const switchedOn = (overrides: ThreadToolOverrides | undefined): boolean =>
  !Object.entries(overrides?.mcpServers ?? {}).some(
    ([name, on]) => name.toLowerCase() === PATCHY_MCP_SERVER_NAME && !on,
  );

/**
 * An assistant's level: its record, or without a row the switch for the default and off for others.
 * An assistant that is gone gives off.
 */
const assistantLevel = (assistantId: string, switchOn: boolean): ReachLevel => {
  const assistant = assistantById(assistantId);
  if (assistant === undefined) return "off";
  const row = assistant.connections[PATCHY_MCP_SERVER_NAME];
  return row ?? (assistant.isDefault && switchOn ? "all" : "off");
};

/**
 * How far a thread reaches Patchy: its assistant's record when it is one of an assistant's family,
 * otherwise its switch, everything unless off. `switchOn` is the switch as its session's tools
 * resolved it, a project's included; by default its overrides alone.
 */
export function reachLevel(
  thread: ThreadInFamily & { readonly toolOverrides?: ThreadToolOverrides | undefined },
  switchOn: boolean = switchedOn(thread.toolOverrides),
): ReachLevel {
  const assistant = assistantForTools(thread);
  if (assistant !== undefined) return assistantLevel(assistant.id, switchOn);
  return switchOn ? "all" : "off";
}

/** The route from what the agent can take and the thread's reach. */
function patchyRoute(agent: AgentReach, level: ReachLevel): PatchyRoute {
  if (agent === "none") return "none";
  if (level === "off") return "off";
  if (agent === "native" && level === "all") return "native";
  return level === "all" ? "door-all" : "door-read";
}

/** What a thread's sessions were last resolved with. */
interface ResolvedThread {
  readonly agent: AgentReach;
  readonly shellFollows: boolean;
  readonly switchOn: boolean;
  /**
   * The assistant whose family it was. Once bound it is never dropped: if that assistant can't be
   * found, the thread's reach is off.
   */
  readonly assistantId: string | undefined;
  /**
   * Whether the session last set up got everything (Patchy natively or the door at `all`), so a
   * change across everything knows it must detach it; undefined once it has been detached.
   */
  readonly sessionAll: boolean | undefined;
  /** The connection generation its session was set up under. */
  readonly generation: number;
  /** Whether that setup gave it Patchy (natively or through the door), so its credential is stamped. */
  readonly patchyAccess: boolean;
  /** Whether the company's Brain was on then, so its tools and its instructions named it. */
  readonly knowledge: boolean;
}

let connectionGeneration = 0;
let startedAt: number | undefined;

/** The connection's generation now; moves on every sign-in, sign-out and ending. */
export function setConnectionGeneration(generation: number): void {
  startedAt ??= generation;
  connectionGeneration = generation;
}

/**
 * Whether the app is still on the sign-in it started with, the one its conversations were last told
 * of. After another, what they were told may be of another company.
 */
export const sameSinceStart = (): boolean => connectionGeneration === startedAt;

// What Patchy's tool list last said, and under which sign-in: another company's says nothing here.
let listed: { readonly generation: number; readonly knowledge: boolean } | undefined;

/**
 * Records, from a tool list fetched as `generation`, whether the company's Brain is on. A late list
 * of an earlier sign-in never replaces a later one's.
 */
export function noteListedTools(
  tools: ReadonlyArray<Pick<JudgedTool, "name">>,
  generation: number,
): void {
  if (listed !== undefined && generation < listed.generation) return;
  listed = {
    generation,
    knowledge: PATCHY_KNOWLEDGE_TOOLS.every((name) => tools.some((tool) => tool.name === name)),
  };
}

/**
 * Whether the company's agents keep what it knows in Patchy; undefined until this sign-in's first
 * tool list, such as just after the app starts.
 */
export const knowledge = (): boolean | undefined =>
  listed?.generation === connectionGeneration ? listed.knowledge : undefined;
/** The same, off until it is heard to be on. */
export const knowledgeOn = (): boolean => knowledge() === true;

/** Whether a route reaches Patchy at all. */
export const reachesPatchy = (route: PatchyRoute): boolean =>
  route === "native" || route === "door-all" || route === "door-read";

/**
 * Whether a thread's session must be detached before its next turn to follow the connection: it
 * was set up under an earlier one, and it had Patchy then or would have it now (`gainsAccess`). A
 * thread that had none and gains none is left alone: a sign-in change is nothing to it. One that
 * has Patchy also follows the company's Brain going on or off, which an open session never hears.
 */
export function followNeeded(threadId: string, gainsAccess: boolean): boolean {
  const known = resolved.get(threadId);
  return (
    known !== undefined &&
    ((known.generation !== connectionGeneration && (known.patchyAccess || gainsAccess)) ||
      (known.patchyAccess && known.knowledge !== knowledgeOn()))
  );
}

/**
 * The sign-in to stamp on the MCP credential a thread's session was just set up with: the
 * connection generation, when that setup gave it Patchy; none otherwise. The stamp is fixed for the
 * credential's life (a session set up under another gets a new credential: ProviderSessionManager's
 * prepare), and Patchy's routes and the app's browser judge a caller by its credential's own stamp.
 */
export function credentialStamp(threadId: string): number | undefined {
  const known = resolved.get(threadId);
  return known?.patchyAccess === true ? known.generation : undefined;
}

/**
 * Whether a credential stamped with sign-in `stamp` belongs to an earlier sign-in than the one
 * held now. An unstamped credential (a session without Patchy) never does.
 */
export function signedInSince(stamp: number | undefined): boolean {
  return stamp !== undefined && stamp !== connectionGeneration;
}

// Written only as a thread's session is set up (its tools resolved, just before its session gets the
// app server's credential), never by a live check. It serves what can't wait for a read (the door's
// visibility, the instructions) and the generation a session's calls are bound to.
const resolved = new Map<string, ResolvedThread>();

/** The assistant a thread's reach follows, and the level its record or switch gives. */
const levelFor = (thread: ThreadInFamily, switchOn: boolean) => {
  const known = thread.id === undefined ? undefined : resolved.get(thread.id);
  const assistantId = known?.assistantId ?? assistantForTools(thread)?.id;
  const level: ReachLevel =
    assistantId === undefined ? (switchOn ? "all" : "off") : assistantLevel(assistantId, switchOn);
  return { assistantId, level };
};

/** A thread's route from its inputs now, recording nothing: what a live check asks. */
export function routeFrom(
  thread: ThreadInFamily,
  agent: AgentReach,
  switchOn: boolean,
): PatchyRoute {
  return patchyRoute(agent, levelFor(thread, switchOn).level);
}

/**
 * Decides a thread's route as its session is set up, and keeps what it was decided from (the
 * connection generation included) for the seams that know only the thread's id. `agent` is `none`
 * while not connected; `switchOn` is whether the shared resolution, record included, leaves
 * `patchy` on.
 */
export function decideRoute(
  thread: ThreadInFamily,
  agent: AgentReach,
  shellFollows: boolean,
  switchOn: boolean,
): PatchyRoute {
  const { assistantId, level } = levelFor(thread, switchOn);
  const route = patchyRoute(agent, level);
  if (thread.id !== undefined) {
    const sessionAll = route === "native" || route === "door-all";
    resolved.set(thread.id, {
      agent,
      shellFollows,
      switchOn,
      assistantId,
      sessionAll,
      generation: connectionGeneration,
      patchyAccess: reachesPatchy(route),
      knowledge: knowledgeOn(),
    });
  }
  return route;
}

/**
 * Whether a thread's last session got the other side of everything from `level`: it must be
 * detached for the level to reach it.
 */
export function sessionNeedsDetach(threadId: string, level: ReachLevel): boolean {
  const sessionAll = resolved.get(threadId)?.sessionAll;
  return sessionAll !== undefined && sessionAll !== (level === "all");
}

let outOfStep: ((assistantId: string) => void) | undefined;

/** Registered by the assistants service: brings an assistant's threads in step with its record. */
export function setOutOfStepHook(hook: typeof outOfStep): void {
  outOfStep = hook;
}

/**
 * Called as a family thread's session resolves: when its stored switch says the other side of
 * everything from the route it was given, the assistants service mirrors the record onto it.
 */
export function checkInStep(
  threadId: string | undefined,
  stored: ThreadToolOverrides | undefined,
  route: PatchyRoute,
): void {
  const assistantId = threadId === undefined ? undefined : resolved.get(threadId)?.assistantId;
  if (assistantId === undefined || route === "none") return;
  const all = route === "native" || route === "door-all";
  if (switchedOn(stored) !== all) outOfStep?.(assistantId);
}

/** Records that a thread's sessions were detached, so its next session resolves afresh. */
export function markDetached(threadId: string): void {
  const known = resolved.get(threadId);
  if (known !== undefined) resolved.set(threadId, { ...known, sessionAll: undefined });
}

/** A thread's route from its last resolution and its record now; `none` for a thread never resolved. */
export function routeForThread(threadId: string | null | undefined): PatchyRoute {
  return sessionRoute(threadId).route;
}

/** A thread's route, and whether its agent's shell follows it, for the standing instructions. */
export function sessionRoute(threadId: string | null | undefined): PatchySessionRoute {
  const known = threadId === null || threadId === undefined ? undefined : resolved.get(threadId);
  if (known === undefined) return { route: "none", shellFollows: true };
  const level =
    known.assistantId === undefined
      ? known.switchOn
        ? "all"
        : "off"
      : assistantLevel(known.assistantId, known.switchOn);
  return { route: patchyRoute(known.agent, level), shellFollows: known.shellFollows };
}

/** The threads resolved as one of this assistant's family: those that may hold a live session. */
export function familyOf(assistantId: string): ReadonlyArray<string> {
  return [...resolved].flatMap(([threadId, entry]) =>
    entry.assistantId === assistantId ? [threadId] : [],
  );
}

/** The assistant a resolved thread belongs to, if any. */
export function assistantOfThread(threadId: string): string | undefined {
  return resolved.get(threadId)?.assistantId;
}

/** Forgets every resolution and the last tool list, as a restart does, for tests. */
export function clearResolvedThreads(): void {
  resolved.clear();
  listed = undefined;
  startedAt = connectionGeneration;
}

/** A connection's tool as the door judges it: a tool that doesn't say it only reads is a change. */
export interface JudgedTool {
  readonly name: string;
  readonly annotations?: { readonly readOnlyHint?: boolean | undefined } | undefined;
}

export const isRead = (tool: JudgedTool): boolean => tool.annotations?.readOnlyHint === true;

/**
 * The door's one check, for every listing and every call: whether the calling thread's sessions may
 * use a connection through the door at all (`hidden` when its route doesn't go through the door),
 * and, given a tool, whether its reach allows it. A change below `all` is refused with a sentence
 * the agent can relay.
 */
export type DoorDecision =
  | { readonly kind: "hidden" }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "allowed"; readonly level: "read" | "all" };

export function doorDecision(
  threadId: string | null | undefined,
  connection: string,
  tool?: JudgedTool,
): DoorDecision {
  return doorDecisionFor(routeForThread(threadId), connection, tool);
}

/** The same check for a route already decided, such as one read live just before a call. */
export function doorDecisionFor(
  route: PatchyRoute,
  connection: string,
  tool?: JudgedTool,
): DoorDecision {
  // Slice 1 has one connection behind the door; outside connections bring their own records.
  if (connection !== PATCHY_MCP_SERVER_NAME) return { kind: "hidden" };
  if (route !== "door-read" && route !== "door-all") return { kind: "hidden" };
  const level = route === "door-all" ? "all" : "read";
  if (tool !== undefined && level === "read" && !isRead(tool)) {
    return {
      kind: "refused",
      message: `This assistant can read your company's tools in Patchy but not change anything, so ${tool.name} was not run and nothing changed. If the person wants it to make changes, they can give it full access to Patchy.`,
    };
  }
  return { kind: "allowed", level };
}
