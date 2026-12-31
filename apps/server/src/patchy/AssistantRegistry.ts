// Patchy prototype: what the synchronous seams (standing instructions, session tools, tools.list,
// terminals, `report`) know about assistants, kept by the assistants and schedules services. Keyed by
// thread: its conversation and its schedules' run threads are the assistant; another thread in its
// folder is not, though threads launched from one of them resolve their tools under its record.
import type { ThreadToolOverrides } from "@patchy-desktop/contracts/agentTools";
import type {
  ComposerContextRecord,
  OrchestrationMessageContext,
} from "@patchy-desktop/contracts/composerContext";
import {
  isDelegatedAppThread,
  type OrchestrationV2AppThread,
  type OrchestrationV2Run,
} from "@patchy-desktop/contracts/orchestrationV2";
import {
  type AssistantReachLevel,
  MentionedAssistant,
  PATCHY_ASSISTANT_MENTION_KIND,
  PATCHY_MCP_SERVER_NAME,
} from "@patchy-desktop/contracts/patchy";
import type { RuntimeMode } from "@patchy-desktop/contracts/providerPolicy";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { isSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import { checkRevision } from "./ScheduleCheckGate.ts";
import { cardReplyAsked } from "./AssistantRunRules.ts";

import type { RuntimePolicyResolveError } from "../orchestration-v2/RuntimePolicy.ts";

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
  /** How far it reaches each connection with a row, by name (`assistant_connection_reach`). */
  readonly connections: Readonly<Record<string, AssistantReachLevel>>;
  /** Its rendered standing context, refreshed before each of its runs; "" until first read. */
  readonly context: string;
  /** The same for a session that saves to the company's knowledge (`setSavesKnowledge`). */
  readonly savingContext?: string | undefined;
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

/** View run still reads the steps of every job on these threads. */
export const runThreadIds = () => [...runThreads.keys()];
// A scheduled task can also start a turn in an ordinary chat. Tool discovery is synchronous.
const scheduledTurns = new Map<string, string>();

export function canProposeAccess(threadId: string | undefined) {
  return threadId !== undefined && !runThreads.has(threadId) && !scheduledTurns.has(threadId);
}

export function forgetScheduledTurn(threadId: string, runId: string) {
  if (scheduledTurns.get(threadId) === runId) scheduledTurns.delete(threadId);
}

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
  for (const [id, restriction] of restrictions) {
    if (restriction.since < version) restrictions.delete(id);
  }
}

const RANK: Readonly<Record<AssistantReachLevel, number>> = { off: 0, read: 1, all: 2 };

// Lowered levels waiting for the publish that carries them: a downgrade takes effect here first, so a
// commit or a publish that fails after it leaves less reach, never more.
const restrictions = new Map<
  string,
  { readonly connections: Readonly<Record<string, AssistantReachLevel>>; readonly since: number }
>();

/**
 * Lowers an assistant's levels in memory at once, before anything that can fail; a level above the
 * record changes nothing until a publish carries it. A publish issued after `since` (the latest
 * publication number now) lifts it; one still in flight doesn't. Returns how to take it back if the
 * change is never committed.
 */
export function restrictReach(
  assistantId: string,
  connections: Readonly<Record<string, AssistantReachLevel>>,
  since: number,
): () => void {
  const previous = restrictions.get(assistantId);
  const merged = { ...previous?.connections };
  for (const [name, level] of Object.entries(connections)) {
    const held = merged[name];
    merged[name] = held !== undefined && RANK[held] < RANK[level] ? held : level;
  }
  const entry = { connections: merged, since };
  restrictions.set(assistantId, entry);
  return () => {
    if (restrictions.get(assistantId) !== entry) return;
    if (previous === undefined) restrictions.delete(assistantId);
    else restrictions.set(assistantId, previous);
  };
}

/** An assistant as the seams see it: its published record, lowered by any restriction on it. */
const restricted = (assistant: RegisteredAssistant | undefined) => {
  const restriction = assistant === undefined ? undefined : restrictions.get(assistant.id);
  if (assistant === undefined || restriction === undefined) return assistant;
  const connections = { ...assistant.connections };
  for (const [name, level] of Object.entries(restriction.connections)) {
    const held = connections[name];
    connections[name] = held !== undefined && RANK[held] < RANK[level] ? held : level;
  }
  return { ...assistant, connections };
};

