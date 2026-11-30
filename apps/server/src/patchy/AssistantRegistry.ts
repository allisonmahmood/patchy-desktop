// Patchy prototype: what the synchronous seams (standing instructions, session tools, tools.list,
// terminals, `report`) know about assistants, kept by the assistants and schedules services. Keyed by
// thread: its conversation and its schedules' run threads are the assistant; another thread in its
// folder is not, though threads launched from one of them resolve their tools under its record.
import type { ThreadToolOverrides } from "@patchy-desktop/contracts";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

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
  /** Its rendered standing context, refreshed before each of its runs; "" until first read. */
  readonly context: string;
}

let byThread = new Map<string, RegisteredAssistant>();
let byId = new Map<string, RegisteredAssistant>();
let publishedVersion = 0;

/** A schedule's run thread: each run on it is a quiet session that is the assistant. */
export interface RegisteredRunThread {
  readonly threadId: string;
  readonly assistantId: string;
  readonly scheduleId: string;
  /** What a run is for and how it ends, added to the assistant's standing context. */
  readonly instructions: string;
}

let runThreads = new Map<string, RegisteredRunThread>();
let runThreadsVersion = 0;

/**
 * Replaces what the seams know with one consistent snapshot. A snapshot older than the one already
 * published is ignored, so publications that finish out of order never step back.
 */
export function setAssistants(
  version: number,
  assistants: ReadonlyArray<RegisteredAssistant>,
): void {
  if (version <= publishedVersion) return;
  publishedVersion = version;
  byThread = new Map(assistants.map((assistant) => [assistant.threadId, assistant]));
  byId = new Map(assistants.map((assistant) => [assistant.id, assistant]));
}

/** Replaces the run threads the seams know, by the same rule as `setAssistants`. */
export function setRunThreads(version: number, threads: ReadonlyArray<RegisteredRunThread>): void {
  if (version <= runThreadsVersion) return;
  runThreadsVersion = version;
  runThreads = new Map(threads.map((thread) => [thread.threadId, thread]));
}

/** Forgets everything, for a service that stops (and tests). */
export function clearAssistants(): void {
  publishedVersion = 0;
  byThread = new Map();
  byId = new Map();
}

/** Forgets the run threads, for a service that stops (and tests). */
export function clearRunThreads(): void {
  runThreadsVersion = 0;
  runThreads = new Map();
}

/** The schedule's run thread this thread is, if it is one. */
export function runThreadFor(threadId: string | null | undefined): RegisteredRunThread | undefined {
  return threadId === null || threadId === undefined ? undefined : runThreads.get(threadId);
}

/**
 * The assistant this thread is: its conversation, or one of its schedules' run threads. Only these
 * get the assistant's identity.
 */
export function assistantForThread(
  threadId: string | null | undefined,
): RegisteredAssistant | undefined {
  if (threadId === null || threadId === undefined) return undefined;
  const run = runThreads.get(threadId);
  return byThread.get(threadId) ?? (run === undefined ? undefined : byId.get(run.assistantId));
}

/** A thread as the base records it: enough to tell which family it belongs to. */
export interface ThreadInFamily {
  readonly id?: string | undefined;
  readonly lineage?:
    | { readonly parentThreadId?: string | null; readonly rootThreadId?: string | undefined }
    | undefined;
}

/**
 * The assistant whose record a thread's tools follow: its own conversation, or a worker, delegated
 * task, fork or side chat launched from it, at any depth (traced by the lineage the base records,
 * its parent and its family's root).
 */
export function assistantForTools(
  thread: ThreadInFamily | undefined,
): RegisteredAssistant | undefined {
  if (thread === undefined) return undefined;
  return (
    assistantForThread(thread.id) ??
    assistantForThread(thread.lineage?.parentThreadId) ??
    assistantForThread(thread.lineage?.rootThreadId)
  );
}

/**
 * The standing context for a session of this thread: the assistant's, and on a run thread what the
 * run is for and how it ends; "" for any other thread.
 */
