// Patchy prototype: what the synchronous seams know about assistants (an agent's standing
// instructions, a session's tools, the tools listing), kept by the assistants service. Keyed by
// each assistant's conversation thread: another thread working in its folder is not the assistant.
import type { ThreadToolOverrides } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";

export interface AssistantScope {
  readonly kind: "mcp" | "skill";
  readonly name: string;
  readonly enabled: boolean;
}

export interface RegisteredAssistant {
  readonly id: string;
  readonly isDefault: boolean;
  /** Its conversation; the key every seam looks it up by. */
  readonly threadId: string;
  /** What it reaches, as `assistant_scopes` holds it. */
  readonly scopes: ReadonlyArray<AssistantScope>;
  /** Its rendered standing context, refreshed before each of its turns; "" until first read. */
  readonly context: string;
}

let byThread = new Map<string, RegisteredAssistant>();

/** Replaces what the seams know: every assistant that has a conversation. */
export function setAssistants(assistants: ReadonlyArray<RegisteredAssistant>): void {
  byThread = new Map(assistants.map((assistant) => [assistant.threadId, assistant]));
}

/** Updates one assistant's entry, found by its conversation. */
export function updateAssistant(
  threadId: string,
  update: (assistant: RegisteredAssistant) => RegisteredAssistant,
): void {
  const current = byThread.get(threadId);
  if (current !== undefined) byThread.set(threadId, update(current));
}

export function assistantForThread(
  threadId: string | null | undefined,
): RegisteredAssistant | undefined {
  return threadId === null || threadId === undefined ? undefined : byThread.get(threadId);
}

/** The standing context for a session of this thread; "" unless it is an assistant's conversation. */
export function contextForThread(threadId: string | null | undefined): string {
  return assistantForThread(threadId)?.context ?? "";
}

/**
 * A thread's tool overrides with an assistant's record laid over them. The record owns every
 * server it has a row for, every server it doesn't know yet (off) unless it is the default
 * assistant, and every skill it has a row for; every other switch keeps the thread's value.
 */
export function overridesForReach(input: {
  readonly current: ThreadToolOverrides | undefined;
  readonly scopes: ReadonlyArray<AssistantScope>;
  readonly knownServers: ReadonlyArray<string>;
  readonly isDefault: boolean;
}): ThreadToolOverrides {
  const row = (kind: AssistantScope["kind"], name: string) =>
    input.scopes.find((scope) => scope.kind === kind && scope.name === name);
  const servers = input.knownServers.flatMap((name): Array<[string, boolean]> => {
    const scope = row("mcp", name);
    if (scope !== undefined) return [[name, scope.enabled]];
    return input.isDefault ? [] : [[name, false]];
  });
  const skills = input.scopes
    .filter((scope) => scope.kind === "skill")
    .map((scope): [string, boolean] => [scope.name, scope.enabled]);
  const mcpServers = { ...input.current?.mcpServers, ...Object.fromEntries(servers) };
  const skillSwitches = { ...input.current?.skills, ...Object.fromEntries(skills) };
  return {
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcpServers }),
    ...(Object.keys(skillSwitches).length === 0 ? {} : { skills: skillSwitches }),
  };
}

/**
 * The overrides a session of this thread resolves its tools with: an assistant's conversation gets
 * its record laid over the thread's own, so a session never gets more than the record allows,
 * whatever the thread's overrides say. Any other thread's overrides are returned as they are.
 */
export function overridesWithReach(
  threadId: string | null | undefined,
  current: ThreadToolOverrides | undefined,
  knownServers: ReadonlyArray<string>,
): ThreadToolOverrides | undefined {
  const assistant = assistantForThread(threadId);
  if (assistant === undefined) return current;
  return overridesForReach({
    current,
    scopes: assistant.scopes,
    knownServers,
    isDefault: assistant.isDefault,
  });
}

/** A prompt about to be sent on a thread, and the agent it goes to. */
export interface AssistantPrompt {
  readonly threadId: string;
  readonly driver: string;
  readonly message: { readonly createdBy: string; readonly scheduledTaskId?: string | undefined };
  readonly text: string;
}

let promptHook: ((prompt: AssistantPrompt) => Effect.Effect<string>) | undefined;

/** Registered by the assistants service: refreshes the context and adds the header. */
export function setPromptHook(hook: typeof promptHook): void {
  promptHook = hook;
}

/**
 * A run's prompt on an assistant's conversation, refreshed and headed by the assistants service;
 * any other prompt as it is. Hook: ProviderTurnStartService, once per run, before the agent builds
 * its instructions.
 */
export const assistantPrompt = (
  run: { readonly threadId: string },
  session: { readonly driver: string },
  message: AssistantPrompt["message"],
  text: string,
): Effect.Effect<string> =>
  promptHook === undefined || assistantForThread(run.threadId) === undefined
    ? Effect.succeed(text)
    : promptHook({ threadId: run.threadId, driver: session.driver, message, text });