/** Replaces the run threads the seams know, by the same rule as `setAssistants`. */
export function setRunThreads(version: number, threads: ReadonlyArray<RegisteredRunThread>): void {
  if (version <= runThreadsVersion) return;
  runThreadsVersion = version;
  runThreads = new Map(threads.map((thread) => [thread.threadId, thread]));
}

/** Forgets everything, for a service that stops (and tests). */
export function clearAssistants(): void {
  publishedVersion = 0;
  restrictions.clear();
  byThread = new Map();
  byId = new Map();
  savers.clear();
}

/** Forgets the run threads, for a service that stops (and tests). */
export function clearRunThreads(): void {
  scheduledTurns.clear();
  runThreadsVersion = 0;
  runThreads = new Map();
}

/** An assistant by its id, as last published; undefined once it is gone. */
export function assistantById(id: string): RegisteredAssistant | undefined {
  return restricted(byId.get(id));
}

/** The schedule's run thread this thread is, if it is one. */
export function runThreadFor(threadId: string | null | undefined): RegisteredRunThread | undefined {
  return threadId === null || threadId === undefined ? undefined : runThreads.get(threadId);
}

/** Suggestions are useful only in conversations that take replies. */
export function canSuggestPrompt(
  thread: Pick<OrchestrationV2AppThread, "id" | "lineage" | "delegatedFrom">,
): boolean {
  return !isDelegatedAppThread(thread) && runThreadFor(thread.id) === undefined;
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
  return restricted(
    byThread.get(threadId) ?? (run === undefined ? undefined : byId.get(run.assistantId)),
  );
}

/**
 * Whether this thread is the default assistant's own conversation: not one of its run threads, nor
 * a worker or chat launched from it. Only there can `make_assistant` be called.
 */