export function contextForThread(threadId: string | null | undefined): string {
  const assistant = assistantForThread(threadId);
  if (assistant === undefined) return "";
  const run = runThreadFor(threadId);
  return run === undefined ? assistant.context : `${assistant.context}\n\n${run.instructions}`;
}

/**
 * A thread's overrides with an assistant's record laid over them. The record owns the servers and
 * skills it has rows for, and (unless it is the default) every server it doesn't know yet, as off.
 * The base matches names ignoring case, so a switch spelling an owned name differently is dropped.
 */
export function overridesForReach(input: {
  readonly current: ThreadToolOverrides | undefined;
  readonly scopes: ReadonlyArray<AssistantScope>;
  readonly knownServers: ReadonlyArray<string>;
  readonly isDefault: boolean;
}): ThreadToolOverrides {
  const row = (kind: AssistantScope["kind"], name: string) =>
    input.scopes.find((scope) => scope.kind === kind && scope.name === name);
  const servers = new Map<string, boolean>(
    input.scopes
      .filter((scope) => scope.kind === "mcp")
      .map((scope) => [scope.name, scope.enabled]),
  );
  for (const name of input.knownServers) {
    if (row("mcp", name) === undefined && !input.isDefault) servers.set(name, false);
  }
  const skills = new Map<string, boolean>(
    input.scopes
      .filter((scope) => scope.kind === "skill")
      .map((scope) => [scope.name, scope.enabled]),
  );
  const merged = (
    current: Readonly<Record<string, boolean>> | undefined,
    owned: ReadonlyMap<string, boolean>,
  ) => {
    const ownedNames = new Set([...owned.keys()].map((name) => name.toLowerCase()));
    return {
      ...Object.fromEntries(
        Object.entries(current ?? {}).filter(([name]) => !ownedNames.has(name.toLowerCase())),
      ),
      ...Object.fromEntries(owned),
    };
  };
  const mcpServers = merged(input.current?.mcpServers, servers);
  const skillSwitches = merged(input.current?.skills, skills);
  return {
    ...(Object.keys(mcpServers).length === 0 ? {} : { mcpServers }),
    ...(Object.keys(skillSwitches).length === 0 ? {} : { skills: skillSwitches }),
  };
}

/**
 * The overrides a session of this thread resolves its tools with: an assistant's conversation, and
 * any thread launched from it, gets the assistant's record laid over the thread's own, so a session
 * never gets more than the record allows, whatever the thread's overrides say (a child copies its
 * parent's raw overrides at launch). Any other thread's overrides are returned as they are.
 */
export function overridesWithReach(
  thread: ThreadInFamily | undefined,
  current: ThreadToolOverrides | undefined,
  knownServers: ReadonlyArray<string>,
): ThreadToolOverrides | undefined {
  const assistant = assistantForTools(thread);
  if (assistant === undefined) return current;
  return overridesForReach({
    current,
    scopes: assistant.scopes,
    knownServers,
    isDefault: assistant.isDefault,
  });
}

/** What a scheduled run reports at its end, from the `report` tool. */
export interface RunReport {
  readonly summary: string;
  readonly needsAttention: boolean;
}

let reportHook:
  | ((threadId: string, report: RunReport) => Effect.Effect<string, string>)
  | undefined;

/** Registered by the schedules service: records a run thread's report. */
export function setReportHook(hook: typeof reportHook): void {
  reportHook = hook;
}

/**
 * Records a report from a session of this thread; refused (with a sentence for the agent) unless the
 * thread is a schedule's run thread. Hook: the `report` tool (PatchyReportTool.ts).
 */
export const reportForThread = (
  threadId: string,
  report: RunReport,
): Effect.Effect<string, string> =>
  reportHook === undefined || runThreadFor(threadId) === undefined
    ? Effect.fail("report only works in a scheduled run. Here, just answer in the conversation.")
    : reportHook(threadId, report);

