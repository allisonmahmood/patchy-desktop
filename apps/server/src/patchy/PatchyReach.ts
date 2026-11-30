// Patchy prototype: how a thread reaches Patchy, decided here and nowhere else: its session's tools,
// its instructions (through PatchySession.route), its terminals and every door listing and call ask.
// A server handed to an agent can't be limited to reads, so Patchy is the agent's own server only at
// `all` on an agent that takes one; otherwise it goes through the apps door.
import {
  type AssistantReachLevel,
  PATCHY_MCP_SERVER_NAME,
  type ProviderInstanceId,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";

import type { PatchyRoute } from "@patchy-desktop/provider-core/server/patchy";

import { assistantForTools, type ThreadInFamily } from "./AssistantRegistry.ts";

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

/** A thread's own Patchy switch as its overrides say: on unless they turn `patchy` off, in any spelling. */
export const switchedOn = (overrides: ThreadToolOverrides | undefined): boolean =>
  !Object.entries(overrides?.mcpServers ?? {}).some(
    ([name, on]) => name.toLowerCase() === PATCHY_MCP_SERVER_NAME && !on,
  );

/**
 * How far a thread reaches Patchy: its assistant's record (no row: the default follows the switch,
 * others are off), or for any other thread its switch, everything unless off. `switchOn` is the
 * switch as its session's tools resolved it, a project's included; by default its overrides alone.
 */
export function reachLevel(
  thread: ThreadInFamily & { readonly toolOverrides?: ThreadToolOverrides | undefined },
  switchOn: boolean = switchedOn(thread.toolOverrides),
): ReachLevel {
  const own: ReachLevel = switchOn ? "all" : "off";
  const assistant = assistantForTools(thread);
  if (assistant === undefined) return own;
  return assistant.connections[PATCHY_MCP_SERVER_NAME] ?? (assistant.isDefault ? own : "off");
}

/** The route from what the agent can take and the thread's reach. */
export function patchyRoute(agent: AgentReach, level: ReachLevel): PatchyRoute {
  if (agent === "none") return "none";
  if (level === "off") return "off";
  if (agent === "native" && level === "all") return "native";
  return level === "all" ? "door-all" : "door-read";
}

/** What a thread's sessions were last resolved with: its family, its agent and its switch. */
interface ResolvedThread {
  readonly thread: ThreadInFamily;
  readonly agent: AgentReach;
  readonly switchOn: boolean;
}

// Written each time a thread's session tools are resolved, which happens before its session gets the
// app server's credential, so every caller of the door is here. The record itself is read live.
const resolved = new Map<string, ResolvedThread>();

/**
 * Decides a thread's route as its session's tools are resolved, and keeps what it was decided from
 * for the seams that know only the thread's id. `agent` is `none` while not connected; `switchOn`
 * is whether the shared resolution, record included, leaves `patchy` on.
 */
export function decideRoute(
  thread: ThreadInFamily,
  agent: AgentReach,
  switchOn: boolean,
): PatchyRoute {
  const { id, lineage } = thread;
  if (id !== undefined) resolved.set(id, { thread: { id, lineage }, agent, switchOn });
  return patchyRoute(agent, reachLevel(thread, switchOn));
}

/** A thread's route from its last resolution and its record now; `none` for a thread never resolved. */
export function routeForThread(threadId: string | null | undefined): PatchyRoute {
  const known = threadId === null || threadId === undefined ? undefined : resolved.get(threadId);
  return known === undefined
    ? "none"
    : patchyRoute(known.agent, reachLevel(known.thread, known.switchOn));
}

/** Forgets every resolution, for tests. */
export function clearResolvedThreads(): void {
  resolved.clear();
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
  // Slice 1 has one connection behind the door; outside connections bring their own records.
  if (connection !== PATCHY_MCP_SERVER_NAME) return { kind: "hidden" };
  const route = routeForThread(threadId);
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