export function isDefaultConversation(threadId: string | null | undefined): boolean {
  return threadId !== null && threadId !== undefined && byThread.get(threadId)?.isDefault === true;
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

// Threads whose sessions save to the company's knowledge. By thread, not assistant: a run can be on
// another agent than its conversation, one that reaches less of Patchy or more.
const savers = new Set<string>();

/** Whether a thread's next instructions say to save to the company's knowledge. */
export function setSavesKnowledge(threadId: string, saves: boolean): void {
  if (saves) savers.add(threadId);
  else savers.delete(threadId);
}

// The send tool says its target must have no more access, so an assistant might not even try.
const MESSAGING =
  "To message another of the person's assistants, use pd_thread_send even if it has more access than you: they are asked to allow it.";

/**
 * The standing context for a session of this thread: the assistant's, and on a run thread what the
 * run is for and how it ends; "" for any other thread.
 */
export function contextForThread(threadId: string | null | undefined): string {
  const assistant = assistantForThread(threadId);
  if (assistant === undefined) return "";
  const { savingContext } = assistant;
  const context =
    savingContext !== undefined && savers.has(threadId ?? "") ? savingContext : assistant.context;
  const run = runThreadFor(threadId);
  if (run) return `${context}\n\n${MESSAGING}\n\n${run.instructions}`;
  if (!context) return "";
  return `${context}\n\nFor your own work later, even recurring checks, use propose_schedule in this conversation. Use make_assistant only when the person asks for a separate assistant. Give a time and instruction, adding a JavaScript check only when needed. Use inspect_schedules for progress and reports, stop_schedule to stop one job, or replace its plan through propose_schedule. Never install a timer yourself.\n\n${MESSAGING}`;
}

/**
 * A thread's overrides with an assistant's record over them: its rows, each connection's level (on only
 * at `all`; without one, off but for the default), other spellings of an owned name dropped. A known
 * server without a row follows settings, so one added later reaches every assistant, as it does plain
 * chat: the thread's own switch for it is dropped (earlier builds mirrored an automatic off there).
 */
export function overridesForReach(input: {
  readonly current: ThreadToolOverrides | undefined;
  readonly scopes: ReadonlyArray<AssistantScope>;
  readonly connections: Readonly<Record<string, AssistantReachLevel>>;
  readonly knownServers: ReadonlyArray<string>;
  readonly isDefault: boolean;
}): ThreadToolOverrides {
  const servers = new Map<string, boolean>([
    ...input.scopes
      .filter((scope) => scope.kind === "mcp")
      .map((scope): [string, boolean] => [scope.name, scope.enabled]),
    ...Object.entries(input.connections)
      .filter(([name]) => input.knownServers.includes(name))
      .map(([name, level]): [string, boolean] => [name, level === "all"]),
  ]);
  for (const name of input.knownServers) {
    const connection = name.toLowerCase() === PATCHY_MCP_SERVER_NAME;
    if (connection && !servers.has(name) && !input.isDefault) servers.set(name, false);
  }
  const skills = new Map<string, boolean>(
    input.scopes
      .filter((scope) => scope.kind === "skill")
      .map((scope) => [scope.name, scope.enabled]),
  );
  const merged = (
    current: Readonly<Record<string, boolean>> | undefined,
    owned: ReadonlyMap<string, boolean>,
    followSettings: ReadonlyArray<string> = [],
  ) => {
    const dropped = new Set([...owned.keys(), ...followSettings].map((name) => name.toLowerCase()));
    return {
      ...Object.fromEntries(
        Object.entries(current ?? {}).filter(([name]) => !dropped.has(name.toLowerCase())),
      ),
      ...Object.fromEntries(owned),
    };
  };
  // Patchy's own switch is mirrored on the thread by its level, so it stays the thread's.
  const mcpServers = merged(
    input.current?.mcpServers,
    servers,
    input.knownServers.filter((name) => name.toLowerCase() !== PATCHY_MCP_SERVER_NAME),
  );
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
    connections: assistant.connections,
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

/** What the base resolves a turn's policy from, as far as a run's mode needs it. */
export interface RunModeInput {
  readonly run?: OrchestrationV2Run;
  readonly messageId?: string;
  readonly thread: {
    readonly id: string;
    readonly projectId: string;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: OrchestrationV2AppThread["interactionMode"];
  };
  readonly modelSelection: { readonly instanceId: string };
}

/**
 * The mode a schedule's run may start in: never above its assistant's conversation at that moment
 * as each agent would run it; a refusal (an archived assistant) fails the start before the agent
 * gets the prompt. Registered by the schedules service; any other thread keeps its own mode.
 */
let runModeHook:
  | ((input: RunModeInput) => Effect.Effect<RuntimeMode, RuntimePolicyResolveError>)
  | undefined;

export function setRunModeHook(hook: typeof runModeHook): void {
  runModeHook = hook;
}

/** Hook: RuntimePolicy.ts, where the base resolves each turn's policy before the agent gets it. */
export const runThreadRuntimeMode = (
  input: RunModeInput,
): Effect.Effect<RuntimeMode, RuntimePolicyResolveError> =>
  runModeHook === undefined ||
  (runThreadFor(input.thread.id) === undefined &&
    checkRevision(input.messageId ?? "") === undefined)
    ? Effect.succeed(input.thread.runtimeMode)
    : runModeHook(input);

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
): Effect.Effect<string> => {
  if (message.scheduledTaskId !== undefined) scheduledTurns.set(run.threadId, run.id);
  else scheduledTurns.delete(run.threadId);
  return promptHook === undefined || assistantForThread(run.threadId) === undefined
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
};

/** A message a person sends, as the base takes it in, before it is dispatched. */
export interface AssistantMessage {
  readonly threadId: string;
  readonly messageId: string;
  readonly text: string;
  readonly createdBy?: string | undefined;
  readonly scheduledTaskId?: string | undefined;
  readonly freshContext?: boolean | undefined;
  readonly context?: OrchestrationMessageContext | undefined;
  readonly dispatchMode: { readonly type: string };
}

let intakeHook: ((message: AssistantMessage) => Effect.Effect<boolean>) | undefined;

/** Registered by the assistants service: whether a message starts its turn fresh, claimed if so. */
export function setIntakeHook(hook: typeof intakeHook): void {
  intakeHook = hook;
}

/** What a reply to a card adds to the message: a reference at its start, and its record. */
export interface CardReplyAttachment {
  readonly reference: string;
  readonly record: ComposerContextRecord;
}

interface CardReplyHooks {
  /** What a message replying to card `cardId` carries, or null when it can't (gone, replied). */
  readonly attach: (
    assistantId: string,
    messageId: string,
    cardId: string,
  ) => Effect.Effect<CardReplyAttachment | null>;
  /** The message carrying a reply was accepted (the card is then replied), or refused. */
  readonly settle: (messageId: string, accepted: boolean) => Effect.Effect<void>;
}

let replyHooks: CardReplyHooks | undefined;

/** Registered by the schedules service: replies to cards, taken from the messages carrying them. */
export function setReplyHooks(hooks: CardReplyHooks | undefined): void {
  replyHooks = hooks;
}

/**
 * Settles the card a message replied to, once the base accepted or refused it. Hook: patchyDispatch,
 * around each message a client sends to an assistant's conversation.
 */
export const settleCardReply = (messageId: string, accepted: boolean): Effect.Effect<void> =>
  replyHooks === undefined ? Effect.void : replyHooks.settle(messageId, accepted);

let mentionHook: ((assistantId: string) => Effect.Effect<string>) | undefined;

/** Registered by the assistants service: what a conversation may know of a mentioned assistant. */
export function setMentionHook(hook: typeof mentionHook): void {
  mentionHook = hook;
}

const isMentionedAssistant = Schema.is(MentionedAssistant);

/**
 * A message's `@` mentions of assistants, each record's payload swapped for what any conversation
 * may know of that assistant: its name and job (AssistantMentions.ts), never its reach or memory.
 * The thread's tools and overrides are untouched. Every person's message, any conversation's.
 */
export const withMentions = <
  M extends { readonly context?: OrchestrationMessageContext | undefined },
>(
  message: M,
): Effect.Effect<M> => {
  const hook = mentionHook;
  const context = message.context;
  if (
    hook === undefined ||
    context === undefined ||
    !context.records.some((record) => record.kind === PATCHY_ASSISTANT_MENTION_KIND)
  ) {
    return Effect.succeed(message);
  }
  return Effect.map(
    Effect.forEach(context.records, (record) =>
      record.kind === PATCHY_ASSISTANT_MENTION_KIND &&
      "payload" in record &&
      isMentionedAssistant(record.payload)
        ? Effect.map(hook(record.payload.assistantId), (text) => ({ ...record, payload: text }))
        : Effect.succeed(record),
    ),
    (records) => ({ ...message, context: { ...context, records } }),
  );
};

/** A launch's first message, with its mentions as `withMentions` has them. Hook: its launch intake. */
export const launchIntake = <
  L extends {
    readonly initialMessage?:
      | { readonly context?: OrchestrationMessageContext | undefined }
      | undefined;
  },
>(
  input: L,
): Effect.Effect<L> =>
  input.initialMessage === undefined
    ? Effect.succeed(input)
    : Effect.map(withMentions(input.initialMessage), (initialMessage) => ({
        ...input,
        initialMessage,
      }));

/**
 * A person's message: its `@` mentions of assistants worded (`withMentions`); and to an assistant's
 * conversation, started fresh when the assistants service says so, and carrying what a run reported
 * when its composer replies to that card (never a slash command); the composer's ask is never
 * passed on. Hook: ThreadMessageIntake.dispatchCommand.
 */
export const assistantIntake = <C extends AssistantMessage>(command: C): Effect.Effect<C> =>
  Effect.flatMap(withMentions(command), conversationIntake);

const conversationIntake = <C extends AssistantMessage>(command: C): Effect.Effect<C> => {
  const assistant = byThread.get(command.threadId);
  if (assistant === undefined || runThreadFor(command.threadId) !== undefined) {
    return Effect.succeed(command);
  }
  return Effect.gen(function* () {
    const fresh = intakeHook === undefined ? false : yield* intakeHook(command);
    const asked = cardReplyAsked(command.context?.records ?? []);
    const reply =
      asked.cardId === null ||
      replyHooks === undefined ||
      isSlashCommandMessage({ role: "user", text: command.text })
        ? null
        : yield* replyHooks.attach(assistant.id, command.messageId, asked.cardId);
    return {
      ...command,
      ...(fresh && command.freshContext !== true ? { freshContext: true } : {}),
      ...(asked.cardId === null || command.context === undefined
        ? {}
        : {
            text: reply === null ? command.text : `${reply.reference} ${command.text}`,
            context: {
              ...command.context,
              records: reply === null ? asked.others : [...asked.others, reply.record],
            },
          }),
    };
  });
};

const conversationLocks = new Map<string, Semaphore.Semaphore>();
const conversationLock = (threadId: string) => {
  const found = conversationLocks.get(threadId) ?? Semaphore.makeUnsafe(1);
  conversationLocks.set(threadId, found);
  return found;
};

/**
 * Dispatches a client's message to an assistant's conversation one at a time per conversation, the
 * fresh-start decision and the base's acceptance together, so the next message is decided against
 * the conversation as the last one left it. Other commands dispatch as they would.
 */
export const oneAtATime =
  (command: { readonly type: string; readonly threadId?: string }) =>
  <A, E, R>(dispatch: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    command.type !== "message.dispatch" ||
    command.threadId === undefined ||
    byThread.get(command.threadId) === undefined
      ? dispatch
      : conversationLock(command.threadId).withPermits(1)(dispatch);