/** A run's prompt about to be sent on a thread, and the agent it goes to. */
export interface AssistantPrompt {
  readonly threadId: string;
  readonly runId: string;
  /** The message the run answers. */
  readonly messageId: string | undefined;
  /** The run starts a fresh session, without the conversation's earlier messages. */
  readonly fresh: boolean;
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
  run: {
    readonly id: string;
    readonly threadId: string;
    readonly userMessageId?: string | undefined;
    readonly freshContext?: boolean | undefined;
  },
  session: { readonly driver: string },
  message: AssistantPrompt["message"],
  text: string,
): Effect.Effect<string> =>
  promptHook === undefined || assistantForThread(run.threadId) === undefined
    ? Effect.succeed(text)
    : promptHook({
        threadId: run.threadId,
        runId: run.id,
        messageId: run.userMessageId,
        fresh: run.freshContext === true,
        driver: session.driver,
        message,
        text,
      });

/** A message a person sends, as the base takes it in, before it is dispatched. */
export interface AssistantMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly createdBy?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly freshContext?: boolean | undefined;
  readonly dispatchMode: { readonly type: string };
}

let intakeHook: ((message: AssistantMessage) => Effect.Effect<boolean>) | undefined;
let refusedHook:
  | ((message: { readonly threadId: string; readonly messageId: string }) => Effect.Effect<boolean>)
  | undefined;

/**
 * Registered by the assistants service: `intake` says whether a message starts its turn fresh,
 * claiming the fresh start if so; `refused` takes back a claim the base refused and says whether the
 * base never took the message, so it can go again as written.
 */
export function setIntakeHooks(
  hooks: { readonly intake: typeof intakeHook; readonly refused: typeof refusedHook } | undefined,
): void {
  intakeHook = hooks?.intake;
  refusedHook = hooks?.refused;
}

// Messages this layer made fresh, and those to send again as written after a refusal, by id.
const madeFresh = new Set<string>();
const sendAsWritten = new Set<string>();

/**
 * A person's message to an assistant's conversation (not a run thread), starting a fresh session in
 * the same conversation when the assistants service says so; any other message as it is. Hook:
 * ThreadMessageIntake.dispatchCommand, for each message a client sends.
 */
export const assistantIntake = <C extends AssistantMessage>(command: C): Effect.Effect<C> =>
  intakeHook === undefined ||
  byThread.get(command.threadId) === undefined ||
  runThreadFor(command.threadId) !== undefined ||
  sendAsWritten.has(command.messageId)
    ? Effect.succeed(command)
    : Effect.map(intakeHook(command), (fresh) => {
        if (!fresh || command.freshContext === true) return command;
        madeFresh.add(command.messageId);
        return { ...command, freshContext: true };
      });

const conversationLocks = new Map<string, Semaphore.Semaphore>();
const conversationLock = (threadId: string) => {
  const found = conversationLocks.get(threadId) ?? Semaphore.makeUnsafe(1);
  conversationLocks.set(threadId, found);
  return found;
};

/**
 * Dispatches a client's message to an assistant's conversation one at a time per conversation, the
 * fresh-start decision and the base's acceptance together, so the next message is decided against
 * the conversation as the last one left it. A fresh start this layer added that the base refuses is
 * taken back, and the message goes again as written. Other commands dispatch as they would.
 */
export const withFreshFallback =
  (command: { readonly type: string; readonly threadId?: string; readonly messageId?: string }) =>
  <A, E, R>(dispatch: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const { threadId, messageId } = command;
    if (
      command.type !== "message.dispatch" ||
      threadId === undefined ||
      messageId === undefined ||
      byThread.get(threadId) === undefined
    ) {
      return dispatch;
    }
    const again = (error: E): Effect.Effect<A, E, R> =>
      !madeFresh.has(messageId) || refusedHook === undefined
        ? Effect.fail(error)
        : refusedHook({ threadId, messageId }).pipe(
            Effect.flatMap((asWritten) =>
              asWritten
                ? Effect.sync(() => sendAsWritten.add(messageId)).pipe(Effect.andThen(dispatch))
                : Effect.fail(error),
            ),
          );
    return conversationLock(threadId)
      .withPermits(1)(dispatch.pipe(Effect.catch(again)))
      .pipe(
        Effect.ensuring(
          Effect.sync(() => {
            madeFresh.delete(messageId);
            sendAsWritten.delete(messageId);
          }),
        ),
      );
  };
