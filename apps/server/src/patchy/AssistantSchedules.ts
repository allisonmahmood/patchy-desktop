// Patchy prototype: an assistant's schedules, runs and cards. A schedule is a row here, a base task
// that fires it (`fresh_session`) and its run thread, registered as the assistant before launch. The
// base records success at dispatch and keeps no history, so outcomes, cards, timeouts and misses come
// from its events here; each change is announced (`changes`), so clients never ask on a timer.
import {
  CommandId,
  MessageId,
  ProjectId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@patchy-desktop/contracts/baseSchemas";
import { ModelSelection } from "@patchy-desktop/contracts/modelSelection";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@patchy-desktop/contracts/orchestrationV2";
import {
  assistantBackgroundMode,
  type AssistantCard,
  type AssistantCheck,
  type ApprovedAssistantCheck,
  type AssistantRun,
  type AssistantRunStep,
  type AssistantSchedule,
  type AssistantScheduleList,
  AssistantScheduleWhen,
  type CreateAssistantScheduleInput,
  DEFAULT_RUN_TIMEOUT_MINUTES,
  isInstant,
  type ListAssistantCardsInput,
  type ListAssistantRunsInput,
  PatchyAssistantError,
  type RunAssistantScheduleNowInput,
  type UpdateAssistantScheduleInput,
} from "@patchy-desktop/contracts/patchy";
import { ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import {
  isRuntimeModeAbove,
  type ProviderRequestKind,
  type RuntimeMode,
} from "@patchy-desktop/contracts/providerPolicy";
import { type ScheduledTask, ScheduledTaskError } from "@patchy-desktop/contracts/scheduledTask";
import * as IdAllocator from "@patchy-desktop/provider-core/server/IdAllocator";
import { latestRootProviderFailure } from "@patchy-desktop/shared/orchestrationV2ThreadError";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  providerRuntimeMode,
  RuntimePolicyResolveError,
} from "../orchestration-v2/RuntimePolicy.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import { isSameSchedule, nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import { forkParked } from "../serverActivation.ts";
import { ASSISTANTS_DIR, assistantFolder, readAssistantSkills } from "./AssistantContext.ts";
import {
  type RunModeInput,
  type RunReport,
  assistantForThread,
  clearRunThreads,
  runThreadFor,
  setReplyHooks,
  setReportHook,
  setRunModeHook,
  setRunThreads,
} from "./AssistantRegistry.ts";
import {
  CARD_STATUSES,
  cardReplyAttachment,
  cleanSummary,
  defaultTitle,
  hasWorkingDelegates,
  missedSince,
  renderCardReplyContext,
  renderRunInstructions,
  renderRunPrompt,
  runMove,
  runSteps,
  STILL_WORKING,
} from "./AssistantRunRules.ts";
import { visibleCheck } from "./AssistantProposal.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import * as Watchman from "./Watchman.ts";
import type { ToolQuery, ScheduleTools } from "./WatchmanConnections.ts";
import { hold } from "./WatchmanSandbox.ts";
import { limitRecoveryCommand } from "../orchestration-v2/usageLimitRecovery.ts";
import {
  checkRevision,
  previousAttemptId,
  unsentRetry,
  type GateResult,
} from "./ScheduleCheckGate.ts";
import { setScheduleBoundThreads } from "./PatchyRecent.ts";

/** The base task a schedule's id names: the create's idempotency key, so a replay rewrites it. */
const TASK_COMMAND_PREFIX = "patchy-schedule:";
const taskIdOf = (scheduleId: string) =>
  ScheduledTasks.scheduledTaskIdForCommand(CommandId.make(`${TASK_COMMAND_PREFIX}${scheduleId}`));
const OUR_TASK_PREFIX = taskIdOf("");
// Only an explicit check from this service can run an approved script by hand.
class ManualCheckRevision extends Context.Reference<number | null>("patchy/ManualCheckRevision", {
  defaultValue: () => null,
}) {}
const DEFAULT_RUNS_LISTED = 10;
/** Runs kept per schedule; a card not yet acknowledged is kept whatever its age. */
const KEPT_RUNS = 200;
const TERMINAL_BASE_RUN = new Set([
  "completed",
  "interrupted",
  "failed",
  "cancelled",
  "rolled_back",
]);
/** How long a failing check may wait for its next slot to work before the person hears of it. */
const CHECK_GRACE_MS = 30 * 60_000;
/** With no slot that soon, how long until it is tried once more. */
const CHECK_RETRY_MS = 60_000;
/** How often runs past their time limit are looked for; limits are whole minutes. */
const LATE_RUN_CHECK = "15 seconds";

const approvalWaits = {
  command: "approval to run a command",
  "file-read": "approval to read a file",
  "file-change": "approval to change a file",
  "mcp-elicitation": "a response to an app request",
  permission: "permission to continue",
} satisfies Record<ProviderRequestKind, string>;

const isTaskError = Schema.is(ScheduledTaskError);
const sameModel = Schema.toEquivalence(ModelSelection);
const decodeModel = Schema.decodeUnknownSync(Schema.fromJsonString(ModelSelection));
const backgroundModel = (row: AssistantRow, conversation: OrchestrationV2AppThread) =>
  row.background_model_json === null
    ? conversation.modelSelection
    : decodeModel(row.background_model_json);
const decodeWhen = Schema.decodeUnknownSync(Schema.fromJsonString(AssistantScheduleWhen));
const encodeWhen = Schema.encodeSync(Schema.fromJsonString(AssistantScheduleWhen));

interface LinkRow {
  readonly check_json: string | null;
  readonly check_state_json: string | null;
  readonly revision: number;
  readonly id: string;
  readonly assistant_id: string;
  readonly task_id: string;
  readonly run_thread_id: string | null;
  readonly title: string;
  readonly when_json: string;
  readonly skill: string | null;
  readonly instruction: string | null;
  readonly timeout_minutes: number;
  readonly enabled: number;
  readonly created_at: string;
  readonly expected_at: string | null;
  readonly deleted_at: string | null;
}

interface RunRow {
  readonly id: string;
  readonly schedule_id: string;
  readonly assistant_id: string;
  readonly run_thread_id: string;
  readonly base_run_id: string | null;
  readonly origin_run_id: string | null;
  readonly resume_at: string | null;
  readonly trigger: AssistantRun["trigger"];
  readonly status: AssistantRun["status"];
  readonly started_at: string;
  readonly time_limit_minutes: number | null;
  readonly waiting_since: string | null;
  readonly stop_requested: "cancelled" | "timed_out" | null;
  readonly finished_at: string | null;
  readonly summary: string | null;
  readonly error: string | null;
  readonly missed_count: number | null;
  readonly missed_last_at: string | null;
  readonly card: number;
  readonly acknowledged_at: string | null;
  /** Its schedule's title when it ran (`schedule_title`), else the schedule's as it is now. */
  readonly title: string;
}

/** What the schedules read of an assistant's own row. */
interface AssistantRow {
  readonly background_model_json: string | null;
  readonly background_runtime_mode: RuntimeMode | null;
  readonly watchman_model_json: string | null;
  readonly id: string;
  readonly name: string;
  readonly project_id: string | null;
  readonly thread_id: string | null;
  readonly archived_at: string | null;
}

const describe = (cause: unknown) =>
  typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : String(cause);

const failed = (what: string) => (cause: unknown) =>
  new PatchyAssistantError({ reason: "failed", message: `${what}: ${describe(cause)}` });

const refused = (reason: "not_found" | "archived" | "busy" | "invalid", message: string) =>
  new PatchyAssistantError({ reason, message });

const toRun = (row: RunRow): AssistantRun => ({
  id: row.id,
  scheduleId: row.schedule_id,
  assistantId: row.assistant_id,
  scheduleTitle: row.title,
  runThreadId: ThreadId.make(row.run_thread_id),
  baseRunId: row.base_run_id === null ? null : RunId.make(row.base_run_id),
  trigger: row.trigger,
  // Asked to stop, it is `stopping` until the agent has.
  status:
    row.stop_requested !== null && (row.status === "running" || row.status === "waiting")
      ? "stopping"
      : row.status,
  startedAt: row.started_at,
  waitingSince: row.waiting_since,
  ...(row.resume_at && !row.stop_requested ? { resumeAt: row.resume_at } : {}),
  finishedAt: row.finished_at,
  summary: row.summary,
  error: row.error,
  timeLimitMinutes: row.time_limit_minutes,
  missedCount: row.missed_count,
  missedLastAt: row.missed_last_at,
});

const toCard = (row: RunRow): AssistantCard => ({
  id: row.id,
  assistantId: row.assistant_id,
  scheduleId: row.schedule_id,
  scheduleTitle: row.title,
  runThreadId: ThreadId.make(row.run_thread_id),
  baseRunId: row.base_run_id === null ? null : RunId.make(row.base_run_id),
  kind: row.status as AssistantCard["kind"],
  summary: row.summary,
  error: row.error,
  ranAt: row.started_at,
  finishedAt: row.finished_at ?? row.started_at,
  acknowledgedAt: row.acknowledged_at,
});

const runThreadTitle = (assistant: Pick<AssistantRow, "name">, link: Pick<LinkRow, "title">) =>
  `${assistant.name} · ${link.title}`;

/** What a Run now card showed: the run it was about, or the missed record exactly as listed. */
type RunNowSeen = Omit<RunAssistantScheduleNowInput, "id">;

/**
 * Whether the base holds a run on the run thread newer than `card`, which our history hasn't caught
 * up with yet: one after the card's own base run, or (a card for a run that never started) one
 * requested after it.
 */
const newerBaseRun = (
  card: AssistantRun,
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "ordinal" | "requestedAt">>,
) => {
  const own = card.baseRunId === null ? undefined : runs.find((run) => run.id === card.baseRunId);
  const since = DateTime.toEpochMillis(DateTime.makeUnsafe(card.startedAt));
  return runs.some((run) =>
    own === undefined
      ? DateTime.toEpochMillis(run.requestedAt) > since
      : run.id !== own.id && run.ordinal > own.ordinal,
  );
};

const jobOf = (link: Pick<LinkRow, "title" | "skill" | "instruction" | "timeout_minutes">) => ({
  title: link.title,
  skill: link.skill,
  instruction: link.instruction,
  timeoutMinutes: link.timeout_minutes,
});

export class AssistantSchedules extends Context.Service<
  AssistantSchedules,
  {
    readonly models: (assistantId: string) => Effect.Effect<
      {
        readonly chat: ModelSelection;
        readonly background: ModelSelection;
        readonly watchman: ModelSelection | null;
      },
      PatchyAssistantError
    >;
    readonly stop: (
      assistantId: string,
      id: string,
    ) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    readonly replace: (
      assistantId: string,
      input: UpdateAssistantScheduleInput & { readonly ifRevision: number },
      check: ApprovedAssistantCheck | undefined,
    ) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    readonly prepareCheck: (
      assistantId: string,
      check: AssistantCheck,
    ) => Effect.Effect<ApprovedAssistantCheck, PatchyAssistantError>;
    readonly listTools: (
      assistantId: string,
      query: typeof ToolQuery.Type,
    ) => Effect.Effect<typeof ScheduleTools.Type, PatchyAssistantError>;
    readonly syncModels: (assistantId: string) => Effect.Effect<void, PatchyAssistantError>;
    /** Without an assistant, every assistant's schedules. */
    readonly list: (
      assistantId?: string,
    ) => Effect.Effect<AssistantScheduleList, PatchyAssistantError>;
    readonly create: (
      input: CreateAssistantScheduleInput,
    ) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    readonly update: (
      input: UpdateAssistantScheduleInput,
    ) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    readonly pause: (id: string) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    /** Refused while the assistant is archived. */
    readonly resume: (id: string) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    /** Its active run is cancelled, its task deleted, its run thread archived, its rows removed. */
    readonly remove: (id: string) => Effect.Effect<void, PatchyAssistantError>;
    /**
     * Refused (`busy`) while a run of it is going, and (`invalid`) when what the person saw has
     * changed: its newest run, ours or the base's, is no longer `ifLastRun`, or its open missed
     * record is no longer exactly `ifMissed`. A paused schedule still runs by hand.
     */
    readonly runNow: (
      id: string,
      seen?: RunNowSeen,
    ) => Effect.Effect<AssistantSchedule, PatchyAssistantError>;
    readonly listRuns: (input: ListAssistantRunsInput) => Effect.Effect<
      {
        readonly runs: ReadonlyArray<AssistantRun>;
        readonly missed: ReadonlyArray<AssistantMissedFor>;
      },
      PatchyAssistantError
    >;
    /** A running or waiting run: stopped, and recorded as cancelled. */
    readonly cancelRun: (id: string) => Effect.Effect<AssistantRun, PatchyAssistantError>;
    readonly listCards: (
      input: ListAssistantCardsInput,
    ) => Effect.Effect<ReadonlyArray<AssistantCard>, PatchyAssistantError>;
    readonly acknowledgeCard: (id: string) => Effect.Effect<AssistantCard, PatchyAssistantError>;
    readonly cardReplyContext: (id: string) => Effect.Effect<string, PatchyAssistantError>;
    /** What a run did, read only, in order (`runSteps`); none for a run that never started. */
    readonly runSteps: (
      id: string,
    ) => Effect.Effect<ReadonlyArray<AssistantRunStep>, PatchyAssistantError>;
    /** A number that moves on every change to a schedule, a run or a card: now, then on each. */
    readonly changes: Stream.Stream<number>;
    /** Moves `changes` for a change kept elsewhere (a proposal's card, AssistantProposals.ts). */
    readonly announce: Effect.Effect<void>;
    readonly runThreads: Effect.Effect<
      ReadonlyArray<{
        readonly threadId: ThreadId;
        readonly assistantId: string;
        readonly scheduleId: string;
      }>,
      PatchyAssistantError
    >;
    /**
     * For an archive: every schedule of the assistant paused, and its runs in progress cancelled as
     * Cancel does; a restore leaves them paused.
     */
    readonly pauseAll: (assistantId: string) => Effect.Effect<void, PatchyAssistantError>;
    /**
     * Before a delete touches anything: refused while work any of the assistant's run threads
     * delegated still acts. It only reads.
     */
    readonly refuseWhileWorking: (assistantId: string) => Effect.Effect<void, PatchyAssistantError>;
    /** For a delete: every schedule of the assistant removed, as `remove` does. */
    readonly removeAll: (assistantId: string) => Effect.Effect<void, PatchyAssistantError>;
    /**
     * The start-up repair: a schedule's missing run thread or task made again (never a once task
     * whose time has passed), a delete a crash interrupted finished, a task of ours without a
     * schedule deleted, an archived assistant's tasks paused, and runs a crash left going settled.
     */
    readonly repair: Effect.Effect<void>;
    /** Done once the start-up repair has run and runs and tasks are followed. */
    readonly started: Effect.Effect<void>;
  }
>()("patchy-desktop/patchy/AssistantSchedules") {}

export interface AssistantMissedFor {
  readonly scheduleId: string;
  readonly runId: string;
  readonly firstAt: string;
  readonly lastAt: string;
  readonly count: number;
}

const make = Effect.gen(function* () {
  const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const tasks = yield* ScheduledTasks.ScheduledTaskService;
  const watchman = yield* Watchman.make;
  const threadLaunch = yield* ThreadLaunch.ThreadLaunchService;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const { managedPolicy } = yield* ServerSettings.ServerSettingsService;
  const ids = yield* IdAllocator.IdAllocatorV2;

  const root = path.join(config.baseDir, ASSISTANTS_DIR);

  // Delegated work inherits the stored thread mode. Apply provider limits when writing it
  // as well as when a queued turn starts, when either provider or the chat may have changed.
  const backgroundMode = Effect.fn("AssistantSchedules.backgroundMode")(function* (
    assistant: AssistantRow,
    conversation: OrchestrationV2AppThread,
    jobId: string,
    thread?: RunModeInput["thread"],
  ) {
    const known = yield* providers.getProviders;
    const chat = known.find((agent) => agent.instanceId === conversation.modelSelection.instanceId);
    const job = known.find((agent) => agent.instanceId === jobId);
    if (!chat || !job) return "approval-required" as const;
    const scanCwd = path.join(root, assistant.id);
    const chatLimits = yield* providers.runtimeModeLimits({ instanceId: chat.instanceId, scanCwd });
    const chatMode = providerRuntimeMode(conversation.runtimeMode, chat.supportedRuntimeModes);
    const mode = assistantBackgroundMode({
      chat: chatLimits.some((limit) => limit.mode === chatMode) ? "approval-required" : chatMode,
      choice: assistant.background_runtime_mode,
      differentProvider: chat.instanceId !== job.instanceId,
      plan: conversation.interactionMode === "plan" || thread?.interactionMode === "plan",
      ...(thread && { stored: thread.runtimeMode }),
    });
    if (
      mode === "approval-required" ||
      isRuntimeModeAbove(mode, managedPolicy?.limits?.maxRuntimeMode)
    )
      return "approval-required" as const;
    const jobLimits =
      chat === job
        ? chatLimits
        : yield* providers.runtimeModeLimits({ instanceId: job.instanceId, scanCwd });
    return jobLimits.some((limit) => limit.mode === mode)
      ? ("approval-required" as const)
      : providerRuntimeMode(mode, job.supportedRuntimeModes);
  });

  const dbFailed = failed("Patchy's assistants database could not be read or written");
  // The base refuses a once time that has passed, and the like, in words meant for people; a
  // refusal with a cause underneath is a failure to read or write.
  const taskFailed = (cause: unknown) =>
    isTaskError(cause) && cause.cause === undefined
      ? refused("invalid", cause.message)
      : failed("The schedule's trigger could not be saved")(cause);

  // Every change to a schedule's existence or its task (create, edit, pause, resume, delete, the
  // repair, the miss check) holds this one lock. Runs are recorded with guarded single statements.
  const bookkeeping = yield* Semaphore.make(1);
  const locked = <A, E, R>(effect: Effect.Effect<A, E, R>) => bookkeeping.withPermits(1)(effect);
  // Why a schedule's last repair failed, for the client; cleared by one that works.
  const problems = new Map<string, string>();
  const loggedOffCalendar = new Set<string>();
  let publication = 0;

  // Clients follow `changes` and ask again on each; every write below announces itself.
  const listeners = new Set<(version: number) => void>();
  let activity = 0;
  const changed = Effect.sync(() => {
    activity += 1;
    for (const listener of listeners) listener(activity);
  });
  const announced = <A, E, R>(write: Effect.Effect<A, E, R>) => Effect.tap(write, () => changed);
  const changes = Stream.callback<number>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const listener = (version: number) => void Queue.offerUnsafe(queue, version);
          listeners.add(listener);
          listener(activity);
          return listener;
        }),
        (listener) => Effect.sync(() => listeners.delete(listener)),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );
  // The card each message being taken in replies to, by message, until the base accepts or refuses it.
  const replying = new Map<string, string>();

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const uuid = random.uuidV4().pipe(Effect.orDie);

  const links = sql<LinkRow>`SELECT * FROM assistant_schedule_links ORDER BY created_at, id`.pipe(
    Effect.mapError(dbFailed),
  );
  const findLink = (id: string) =>
    sql<LinkRow>`SELECT * FROM assistant_schedule_links WHERE id = ${id}`.pipe(
      Effect.mapError(dbFailed),
      Effect.map((found) => found[0]),
    );
  const requireLink = (id: string) =>
    findLink(id).pipe(
      Effect.filterOrFail(
        (link): link is LinkRow => link !== undefined && link.deleted_at === null,
        () => refused("not_found", `No schedule has the id ${id}.`),
      ),
    );
  const findAssistant = (id: string) =>
    sql<AssistantRow>`
      SELECT id, name, project_id, thread_id, archived_at, background_model_json, background_runtime_mode, watchman_model_json FROM assistants WHERE id = ${id}
    `.pipe(
      Effect.mapError(dbFailed),
      Effect.map((found) => found[0]),
    );
  const requireAssistant = (id: string) =>
    findAssistant(id).pipe(
      Effect.filterOrFail(
        (row): row is AssistantRow => row !== undefined,
        () => refused("not_found", `No assistant has the id ${id}.`),
      ),
    );
  const refuseArchived = (assistant: AssistantRow) =>
    assistant.archived_at === null
      ? Effect.void
      : Effect.fail(refused("archived", "The assistant is archived: restore it first."));

  const runRows = (where: Statement.Fragment) =>
    sql<RunRow>`
      SELECT r.*, COALESCE(r.schedule_title, l.title) AS title FROM assistant_runs r JOIN assistant_schedule_links l ON l.id = r.schedule_id
      WHERE ${where} ORDER BY r.started_at DESC, r.rowid DESC
    `.pipe(Effect.mapError(dbFailed));
  const findRun = (id: string) => runRows(sql`r.id = ${id}`).pipe(Effect.map((found) => found[0]));
  const requireRun = (id: string) =>
    findRun(id).pipe(
      Effect.filterOrFail(
        (row): row is RunRow => row !== undefined,
        () => refused("not_found", `No run has the id ${id}.`),
      ),
    );

  /** Tells the seams which threads are run threads, and what their runs are for. */
  const publish = Effect.gen(function* () {
    publication += 1;
    const version = publication;
    const all = yield* links;
    setRunThreads(
      version,
      all.flatMap((link) =>
        link.run_thread_id === null
          ? []
          : [
              {
                threadId: link.run_thread_id,
                assistantId: link.assistant_id,
                scheduleId: link.id,
                instructions: renderRunInstructions(jobOf(link)),
              },
            ],
      ),
    );
  });

  const findThread = (threadId: string | null) =>
    threadId === null
      ? Effect.succeed(null)
      : projections.findThread(ThreadId.make(threadId)).pipe(
          Effect.mapError(failed("A thread could not be read")),
          Effect.map((thread) => (thread === null || thread.deletedAt !== null ? null : thread)),
        );

  const allTasks = tasks.list().pipe(
    Effect.map((listed) => listed.tasks),
    Effect.mapError(failed("Scheduled tasks could not be read")),
  );
  const taskOf = (link: LinkRow) =>
    Effect.map(allTasks, (all) => all.find((task) => task.id === link.task_id));

  const skillNames = Effect.fn("AssistantSchedules.skillNames")(
    function* (assistantId: string) {
      const folder = yield* assistantFolder(root, assistantId);
      const { skills } = yield* readAssistantSkills(folder);
      return skills;
    },
    (effect) =>
      effect.pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
        Effect.orElseSucceed(() => []),
      ),
  );

  /** Whether a once schedule's time has come and gone: past, and nothing armed for it any more. */
  const isDone = (when: AssistantScheduleWhen, task: ScheduledTask | undefined, nowMs: number) =>
    (when.type === "once"
      ? Date.parse(when.runAt) <= nowMs
      : when.type === "interval" && when.until !== undefined && Date.parse(when.until) <= nowMs) &&
    (task === undefined || task.nextRunAt === null);

  // Never a missed record, nor a check that couldn't start and has worked since (`save`).
  const isRun = sql`status <> 'missed' AND NOT (status = 'failed' AND card = 0)`;

  /** A schedule's newest run, going or ended (`isRun`). */
  const lastRun = (scheduleId: string) =>
    sql<RunRow>`
      SELECT r.*, COALESCE(r.schedule_title, l.title) AS title FROM assistant_runs r JOIN assistant_schedule_links l ON l.id = r.schedule_id
      WHERE r.schedule_id = ${scheduleId} AND ${isRun}
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
    `.pipe(
      Effect.mapError(dbFailed),
      Effect.map((found) => (found[0] === undefined ? null : toRun(found[0]))),
    );

  // A quiet check can cover a missed occurrence without starting a run. Keep its history.
  const covered = (missedAt: string, lastSuccess: string | null | undefined) =>
    lastSuccess != null && Date.parse(lastSuccess) >= Date.parse(missedAt);
  const latestMissed = (scheduleId: string, lastSuccess: string | null | undefined) =>
    sql<RunRow>`
      SELECT r.*, '' AS title FROM assistant_runs r WHERE r.schedule_id = ${scheduleId}
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT 1
    `.pipe(
      Effect.mapError(dbFailed),
      Effect.map((found) => {
        const row = found[0];
        return row === undefined ||
          row.status !== "missed" ||
          covered(row.missed_last_at ?? row.started_at, lastSuccess)
          ? null
          : {
              runId: row.id,
              firstAt: row.started_at,
              lastAt: row.missed_last_at ?? row.started_at,
              count: row.missed_count ?? 1,
            };
      }),
    );

  /**
   * Every schedule's newest run and open missed record (of one schedule, or all), in two queries
   * whatever the number of schedules, for a listing.
   */
  const latestOfAll = Effect.fn("AssistantSchedules.latestOfAll")(function* (scheduleId?: string) {
    const only = scheduleId === undefined ? sql`1 = 1` : sql`schedule_id = ${scheduleId}`;
    const newest = (missed: boolean) =>
      sql<RunRow>`
        SELECT r.*, COALESCE(r.schedule_title, l.title) AS title FROM assistant_runs r
        JOIN assistant_schedule_links l ON l.id = r.schedule_id
        WHERE r.rowid IN (
          SELECT rowid FROM (
            SELECT rowid, ROW_NUMBER() OVER (
              PARTITION BY schedule_id ORDER BY started_at DESC, rowid DESC
            ) AS rank
            FROM assistant_runs
            WHERE ${only} AND ${missed ? sql`1 = 1` : isRun}
          ) WHERE rank = 1
        )
      `.pipe(Effect.mapError(dbFailed));
    const lastRuns = new Map((yield* newest(false)).map((row) => [row.schedule_id, toRun(row)]));
    const missed = new Map(
      (yield* newest(true)).flatMap((row) =>
        row.status === "missed"
          ? [
              [
                row.schedule_id,
                {
                  runId: row.id,
                  firstAt: row.started_at,
                  lastAt: row.missed_last_at ?? row.started_at,
                  count: row.missed_count ?? 1,
                },
              ] as const,
            ]
          : [],
      ),
    );
    return { lastRuns, missed };
  });

  const present = Effect.fn("AssistantSchedules.present")(function* (
    link: LinkRow,
    known?: ReadonlyArray<ScheduledTask>,
    latest?: Effect.Success<ReturnType<typeof latestOfAll>>,
  ) {
    const newest = latest ?? (yield* latestOfAll(link.id));
    const task = (known ?? (yield* allTasks)).find((candidate) => candidate.id === link.task_id);
    const when = decodeWhen(link.when_json);
    // A once time saved before the calendar check is shown as written, with why, and logged once.
    const offCalendar = when.type === "once" && !isInstant(when.runAt);
    if (offCalendar && !loggedOffCalendar.has(link.id)) {
      loggedOffCalendar.add(link.id);
      yield* Effect.logWarning("A once schedule's time isn't on the calendar", {
        scheduleId: link.id,
        runAt: when.runAt,
      });
    }
    const enabled = task?.enabled ?? link.enabled === 1;
    const done = isDone(when, task, DateTime.toEpochMillis(yield* DateTime.now));
    const lastCheck = Watchman.decodeState(link.check_state_json)?.status;
    const missed = newest.missed.get(link.id);
    return {
      id: link.id,
      revision: link.revision,
      assistantId: link.assistant_id,
      title: link.title,
      when,
      ...(link.check_json === null
        ? {}
        : { check: visibleCheck(Watchman.decodeCheck(link.check_json)) }),
      ...(lastCheck ? { lastCheck } : {}),
      skill: link.skill,
      instruction: link.instruction,
      timeoutMinutes: link.timeout_minutes,
      enabled,
      state: done ? "done" : enabled ? "scheduled" : "paused",
      nextRunAt: task?.nextRunAt ?? null,
      runThreadId: link.run_thread_id === null ? null : ThreadId.make(link.run_thread_id),
      createdAt: link.created_at,
      missed: missed && !covered(missed.lastAt, lastCheck?.lastSuccessAt) ? missed : null,
      lastRun: newest.lastRuns.get(link.id) ?? null,
      problem:
        problems.get(link.id) ??
        (offCalendar ? "Its date isn't on the calendar, so it may run on another day." : null),
    } satisfies AssistantSchedule;
  });

  /**
   * Makes what is gone of a schedule's run thread: its id chosen by the base's allocator, recorded
   * and published before the launch so no session of it resolves as an ordinary thread. It starts
   * idle, with the assistant's model, modes and mirrored reach from its conversation.
   */
  const ensureRunThread = Effect.fn("AssistantSchedules.ensureRunThread")(function* (
    link: LinkRow,
    assistant: AssistantRow,
  ) {
    const recorded =
      link.run_thread_id === null
        ? null
        : yield* projections
            .findThread(ThreadId.make(link.run_thread_id))
            .pipe(Effect.mapError(failed("The run thread could not be read")));
    if (recorded !== null && recorded.deletedAt === null) {
      if (recorded.archivedAt !== null) {
        yield* orchestrator
          .dispatch({
            type: "thread.unarchive",
            commandId: CommandId.make(`${TASK_COMMAND_PREFIX}${link.id}:unarchive:${yield* uuid}`),
            threadId: recorded.id,
          })
          .pipe(Effect.mapError(failed("The run thread could not be restored")));
      }
      return recorded;
    }
    if (assistant.project_id === null) {
      return yield* refused("invalid", "The assistant is still being set up. Try again shortly.");
    }
    const conversation = yield* findThread(assistant.thread_id);
    if (conversation === null) {
      return yield* refused(
        "invalid",
        "The assistant's conversation is being repaired. Try again shortly.",
      );
    }
    const projectId = ProjectId.make(assistant.project_id);
    // A recorded id that was never launched (a crash) is launched now; a deleted one is replaced.
    const threadId =
      link.run_thread_id !== null && recorded === null
        ? ThreadId.make(link.run_thread_id)
        : yield* ids.allocate
            .thread({ projectId })
            .pipe(Effect.mapError(failed("The run thread could not be named")));
    if (threadId !== link.run_thread_id) {
      yield* sql`UPDATE assistant_schedule_links SET run_thread_id = ${threadId} WHERE id = ${link.id}`.pipe(
        Effect.mapError(dbFailed),
      );
    }
    yield* publish;
    const modelSelection = backgroundModel(assistant, conversation);
    yield* threadLaunch
      .launch({
        commandId: CommandId.make(`${TASK_COMMAND_PREFIX}${link.id}:thread:${threadId}`),
        threadId,
        projectId,
        title: runThreadTitle(assistant, link),
        titleRenamed: true,
        modelSelection,
        runtimeMode: yield* backgroundMode(assistant, conversation, modelSelection.instanceId),
        interactionMode: conversation.interactionMode,
        ...(conversation.toolOverrides === undefined
          ? {}
          : { toolOverrides: conversation.toolOverrides }),
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("The run thread could not be made")));
    const launched = yield* findThread(threadId);
    if (launched === null) return yield* refused("invalid", "The run thread could not be made.");
    return launched;
  });

  /** Saves the schedule's task: made from the row when missing, or rewritten in place. */
  const saveTask = Effect.fn("AssistantSchedules.saveTask")(function* (
    link: LinkRow,
    assistant: AssistantRow,
    thread: OrchestrationV2AppThread,
    existing: ScheduledTask | undefined,
    enabled: boolean,
  ) {
    const { task } = yield* tasks
      .upsert({
        ...(existing === undefined
          ? { commandId: CommandId.make(`${TASK_COMMAND_PREFIX}${link.id}`) }
          : { id: ScheduledTaskId.make(link.task_id), requireExisting: true }),
        title: link.title,
        prompt: renderRunPrompt(jobOf(link)),
        enabled: enabled && assistant.archived_at === null,
        schedule: decodeWhen(link.when_json),
        projectId: thread.projectId,
        threadId: thread.id,
        threadMode: "fresh_session",
        workspaceStrategy: { type: "root" },
        modelSelection: thread.modelSelection,
        runtimeMode: thread.runtimeMode,
        interactionMode: thread.interactionMode,
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(taskFailed));
    return task;
  });

  const setExpected = (id: string, expectedAt: string | null) =>
    sql`UPDATE assistant_schedule_links SET expected_at = ${expectedAt} WHERE id = ${id}`.pipe(
      Effect.mapError(dbFailed),
    );

  const command = (what: string) =>
    Effect.map(uuid, (nonce) => CommandId.make(`${TASK_COMMAND_PREFIX}${what}:${nonce}`));

  /** Why the run-mode hook refused a run thread's start, in plain words, for the run's record. */
  const refusedStarts = new Map<string, string>();

  /**
   * The base's run, `undefined` once the base no longer has it; a read that fails is an error, never
   * taken for a run that is gone, so nothing is settled on a failed read.
   */
  const baseRunOf = (threadId: string, runId: string) =>
    projections
      .getThreadRecords(ThreadId.make(threadId), ["runs"], { runIds: [RunId.make(runId)] })
      .pipe(
        Effect.map(({ runs }) => runs.find((candidate) => candidate.id === runId)),
        Effect.mapError(failed("The run thread could not be read")),
      );

  /**
   * The base's runs on a run thread that the observer would record as the schedule's: those of a
   * message its own task sent. Another message's run there (a fork, a person's) is not the schedule's.
   */
  const scheduleRunsOf = Effect.fn("AssistantSchedules.scheduleRunsOf")(function* (
    link: LinkRow,
    runs: ReadonlyArray<OrchestrationV2Run>,
  ) {
    if (runs.length === 0 || link.run_thread_id === null) return [];
    const { messages } = yield* projections
      .getThreadRecords(ThreadId.make(link.run_thread_id), ["messages"], {
        messageIds: runs.map((run) => run.userMessageId),
      })
      .pipe(Effect.mapError(failed("The run thread could not be read")));
    const own = new Set(
      messages.filter((message) => message.scheduledTaskId === link.task_id).map((m) => m.id),
    );
    return runs.filter((run) => own.has(run.userMessageId));
  });

  /**
   * Asks the base to stop a run: a queued one is taken off the queue, a going one is interrupted,
   * and one that already ended is recorded as it ended. A refusal is logged: a queued run the base
   * wouldn't remove is interrupted the moment it starts (observeRun).
   */
  const stopBaseRun = Effect.fn("AssistantSchedules.stopBaseRun")(
    function* (row: Pick<RunRow, "run_thread_id" | "base_run_id">, reason: string) {
      if (row.base_run_id === null) return;
      // Unreadable now: the next check sends the stop again.
      const run = yield* baseRunOf(row.run_thread_id, row.base_run_id).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (run === undefined) return;
      if (TERMINAL_BASE_RUN.has(run.status)) return yield* observeRun(run);
      const threadId = ThreadId.make(row.run_thread_id);
      yield* orchestrator.dispatch(
        run.status === "queued"
          ? {
              type: "queued-run.cancel",
              commandId: yield* command("dequeue"),
              threadId,
              runId: run.id,
            }
          : {
              type: "run.interrupt",
              commandId: yield* command("interrupt"),
              threadId,
              runId: run.id,
              reason,
            },
      );
    },
    (effect) =>
      effect.pipe(
        Effect.ignoreCause({
          log: true,
          message: "A run could not be stopped yet; it may have ended",
        }),
      ),
  );

  /** Ends a going run as `status`, unless it already ended; true when this call ended it. */
  const finish = (row: RunRow, status: AssistantRun["status"], error: string | null) =>
    nowIso.pipe(
      Effect.flatMap(
        (now) => sql<{ readonly id: string }>`
          UPDATE assistant_runs
          SET status = ${status}, finished_at = ${now}, waiting_since = NULL, resume_at = NULL,
              error = ${error}, card = ${CARD_STATUSES.has(status) ? 1 : 0}
          WHERE id = ${row.id} AND base_run_id IS ${row.base_run_id}
            AND stop_requested IS ${row.stop_requested} AND status IN ('running', 'waiting')
          RETURNING id
        `,
      ),
      Effect.map((ended) => ended.length > 0),
      Effect.mapError(dbFailed),
      Effect.tap((ended) => (ended ? changed : Effect.void)),
    );

  /**
   * Asks a going run to stop, to end as `outcome` once the base says it has (or as first asked, when
   * asked again); true when the run was still going. Until then it reads as `stopping`.
   */
  const requestStop = Effect.fn("AssistantSchedules.requestStop")(function* (
    row: RunRow,
    outcome: "cancelled" | "timed_out",
  ) {
    // Interrupt closes the approval before the run ends. Keep the reason with the first stop
    // request, without copying commands, file names or other private details into the card.
    const approval =
      outcome === "timed_out" && row.base_run_id !== null
        ? yield* projections
            .getThreadRecords(ThreadId.make(row.run_thread_id), ["turnItems"], {
              turnItemRunId: RunId.make(row.base_run_id),
              turnItemTypes: ["approval_request"],
              turnItemStatuses: ["waiting"],
            })
            .pipe(
              Effect.map(({ turnItems }) =>
                turnItems.find((item) => item.type === "approval_request"),
              ),
              Effect.orElseSucceed(() => undefined),
            )
        : undefined;
    const error = approval ? waitError(row, approvalWaits[approval.requestKind]) : null;
    const asked = yield* sql<RunRow>`
      UPDATE assistant_runs SET stop_requested = COALESCE(stop_requested, ${outcome}),
        error = CASE WHEN stop_requested IS NULL THEN ${error} ELSE error END
      WHERE id = ${row.id} AND status IN ('running', 'waiting')
      RETURNING *, '' AS title
    `.pipe(Effect.mapError(dbFailed));
    const stopping = asked[0];
    if (stopping === undefined) return false;
    yield* changed;
    yield* pressStop(stopping);
    return true;
  });

  /**
   * Moves a stopping run on: settled once the base's run has ended or is gone, otherwise the stop is
   * sent again. Each check of the runs does this, so a refused or lost stop doesn't last.
   */
  const pressStop = Effect.fn("AssistantSchedules.pressStop")(function* (row: RunRow) {
    if (row.stop_requested === null) return;
    const read =
      row.base_run_id === null
        ? undefined
        : yield* baseRunOf(row.run_thread_id, row.base_run_id).pipe(Effect.result);
    // A read that failed is not a stopped run: it stays stopping and the next check tries again.
    if (read?._tag === "Failure") return;
    const run = read?.success;
    if (run === undefined) {
      yield* finish(row, row.stop_requested, stopError(row, row.stop_requested));
    } else if (TERMINAL_BASE_RUN.has(run.status)) {
      if (
        run.status === "failed" &&
        (row.resume_at || (yield* failureOf(run))?.class === "usage_limit")
      ) {
        // A parked attempt is terminal to the provider. Stop disarms it under
        // the dispatch lock, or interrupts the continuation that won the race.
        yield* orchestrator
          .dispatch({
            type: "thread.stop",
            threadId: run.threadId,
            commandId: yield* command("stop-recovery"),
          })
          .pipe(Effect.mapError(failed("The pending resume could not be cancelled")));
      }
      yield* observeRun(run);
    } else {
      yield* stopBaseRun(row, row.stop_requested === "cancelled" ? "Cancelled" : "Timed out");
    }
  });

  // The limit runs from the start, so the wait may have been only its last minutes.
  const waitError = (row: RunRow, what: string) =>
    `It reached its limit of ${row.time_limit_minutes ?? DEFAULT_RUN_TIMEOUT_MINUTES} minutes while waiting for ${what}.`;

  const stopError = (row: RunRow, outcome: "cancelled" | "timed_out") => {
    if (outcome === "cancelled") return null;
    if (row.error !== null) return row.error;
    return row.waiting_since === null
      ? `It gave up after ${row.time_limit_minutes ?? DEFAULT_RUN_TIMEOUT_MINUTES} minutes.`
      : waitError(row, "an answer");
  };

  /** Keeps a schedule's newest runs, and every card not yet acknowledged. */
  const prune = (scheduleId: string) =>
    sql`
      DELETE FROM assistant_runs
      WHERE schedule_id = ${scheduleId}
        AND status NOT IN ('running', 'waiting')
        AND NOT (card = 1 AND acknowledged_at IS NULL)
        AND id NOT IN (
          SELECT id FROM assistant_runs WHERE schedule_id = ${scheduleId}
          ORDER BY started_at DESC, rowid DESC LIMIT ${KEPT_RUNS}
        )
    `.pipe(Effect.mapError(dbFailed));

  /** Records a run and prunes the schedule's history in one transaction. */
  const withPrune = <A, E, R>(scheduleId: string, insert: Effect.Effect<A, E, R>) =>
    announced(
      sql
        .withTransaction(Effect.andThen(insert, prune(scheduleId)))
        .pipe(Effect.mapError(dbFailed)),
    );

  const attemptChain = Effect.fn("AssistantSchedules.attemptChain")(function* (
    run: OrchestrationV2Run,
  ) {
    const ancestors: RunId[] = [];
    let root = run;
    for (let id = previousAttemptId(root); id !== undefined; id = previousAttemptId(root)) {
      const parent = yield* baseRunOf(run.threadId, id);
      if (
        !parent ||
        parent.threadId !== run.threadId ||
        parent.ordinal >= root.ordinal ||
        (root.manualContinuationOfRunId === id && parent.status !== "failed")
      )
        return;
      ancestors.push(id);
      root = parent;
    }
    return { root, ancestors };
  });

  // A continuation has a new message and no scheduledTaskId. Only a chain of
  // same-thread runs ending in this schedule's own message inherits its approval.
  const occurrence = Effect.fn("AssistantSchedules.occurrence")(function* (
    run: OrchestrationV2Run,
    taskId: string,
  ) {
    const chain = yield* attemptChain(run);
    if (!chain) return;
    const { root, ancestors } = chain;
    const { messages } = yield* projections
      .getThreadRecords(run.threadId, ["messages"], { messageIds: [root.userMessageId] })
      .pipe(Effect.mapError(failed("A run's message could not be read")));
    const message = messages.find((candidate) => candidate.id === root.userMessageId);
    if (message?.scheduledTaskId !== taskId) return;
    return { root, message, ancestors };
  });

  // Use the worker's eligibility query and locked arm. It owns delivery, retry
  // backoff and durable Stop decisions even when the global preference is off.
  const parkLimitedRun = Effect.fn("AssistantSchedules.parkLimitedRun")(function* (
    run: OrchestrationV2Run,
    row: RunRow,
  ) {
    const now = yield* DateTime.now;
    const [candidate] = yield* projections
      .getLimitRecoveryCandidates({
        threadId: run.threadId,
        now,
        autoResume: true,
        snooze: false,
        includePendingResumes: true,
      })
      .pipe(Effect.mapError(failed("The usage limit could not be read")));
    if (candidate?.latestRunId !== run.id || !candidate.usageLimitResetAt) return false;
    const arm = limitRecoveryCommand(candidate, true, DateTime.toEpochMillis(now));
    if (arm?.type === "thread.metadata.update" && arm.limitRecovery) {
      yield* orchestrator
        .autoArmLimitRecovery({
          commandId: arm.commandId,
          threadId: run.threadId,
          limitRecovery: arm.limitRecovery,
        })
        .pipe(Effect.mapError(failed("The run could not be scheduled to resume")));
    } else if (candidate.limitRecovery?.runId !== run.id || !candidate.limitRecovery.autoResume) {
      return false;
    }
    const resumedAt = candidate.usageLimitResetAt;
    const parked = yield* sql`
      UPDATE assistant_runs SET status = 'running', waiting_since = NULL, resume_at = ${resumedAt}
      WHERE id = ${row.id} AND base_run_id = ${run.id} AND status IN ('running','waiting')
        AND stop_requested IS NULL AND resume_at IS NOT ${resumedAt} RETURNING id
    `.pipe(Effect.mapError(dbFailed));
    if (parked.length) yield* changed;
    return true;
  });

  const failureOf = (run: OrchestrationV2Run) =>
    projections
      .getThreadRecords(run.threadId, ["turnItems"], {
        turnItemRunId: run.id,
        turnItemTypes: ["error"],
        turnItemStatuses: ["failed"],
      })
      .pipe(
        Effect.map(({ turnItems }) => latestRootProviderFailure(run, turnItems)),
        Effect.orElseSucceed(() => null),
      );

  /**
   * Follows a base run on a run thread: the first sight of a scheduled message's run records it
   * (with the time limit it starts under), and each status moves the record until it ends. Runs of
   * other messages there are ignored. A run asked to stop ends as asked, however the base's run ended.
   */
  const observeRun: (run: OrchestrationV2Run) => Effect.Effect<void, PatchyAssistantError> =
    Effect.fn("AssistantSchedules.observeRun")(function* (run: OrchestrationV2Run) {
      const link = (yield* sql<LinkRow>`
        SELECT * FROM assistant_schedule_links WHERE run_thread_id = ${run.threadId}
      `.pipe(Effect.mapError(dbFailed)))[0];
      if (link === undefined) return;
      const recorded = () =>
        sql<RunRow>`
          SELECT r.*, '' AS title FROM assistant_runs r
          WHERE r.run_thread_id = ${run.threadId} AND r.base_run_id = ${run.id}
        `.pipe(
          Effect.mapError(dbFailed),
          Effect.map((found) => found[0]),
        );
      let row = yield* recorded();
      if (unsentRetry(run)) {
        // Restart discarded this copy before delivery. The worker retries its
        // parent, so restore that attempt even if Cancel arrived in the gap.
        const id = previousAttemptId(run);
        if (!row || !id || (row.status !== "running" && row.status !== "waiting")) return;
        const { thread, runs } = yield* projections
          .getThreadRecords(run.threadId, ["runs"], { runIds: [id] })
          .pipe(Effect.mapError(failed("The interrupted run could not be read")));
        const parent = runs.find((candidate) => candidate.id === id);
        if (!parent || parent.ordinal >= run.ordinal) {
          if (row.stop_requested)
            yield* finish(row, row.stop_requested, stopError(row, row.stop_requested));
          else yield* finish(row, "failed", "The original run could not be found after restart.");
          return;
        }
        const recovery = thread.limitRecovery;
        const reset = recovery?.runId === id && recovery.autoResume ? recovery.resetAt : null;
        const [restored] = yield* sql<RunRow>`
          UPDATE assistant_runs SET base_run_id = ${id}, started_at = ${DateTime.formatIso(parent.requestedAt)},
            resume_at = ${reset}, status = 'running', waiting_since = NULL
          WHERE id = ${row.id} AND base_run_id = ${run.id} AND status IN ('running','waiting')
          RETURNING *, '' AS title
        `.pipe(Effect.mapError(dbFailed));
        if (!restored) return;
        yield* changed;
        return yield* restored.stop_requested ? pressStop(restored) : observeRun(parent);
      }
      if (row === undefined) {
        const attempt = yield* occurrence(run, link.task_id);
        if (!attempt) return;
        const { root, ancestors, message } = attempt;
        if (ancestors.length) {
          // A fast report can arrive before the cancellation event for the
          // unsent copy it replaced. Only that sibling may also be displaced.
          const [current] = yield* activeRuns(sql`r.run_thread_id = ${run.threadId}
            AND r.origin_run_id = ${root.id}`);
          if (current?.base_run_id && !ancestors.some((id) => id === current.base_run_id)) {
            const copy = yield* baseRunOf(run.threadId, current.base_run_id);
            if (
              copy &&
              unsentRetry(copy) &&
              copy.ordinal < run.ordinal &&
              previousAttemptId(copy) === previousAttemptId(run)
            )
              ancestors.push(copy.id);
          }
          // Advance only from a predecessor. An older event racing report or
          // restart must never put the clock or a finished card back.
          yield* announced(
            sql`
            UPDATE assistant_runs SET origin_run_id = ${root.id}, base_run_id = ${run.id},
              status = 'running', started_at = ${DateTime.formatIso(run.requestedAt)},
              resume_at = NULL, waiting_since = NULL, finished_at = NULL, reported = 0,
              needs_attention = 0, summary = NULL, error = NULL, card = 0, acknowledged_at = NULL
            WHERE schedule_id = ${link.id} AND run_thread_id = ${run.threadId}
              AND base_run_id IN ${sql.in(ancestors)} AND stop_requested IS NULL
              AND status IN ('running','waiting','failed')
          `.pipe(Effect.mapError(dbFailed)),
          );
        }
        // The base names a run-now's message after its trigger.
        const trigger = message.id.endsWith(":manual") ? "manual" : "scheduled";
        const id = yield* uuid;
        yield* withPrune(
          link.id,
          sql`
            INSERT INTO assistant_runs (id, schedule_id, assistant_id, run_thread_id, base_run_id, origin_run_id,
              trigger, status, started_at, time_limit_minutes, schedule_title)
            VALUES (${id}, ${link.id}, ${link.assistant_id}, ${run.threadId}, ${run.id}, ${root.id},
              ${trigger}, 'running', ${DateTime.formatIso(run.requestedAt)}, ${link.timeout_minutes},
              ${link.title})
            ON CONFLICT DO NOTHING
          `,
        );
        row = yield* recorded();
        // The scheduler can read a task before an archive pauses it and dispatch after: a run of an
        // archived assistant, first seen here, is cancelled as Cancel does.
        const owner = yield* findAssistant(link.assistant_id);
        const revision = checkRevision(message.id);
        const current = revision === undefined ? link : yield* findLink(link.id);
        if (
          row !== undefined &&
          (owner === undefined ||
            owner.archived_at !== null ||
            !current ||
            current.deleted_at !== null ||
            (ancestors.length === 0 &&
              ((revision !== undefined && String(current.revision) !== revision) ||
                (current.check_json !== null && current.enabled !== 1))))
        ) {
          yield* requestStop(row, "cancelled");
          return;
        }
      }
      if (row === undefined || (row.status !== "running" && row.status !== "waiting")) return;
      const move = runMove(run.status);
      const now = yield* nowIso;
      if (move.kind === "going") {
        if (row.status === "waiting") {
          yield* announced(
            sql`
            UPDATE assistant_runs SET status = 'running', waiting_since = NULL
            WHERE id = ${row.id} AND status = 'waiting' AND stop_requested IS NULL
          `.pipe(Effect.mapError(dbFailed)),
          );
        }
        // A stop asked while it was queued reaches it now that it has started.
        if (row.stop_requested !== null && run.status !== "queued") {
          yield* stopBaseRun(row, "Stopped as asked");
        }
        return;
      }
      if (move.kind === "waiting") {
        yield* announced(
          sql`
          UPDATE assistant_runs SET status = 'waiting', waiting_since = COALESCE(waiting_since, ${now})
          WHERE id = ${row.id} AND status IN ('running', 'waiting')
        `.pipe(Effect.mapError(dbFailed)),
        );
        return;
      }
      if (row.stop_requested !== null) {
        // Asked to stop, it ends as asked. A queued run the base wouldn't dequeue may have done some
        // work between its start and the interrupt; that is accepted.
        yield* finish(row, row.stop_requested, stopError(row, row.stop_requested));
      } else if (move.kind === "completed") {
        // It finished: its report decides. Quiet is only logged.
        yield* announced(
          sql`
          UPDATE assistant_runs
          SET status = CASE WHEN reported = 0 THEN 'unreported'
                            WHEN needs_attention = 1 THEN 'attention' ELSE 'quiet' END,
              card = CASE WHEN reported = 1 AND needs_attention = 0 THEN 0 ELSE 1 END,
              finished_at = ${now}, waiting_since = NULL
          WHERE id = ${row.id} AND status IN ('running', 'waiting')
        `.pipe(Effect.mapError(dbFailed)),
        );
      } else {
        const failure = run.status === "failed" && !row.resume_at ? yield* failureOf(run) : null;
        if (row.resume_at || failure?.class === "usage_limit") {
          if (yield* parkLimitedRun(run, row)) return;
          // A continuation committed before its event arrived also removes the old
          // candidate. Follow it before posting a failure or consuming its refusal.
          const { runs, thread } = yield* projections
            .getThreadRecords(run.threadId, ["runs"])
            .pipe(Effect.mapError(failed("The run thread could not be read")));
          const next = ScheduledTasks.followContinuation(run, runs);
          if (next.id !== run.id) return yield* observeRun(next);
          if (thread.limitRecovery?.runId === run.id && !thread.limitRecovery.autoResume) {
            yield* finish(row, "cancelled", null);
            return;
          }
          if (row.resume_at) {
            const reason =
              thread.modelSelection.instanceId !== run.providerInstanceId
                ? "Its assistant moved to another agent while the run waited for its usage limit to reset."
                : "The run reached its usage limit and could no longer resume.";
            const ended = yield* finish(row, "failed", reason);
            // Switching back later must not revive a failed occurrence. The
            // orchestrator checks that this is still the run holding the limit.
            if (ended && thread.limitRecovery?.runId === run.id) {
              yield* orchestrator
                .dispatch({
                  type: "thread.metadata.update",
                  commandId: yield* command("cancel-resume"),
                  threadId: run.threadId,
                  limitRecovery: {
                    runId: run.id,
                    resetAt: thread.limitRecovery.resetAt,
                    autoResume: false,
                    snooze: false,
                  },
                })
                .pipe(Effect.ignoreCause({ log: true, message: "The pending resume changed" }));
            }
            return yield* syncRunThread(link);
          }
        }
        const refusal = refusedStarts.get(run.threadId);
        refusedStarts.delete(run.threadId);
        const error =
          run.status !== "failed" ? move.error : (refusal ?? failure?.message ?? move.error);
        yield* finish(row, move.status, error);
      }
      // Idle again: it takes up whatever changed in its assistant meanwhile.
      yield* syncRunThread(link);
    });

  /**
   * While idle, follows the assistant's Background model, permissions, interaction mode and name. A busy one catches up when its run ends.
   */
  // One sync at a time, each reading its assistant fresh, so the latest settings land last. A run
  // dispatched in the instant its thread's model or modes are being set may start on either.
  const syncing = yield* Semaphore.make(1);
  const syncRunThread = Effect.fn("AssistantSchedules.syncRunThread")(
    function* (link: LinkRow) {
      if (link.run_thread_id === null || link.deleted_at !== null) return;
      const assistant = yield* findAssistant(link.assistant_id);
      if (assistant === undefined) return;
      const conversation = yield* findThread(assistant.thread_id);
      const thread = yield* findThread(link.run_thread_id);
      if (conversation === null || thread === null) return;
      const shell = yield* orchestrator
        .getThreadShell(thread.id)
        .pipe(Effect.orElseSucceed(() => null));
      if (shell?.activeRunId != null) return;
      const send = <E>(dispatch: Effect.Effect<unknown, E>) =>
        dispatch.pipe(Effect.ignoreCause({ log: true, message: "A run thread kept its settings" }));
      const modelSelection = backgroundModel(assistant, conversation);
      const runtimeMode = yield* backgroundMode(assistant, conversation, modelSelection.instanceId);
      if (!sameModel(thread.modelSelection, modelSelection)) {
        yield* send(
          orchestrator.dispatch({
            type: "thread.model-selection.set",
            commandId: yield* command("model"),
            threadId: thread.id,
            modelSelection,
          }),
        );
      }
      if (thread.runtimeMode !== runtimeMode) {
        yield* send(
          orchestrator.dispatch({
            type: "thread.runtime-mode.set",
            commandId: yield* command("runtime-mode"),
            threadId: thread.id,
            runtimeMode,
          }),
        );
      }
      if (thread.interactionMode !== conversation.interactionMode) {
        yield* send(
          orchestrator.dispatch({
            type: "thread.interaction-mode.set",
            commandId: yield* command("interaction-mode"),
            threadId: thread.id,
            interactionMode: conversation.interactionMode,
          }),
        );
      }
      const title = runThreadTitle(assistant, link);
      if (thread.title !== title) {
        yield* send(
          orchestrator.dispatch({
            type: "thread.metadata.update",
            commandId: yield* command("title"),
            threadId: thread.id,
            title,
          }),
        );
      }
    },
    (effect) =>
      effect.pipe(
        syncing.withPermits(1),
        Effect.ignoreCause({ log: true, message: "A run thread was not brought in step" }),
      ),
  );

  /** Every run thread of an assistant, after its conversation changed. */
  const syncAssistant = (assistantId: string) =>
    links.pipe(
      Effect.flatMap((all) =>
        Effect.forEach(
          all.filter((link) => link.assistant_id === assistantId),
          syncRunThread,
          { discard: true },
        ),
      ),
      Effect.ignoreCause({ log: true, message: "Run threads were not brought in step" }),
    );

  /**
   * An approval or a question on a run thread: while one is open, its run is waiting (the base keeps
   * the run's own status `running` meanwhile); once none is, it is running again. A tool call the
   * host answers itself (`dynamic_tool_call`) never makes a run wait.
   */
  const observeRequest = Effect.fn("AssistantSchedules.observeRequest")(function* (
    threadId: ThreadId,
    runId: RunId | undefined,
    request: OrchestrationV2RuntimeRequest,
  ) {
    if (request.kind === "dynamic_tool_call") return;
    const target =
      runId ??
      (yield* orchestrator.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)))
        ?.activeRunId;
    if (target === undefined || target === null) return;
    if (request.status === "pending") {
      yield* announced(
        sql`
        UPDATE assistant_runs SET status = 'waiting', waiting_since = COALESCE(waiting_since, ${yield* nowIso})
        WHERE run_thread_id = ${threadId} AND base_run_id = ${target}
          AND status IN ('running', 'waiting')
      `.pipe(Effect.mapError(dbFailed)),
      );
      return;
    }
    const { runtimeRequests } = yield* projections
      .getThreadRecords(threadId, ["runtimeRequests"])
      .pipe(Effect.mapError(failed("A run's requests could not be read")));
    const open = runtimeRequests.some(
      (other) => other.status === "pending" && other.kind !== "dynamic_tool_call",
    );
    if (open) return;
    // A run being stopped keeps its waiting mark: stopping it ends its request first, and why it
    // gave up ("while waiting for an answer") is read from the mark when it ends.
    yield* announced(
      sql`
      UPDATE assistant_runs SET status = 'running', waiting_since = NULL
      WHERE run_thread_id = ${threadId} AND base_run_id = ${target} AND status = 'waiting'
        AND stop_requested IS NULL
    `.pipe(Effect.mapError(dbFailed)),
    );
  });

  /**
   * A run thread's report, on the run going on it now. Refusals are sentences for the agent; a
   * failure to read or write is logged, and the agent is told to try once more.
   */
  const report = (threadId: string, input: RunReport): Effect.Effect<string, string> => {
    const unrecorded = <A, E>(effect: Effect.Effect<A, E>) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A run's report could not be recorded", cause).pipe(
            Effect.andThen(Effect.fail("The report could not be recorded. Try once more.")),
          ),
        ),
      );
    return Effect.gen(function* () {
      const summary = cleanSummary(input.summary);
      if (summary === "")
        return yield* Effect.fail("The summary is empty. Say in a few words what you found.");
      const shell = yield* unrecorded(orchestrator.getThreadShell(ThreadId.make(threadId)));
      const runId = shell?.activeRunId ?? null;
      if (runId === null) return yield* Effect.fail("No run is going on this thread.");
      const { runs } = yield* unrecorded(
        projections.getThreadRecords(ThreadId.make(threadId), ["runs"], { runIds: [runId] }),
      );
      const run = runs.find((candidate) => candidate.id === runId);
      if (run !== undefined) yield* unrecorded(observeRun(run));
      // A run asked to stop keeps nothing it reports: it ends as cancelled or timed out.
      const updated = yield* unrecorded(sql<{ readonly stopped: string | null }>`
        UPDATE assistant_runs
        SET reported = 1, needs_attention = ${input.needsAttention ? 1 : 0}, summary = ${summary}
        WHERE run_thread_id = ${threadId} AND base_run_id = ${runId}
          AND status IN ('running', 'waiting') AND stop_requested IS NULL
        RETURNING stop_requested AS stopped
      `);
      yield* changed;
      if (updated.length === 0) {
        const held = yield* unrecorded(sql<{ readonly stopped: string | null }>`
          SELECT stop_requested AS stopped FROM assistant_runs
          WHERE run_thread_id = ${threadId} AND base_run_id = ${runId}
        `);
        if (held[0]?.stopped != null) {
          return yield* Effect.fail("This run was stopped, so its report isn't kept. Stop now.");
        }
        return yield* Effect.fail("This run isn't one Patchy is following, or it already ended.");
      }
      return input.needsAttention
        ? "Reported: the person will see your summary. Stop now."
        : "Reported quietly: it is only logged. Stop now.";
    }).pipe(Effect.withSpan("AssistantSchedules.report"));
  };

  /**
   * Runs past the time limit they started with are asked to stop, and end as timed out once the base
   * has stopped them. One the base already finished is recorded as it finished.
   */
  const giveUpLateRuns = Effect.gen(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const going = yield* sql<RunRow>`
      SELECT r.*, '' AS title FROM assistant_runs r WHERE r.status IN ('running', 'waiting')
    `.pipe(Effect.mapError(dbFailed));
    for (const row of going) {
      // A stopping run is moved on each time: settled, or its stop sent again.
      if (row.stop_requested !== null) {
        yield* pressStop(row);
        continue;
      }
      const limit = row.time_limit_minutes ?? DEFAULT_RUN_TIMEOUT_MINUTES;
      if (!row.resume_at && Date.parse(row.started_at) + limit * 60_000 > nowMs) continue;
      const read =
        row.base_run_id === null
          ? undefined
          : yield* baseRunOf(row.run_thread_id, row.base_run_id).pipe(Effect.result);
      const run = read?._tag === "Success" ? read.success : undefined;
      if (run !== undefined && TERMINAL_BASE_RUN.has(run.status)) {
        yield* observeRun(run);
        continue;
      }
      if (row.resume_at) {
        if (read?._tag !== "Failure" && !run)
          yield* finish(row, "failed", "The run was removed before it could resume.");
        continue;
      }
      yield* requestStop(row, "timed_out");
    }
  }).pipe(Effect.withSpan("AssistantSchedules.giveUpLateRuns"));

  /** Coalesces missed occurrences into the schedule's newest record while no run came after it. */
  const recordMissed = Effect.fn("AssistantSchedules.recordMissed")(function* (
    link: LinkRow,
    missed: { readonly firstAt: string; readonly lastAt: string; readonly count: number },
  ) {
    const open = yield* latestMissed(
      link.id,
      Watchman.decodeState(link.check_state_json)?.status.lastSuccessAt,
    );
    if (open !== null) {
      yield* sql`
        UPDATE assistant_runs SET missed_count = missed_count + ${missed.count},
          missed_last_at = ${missed.lastAt}, finished_at = ${missed.lastAt}
        WHERE id = ${open.runId}
      `.pipe(Effect.mapError(dbFailed), announced);
      return;
    }
    const id = yield* uuid;
    yield* withPrune(
      link.id,
      sql`
        INSERT INTO assistant_runs (id, schedule_id, assistant_id, run_thread_id, trigger, status,
          started_at, finished_at, missed_count, missed_last_at, schedule_title)
        VALUES (${id}, ${link.id}, ${link.assistant_id}, ${link.run_thread_id ?? ""},
          'missed', 'missed', ${missed.firstAt}, ${missed.lastAt}, ${missed.count}, ${missed.lastAt},
          ${link.title})
      `,
    );
  });

  /** A dispatch the base couldn't make: no run exists, so the record and its card say why. */
  const recordUnstarted = Effect.fn("AssistantSchedules.recordUnstarted")(function* (
    link: LinkRow,
    trigger: "scheduled" | "manual",
    startedAt: string,
    reason: string | null,
  ) {
    const id = yield* uuid;
    const now = yield* nowIso;
    yield* withPrune(
      link.id,
      sql`
        INSERT INTO assistant_runs (id, schedule_id, assistant_id, run_thread_id, trigger, status,
          started_at, finished_at, error, card, schedule_title)
        VALUES (${id}, ${link.id}, ${link.assistant_id}, ${link.run_thread_id ?? ""},
          ${trigger}, 'failed', ${startedAt}, ${now},
          ${`It couldn't start: ${reason ?? "no reason was given."}`}, 1, ${link.title})
      `,
    );
  });

  /** Whether the base holds a run on a schedule's run thread requested at or after `since`. */
  const dispatchedSince = (link: LinkRow, since: string) =>
    link.run_thread_id === null
      ? Effect.succeed(false)
      : projections.getThreadRecords(ThreadId.make(link.run_thread_id), ["runs"]).pipe(
          Effect.map(({ runs }) =>
            runs.some((run) => DateTime.toEpochMillis(run.requestedAt) >= Date.parse(since)),
          ),
          Effect.mapError(failed("The run thread could not be read")),
        );

  const recovering = (id: string) =>
    activeRuns(sql`r.schedule_id = ${id} AND
      (r.resume_at IS NOT NULL OR r.origin_run_id <> r.base_run_id)`).pipe(
      Effect.map((rows) => rows.length > 0),
    );

  /**
   * Compares each schedule's task with the next run it expected. Moved on with a failed dispatch
   * since: a run that couldn't start. Moved on with none: missed occurrences. The record and the new
   * cursor are written together, so a crash can't count the same dates twice.
   */
  const checkMisses = locked(
    Effect.gen(function* () {
      const all = yield* allTasks;
      const now = DateTime.setZone(yield* DateTime.now, DateTime.zoneMakeLocal());
      for (const link of yield* links) {
        if (link.deleted_at !== null) continue;
        const task = all.find((candidate) => candidate.id === link.task_id);
        if (task === undefined) continue;
        // The base also marks a run that started and then failed: that one has a base run, and its
        // own record and card.
        // A settled check has already recorded its own handoff failure, if any.
        const checkedSlot = Watchman.decodeState(link.check_state_json)?.scheduledFor;
        const dispatchFailed =
          link.expected_at !== null &&
          checkedSlot !== link.expected_at &&
          task.nextRunAt !== link.expected_at &&
          task.lastRunAt !== null &&
          Date.parse(task.lastRunAt) >= Date.parse(link.expected_at) &&
          task.lastRunStatus === "failed" &&
          !(yield* dispatchedSince(link, task.lastRunAt));
        const { expectedAt, missed } = missedSince({
          when: decodeWhen(link.when_json),
          expectedAt: checkedSlot === link.expected_at ? null : link.expected_at,
          nextRunAt: task.nextRunAt,
          lastRunAt: task.lastRunAt,
          now,
          occupied: yield* recovering(link.id),
        });
        if (!dispatchFailed && missed === null && expectedAt === link.expected_at) continue;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (dispatchFailed) {
                yield* recordUnstarted(link, "scheduled", task.lastRunAt!, task.lastRunError);
              }
              if (missed !== null) yield* recordMissed(link, missed);
              yield* setExpected(link.id, expectedAt);
            }),
          )
          .pipe(Effect.mapError(dbFailed), announced);
      }
    }),
  ).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Missed runs could not be checked", cause)),
    Effect.withSpan("AssistantSchedules.checkMisses"),
  );

  const watchmanModel = (owner: AssistantRow) =>
    owner.watchman_model_json === null
      ? watchman.defaultModel.pipe(Effect.mapError((error) => refused("invalid", error.message)))
      : Effect.succeed(decodeModel(owner.watchman_model_json));

  const models = Effect.fn("AssistantSchedules.models")(function* (assistantId: string) {
    const owner = yield* requireAssistant(assistantId);
    yield* refuseArchived(owner);
    const chat = yield* findThread(owner.thread_id);
    if (!chat) return yield* refused("invalid", "The conversation isn’t ready.");
    return {
      chat: chat.modelSelection,
      background: backgroundModel(owner, chat),
      watchman: yield* watchmanModel(owner),
    };
  });

  const checkOwner = Effect.fn("AssistantSchedules.checkOwner")(function* (assistantId: string) {
    const assistant = yield* requireAssistant(assistantId);
    yield* refuseArchived(assistant);
    const conversation = yield* findThread(assistant.thread_id);
    if (!conversation) return yield* refused("invalid", "The conversation isn’t ready.");
    return { assistant, conversation };
  });

  const listTools = Effect.fn("AssistantSchedules.listTools")(function* (
    assistantId: string,
    query: typeof ToolQuery.Type,
  ) {
    const { conversation } = yield* checkOwner(assistantId);
    return yield* watchman
      .listTools(conversation, query)
      .pipe(Effect.mapError((error) => refused("invalid", error.message)));
  });

  const prepareCheck = Effect.fn("AssistantSchedules.prepareCheck")(function* (
    assistantId: string,
    check: AssistantCheck,
  ) {
    const { assistant, conversation } = yield* checkOwner(assistantId);
    return yield* watchman
      .prepare(
        check,
        conversation,
        assistant.watchman_model_json === null ? null : decodeModel(assistant.watchman_model_json),
      )
      .pipe(Effect.mapError((error) => refused("invalid", error.message)));
  });

  // An isolated provider sign-in check can take seconds. Never hold the schedule lock
  // across it. Check the live bindings again under the lock without starting another CLI.
  const validateApproval = Effect.fn("AssistantSchedules.validateApproval")(function* (
    assistantId: string,
    approved: ApprovedAssistantCheck,
  ) {
    const current = yield* prepareCheck(assistantId, approved);
    if (!Watchman.sameCheck(current, approved))
      return yield* refused(
        "invalid",
        "The check’s account, tools or model changed. Propose it again.",
      );
  });

  const recheckApproval = Effect.fn("AssistantSchedules.recheckApproval")(function* (
    assistant: AssistantRow,
    approved: ApprovedAssistantCheck,
  ) {
    if (!approved.reads?.length) return;
    if (approved.model) {
      const model = yield* watchmanModel(assistant);
      if (!model || !sameModel(model, approved.model))
        return yield* refused("invalid", "The check’s model changed. Propose it again.");
    }
    const conversation = yield* findThread(assistant.thread_id);
    if (!conversation) return yield* refused("invalid", "The conversation isn’t ready.");
    yield* watchman
      .verifyApproval(approved, conversation)
      .pipe(Effect.mapError((error) => refused("invalid", error.message)));
  });

  const pendingChecks = new Map<string, Deferred.Deferred<void>>();
  const interruptCheck = (id: string) => {
    const pending = pendingChecks.get(id);
    return pending ? Deferred.succeed(pending, undefined) : Effect.void;
  };

  // One owner for both Check now and timer ticks. No bookkeeping lock across a read or a model
  // call. A pause, edit, deletion or archive wins even while the check is waiting on a provider.
  const beforeRun = Effect.fn("AssistantSchedules.beforeRun")(function* (
    task: ScheduledTask,
    trigger: "manual" | "scheduled",
    occupied: boolean,
  ): Effect.fn.Return<GateResult, PatchyAssistantError> {
    const skip = { action: "skip" } as const;
    const link = yield* requireLink(task.id.slice(OUR_TASK_PREFIX.length));
    if (
      task.threadId === null ||
      task.threadId !== link.run_thread_id ||
      task.prompt !== renderRunPrompt(jobOf(link)) ||
      !isSameSchedule(task.schedule, decodeWhen(link.when_json))
    ) {
      return {
        action: "fail",
        reason: "The schedule and its trigger differ. Review the schedule.",
      };
    }
    if (
      (trigger === "scheduled" && link.enabled !== 1) ||
      (link.check_json !== null &&
        (!task.enabled ||
          link.enabled !== 1 ||
          (trigger === "manual" && (yield* ManualCheckRevision) !== link.revision)))
    )
      return skip;
    // A resumed occurrence still owns the original scheduler outcome receipt.
    const resuming = yield* recovering(link.id);
    const live = Effect.gen(function* () {
      const current = yield* requireLink(link.id);
      if (current.revision !== link.revision || current.run_thread_id !== link.run_thread_id) {
        return yield* refused("invalid", "That schedule changed.");
      }
      const owner = yield* requireAssistant(link.assistant_id);
      yield* refuseArchived(owner);
      const conversation = yield* findThread(owner.thread_id);
      if (!conversation) return yield* refused("invalid", "The conversation isn’t ready.");
      return { owner, conversation };
    });
    const align = Effect.gen(function* () {
      yield* syncRunThread(link);
      const { owner, conversation } = yield* live;
      const thread = yield* findThread(link.run_thread_id);
      if (!thread || !sameModel(thread.modelSelection, backgroundModel(owner, conversation)))
        return false;
      const mode = yield* backgroundMode(owner, conversation, thread.modelSelection.instanceId);
      return thread.runtimeMode === mode && thread.interactionMode === conversation.interactionMode;
    });
    if (link.check_json === null) {
      if (occupied || resuming) return skip;
      const ready = yield* Effect.result(align);
      if (ready._tag === "Success" && ready.success) return { action: "wake", prompt: task.prompt };
      return {
        action: "fail",
        reason:
          ready._tag === "Failure"
            ? "Its assistant couldn't be read. Run it again."
            : "The background model or permissions aren’t ready.",
      };
    }

    const when = decodeWhen(link.when_json);
    const now = yield* nowIso;
    const cutoff = when.type === "interval" && when.until ? Date.parse(when.until) : undefined;
    if (trigger === "manual" && isDone(when, task, Date.parse(now))) return skip;
    const due =
      when.type === "once"
        ? Date.parse(now) >= Date.parse(when.runAt)
        : cutoff !== undefined &&
          task.nextRunAt !== null &&
          Date.parse(task.nextRunAt) >= cutoff &&
          Date.parse(now) >= cutoff;
    // A late intermediate tick has a final tick waiting, so let that one read the current state.
    if (trigger === "scheduled" && cutoff !== undefined && !due && Date.parse(now) >= cutoff)
      return skip;
    const previous = Watchman.decodeState(link.check_state_json);
    if (trigger === "scheduled" && previous?.scheduledFor === task.nextRunAt) return skip;
    // A blip is not an alarm: while a slot comes soon enough after the trouble started, it is the
    // retry. Its error can't tell a blip from a real problem (offline can read as signed out).
    const reported = previous?.status.outcome === "held" && previous.unreportedSince === undefined;
    const since = previous?.unreportedSince ?? now;
    const nextSlot =
      trigger === "scheduled" && task.nextRunAt !== null
        ? nextScheduledRunAt(
            when,
            DateTime.setZone(DateTime.makeUnsafe(now), DateTime.zoneMakeLocal()),
            DateTime.makeUnsafe(task.nextRunAt),
          )
        : null;
    let waits =
      nextSlot !== null && DateTime.toEpochMillis(nextSlot) - Date.parse(since) <= CHECK_GRACE_MS;
    /** Whether the final check, on its own tick, comes within `ms`. It is then the retry. */
    const finalWithin = (ms: number) =>
      Effect.map(
        DateTime.now,
        (at) => !due && cutoff !== undefined && DateTime.toEpochMillis(at) + ms >= cutoff,
      );
    // The one place a check's outcome is kept, and where the person is told of a problem (once) or
    // the warning is taken back. A card they replied to stays in the conversation (`listCards`).
    const save = ({ unreportedSince: _, ...next }: Watchman.CheckState) => {
      const held = next.status.outcome === "held";
      const committed: Watchman.CheckState = {
        ...next,
        ...(held && waits && !reported ? { unreportedSince: since } : {}),
        ...(trigger === "scheduled" && task.nextRunAt ? { scheduledFor: task.nextRunAt } : {}),
      };
      return sql
        .withTransaction(
          Effect.gen(function* () {
            const written = yield* sql`
              UPDATE assistant_schedule_links SET check_state_json = ${Watchman.encodeState(committed)}
              WHERE id = ${link.id} AND revision = ${link.revision} AND deleted_at IS NULL
              RETURNING id
            `;
            if (!written.length) return;
            if (!held) {
              yield* sql`
                UPDATE assistant_runs SET card = 0
                WHERE schedule_id = ${link.id} AND status = 'failed' AND base_run_id IS NULL
                  AND card = 1
              `;
            } else if (!waits && !reported) {
              yield* recordUnstarted(link, trigger, now, next.status.reason);
            }
          }),
        )
        .pipe(Effect.mapError(dbFailed), announced);
    };

    if (resuming) {
      // A deadline has no later slot to try. Keep the approved cursor and
      // counters intact and explain why the final check could not run.
      if (trigger === "scheduled" && due) {
        yield* save({
          ...previous,
          cursor: previous?.cursor ?? null,
          status: {
            checkedAt: now,
            lastSuccessAt: previous?.status.lastSuccessAt ?? null,
            checks: previous?.status.checks ?? 0,
            modelCalls: previous?.status.modelCalls ?? 0,
            outcome: "held",
            reason: "The previous job is still running. This one couldn’t start.",
          },
        });
      }
      return skip;
    }

    const approved = Watchman.decodeCheck(link.check_json);
    const evaluate = (from: Watchman.CheckState | undefined, at: string, manual: boolean) =>
      watchman.run(
        {
          check: approved,
          previous: from,
          now: at,
          due,
          repeat: when.type === "interval",
          manual,
        },
        live.pipe(
          Effect.map(({ conversation }) => conversation),
          Effect.mapError(() => hold("The schedule changed.")),
        ),
      );
    const stop = yield* Deferred.make<void>();
    pendingChecks.set(link.id, stop);
    const result = yield* Effect.gen(function* () {
      const first = yield* evaluate(previous, now, trigger === "manual");
      if (trigger === "manual") return first;
      // Asked only now, since the check itself can take a while, and whatever it says: its job may
      // still not start (`undelivered`). A retry gets a minute to finish as well as one to wait, so
      // it never holds up the final check (Watchman stops a check at 40 seconds).
      waits ||= yield* finalWithin(2 * CHECK_RETRY_MS);
      if (first.state.status.outcome !== "held" || waits) return first;
      // With no slot soon, a blip would cost this occurrence.
      yield* Effect.sleep(CHECK_RETRY_MS);
      // The computer can sleep through the wait.
      waits = yield* finalWithin(CHECK_RETRY_MS);
      if (waits) return first;
      // Before the person is told, Watchman may be asked again as Check again would; not after, or a
      // broken model would be paid for at every slot. A final check may always ask (`due`).
      return yield* evaluate(first.state, yield* nowIso, !reported);
    }).pipe(
      Effect.raceFirst(Deferred.await(stop)),
      Effect.ensuring(Effect.sync(() => pendingChecks.delete(link.id))),
    );
    if (!result) return skip;
    const { state, data, verify } = result;

    if (state.status.outcome !== "wake") {
      yield* save(state);
      return skip;
    }
    const busy =
      occupied ||
      (yield* orchestrator.getThreadShell(ThreadId.make(link.run_thread_id)).pipe(
        Effect.map((shell) => shell?.activeRunId != null),
        Effect.orElseSucceed(() => true),
      ));
    const ready = !busy && (yield* align.pipe(Effect.orElseSucceed(() => false)));
    const allowed = yield* Effect.result(verify);
    // Keep what Watchman spent and learned, but never mark the change handled until a run
    // actually owns it. A retry can re-read the input and reuse the answer without another call.
    const undelivered = (reason: string): Watchman.CheckState => ({
      ...previous,
      ...(allowed._tag === "Success" && state.answer ? { answer: state.answer } : {}),
      cursor: previous?.cursor ?? null,
      status: {
        ...state.status,
        outcome: "held",
        lastSuccessAt: previous?.status.lastSuccessAt ?? null,
        reason,
      },
    });
    if (!ready || allowed._tag === "Failure") {
      yield* save(
        undelivered(
          allowed._tag === "Failure"
            ? allowed.failure.message
            : busy
              ? "The previous job is still running. This one couldn’t start."
              : "The background model or permissions aren’t ready.",
        ),
      );
      return skip;
    }
    if (!due && cutoff !== undefined && Date.parse(yield* nowIso) >= cutoff) {
      // The final tick will re-read from the same cursor. Keep what this check spent and learned.
      yield* save({
        ...previous,
        ...(state.answer ? { answer: state.answer } : {}),
        cursor: previous?.cursor ?? null,
        status: { ...state.status, outcome: "quiet", reason: "Checking the deadline" },
      });
      return skip;
    }
    return {
      action: "wake",
      prompt: renderRunPrompt(jobOf(link), data),
      revision: link.revision,
      settle: (accepted) =>
        save(
          accepted
            ? state
            : undelivered("Background couldn’t start. Check the model and try again."),
        ).pipe(
          Effect.ignoreCause({ log: true, message: "A schedule checkpoint couldn’t be saved" }),
        ),
    };
  });

  const create = Effect.fn("AssistantSchedules.create")(function* (
    input: CreateAssistantScheduleInput,
  ) {
    if ((input.skill === undefined) === (input.instruction === undefined)) {
      return yield* refused(
        "invalid",
        "A schedule runs either a skill or an instruction, not both or neither.",
      );
    }
    if (input.when.type === "interval" && !input.check) {
      return yield* refused("invalid", "A repeating interval needs a check.");
    }
    if (
      input.when.type === "interval" &&
      input.when.until &&
      Date.parse(input.when.until) <= DateTime.toEpochMillis(yield* DateTime.now)
    ) {
      return yield* refused("invalid", "That deadline has passed.");
    }
    if (input.check) yield* validateApproval(input.assistantId, input.check);
    // Refused before a run thread is made for it; the base checks again when the task is saved.
    if (
      input.when.type === "once" &&
      input.enabled !== false &&
      Date.parse(input.when.runAt) <= DateTime.toEpochMillis(yield* DateTime.now)
    ) {
      return yield* refused("invalid", "That time has passed. Pick a time in the future.");
    }
    const skill =
      input.skill === undefined
        ? undefined
        : (yield* skillNames(input.assistantId)).find(
            (candidate) => candidate.slug === input.skill,
          );
    if (input.skill !== undefined && skill === undefined) {
      return yield* refused("invalid", `The assistant has no skill in skills/${input.skill}.`);
    }
    const id = yield* uuid;
    const link: LinkRow = {
      id,
      assistant_id: input.assistantId,
      task_id: taskIdOf(id),
      run_thread_id: null,
      title:
        input.title ??
        defaultTitle({ skillName: skill?.name ?? null, instruction: input.instruction ?? null }),
      when_json: encodeWhen(input.when),
      check_json: input.check ? Watchman.encodeCheck(input.check) : null,
      check_state_json: null,
      revision: 0,
      skill: input.skill ?? null,
      instruction: input.instruction ?? null,
      timeout_minutes: input.timeoutMinutes ?? DEFAULT_RUN_TIMEOUT_MINUTES,
      enabled: input.enabled === false ? 0 : 1,
      created_at: yield* nowIso,
      expected_at: null,
      deleted_at: null,
    };
    const made = yield* locked(
      Effect.gen(function* () {
        // Read under the lock: an archive marks the row, then pauses schedules under this lock, so a
        // schedule made here is either refused or paused by it.
        const assistant = yield* requireAssistant(input.assistantId);
        yield* refuseArchived(assistant);
        if (input.check) yield* recheckApproval(assistant, input.check);
        // The row first: a crash after it leaves a schedule the repair finishes.
        yield* sql`
          INSERT INTO assistant_schedule_links (id, assistant_id, task_id, title, when_json, skill,
            instruction, timeout_minutes, enabled, created_at, check_json)
          VALUES (${link.id}, ${link.assistant_id}, ${link.task_id}, ${link.title}, ${link.when_json},
            ${link.skill}, ${link.instruction}, ${link.timeout_minutes}, ${link.enabled},
            ${link.created_at}, ${link.check_json})
        `.pipe(Effect.mapError(dbFailed));
        return yield* Effect.gen(function* () {
          const thread = yield* ensureRunThread(link, assistant);
          const task = yield* saveTask(link, assistant, thread, undefined, link.enabled === 1);
          yield* setExpected(link.id, task.nextRunAt);
          return { ...link, run_thread_id: thread.id, expected_at: task.nextRunAt };
        }).pipe(
          // A failure removes what was made; the run thread stays in the base's archive.
          Effect.tapError(() =>
            Effect.gen(function* () {
              yield* tasks.delete({ id: ScheduledTaskId.make(link.task_id) }).pipe(Effect.ignore);
              const current = yield* findLink(link.id).pipe(Effect.orElseSucceed(() => undefined));
              yield* sql`DELETE FROM assistant_schedule_links WHERE id = ${link.id}`.pipe(
                Effect.ignore,
              );
              yield* publish.pipe(Effect.ignore);
              if (current?.run_thread_id != null) yield* archiveThread(current.run_thread_id);
            }),
          ),
        );
      }),
    );
    return yield* present(made);
  });

  const archiveThread = (threadId: string) =>
    findThread(threadId).pipe(
      Effect.flatMap((thread) =>
        thread === null || thread.archivedAt !== null
          ? Effect.void
          : uuid.pipe(
              Effect.flatMap((nonce) =>
                orchestrator.dispatch({
                  type: "thread.archive",
                  commandId: CommandId.make(`${TASK_COMMAND_PREFIX}archive:${nonce}`),
                  threadId: thread.id,
                }),
              ),
            ),
      ),
      Effect.ignoreCause({ log: true, message: "A run thread was left unarchived" }),
    );

  const update = Effect.fn("AssistantSchedules.update")(function* (
    input: UpdateAssistantScheduleInput,
    replacement?: {
      readonly assistantId: string;
      readonly check: ApprovedAssistantCheck | undefined;
    },
  ) {
    if (input.skill !== undefined && input.instruction !== undefined) {
      return yield* refused(
        "invalid",
        "A schedule runs either a skill or an instruction, not both.",
      );
    }
    const currentLink = requireLink(input.id).pipe(
      Effect.filterOrFail(
        (link) =>
          (input.ifRevision === undefined || link.revision === input.ifRevision) &&
          (!replacement || replacement.assistantId === link.assistant_id),
        () => refused("invalid", "This schedule changed. Review it again."),
      ),
    );
    if (replacement?.check) {
      yield* currentLink;
      yield* validateApproval(replacement.assistantId, replacement.check);
    }
    const saved = yield* locked(
      Effect.gen(function* () {
        const link = yield* currentLink;
        const assistant = yield* requireAssistant(link.assistant_id);
        if (replacement) yield* refuseArchived(assistant);
        if (replacement?.check) yield* recheckApproval(assistant, replacement.check);
        const check = replacement
          ? replacement.check
            ? Watchman.encodeCheck(replacement.check)
            : null
          : link.check_json;
        if (
          input.skill !== undefined &&
          !(yield* skillNames(assistant.id)).some((skill) => skill.slug === input.skill)
        ) {
          return yield* refused("invalid", `The assistant has no skill in skills/${input.skill}.`);
        }
        if ((input.when ?? decodeWhen(link.when_json)).type === "interval" && check === null) {
          return yield* refused("invalid", "A repeating interval needs a check.");
        }
        if (
          input.when?.type === "interval" &&
          input.when.until &&
          Date.parse(input.when.until) <= DateTime.toEpochMillis(yield* DateTime.now)
        ) {
          return yield* refused("invalid", "That deadline has passed.");
        }
        const next: LinkRow = {
          ...link,
          revision: link.revision + 1,
          check_json: check,
          check_state_json: replacement ? null : link.check_state_json,
          enabled: replacement ? 1 : link.enabled,
          title: input.title ?? link.title,
          when_json: input.when === undefined ? link.when_json : encodeWhen(input.when),
          skill: input.instruction !== undefined ? null : (input.skill ?? link.skill),
          instruction: input.skill !== undefined ? null : (input.instruction ?? link.instruction),
          timeout_minutes: input.timeoutMinutes ?? link.timeout_minutes,
        };
        const thread = yield* ensureRunThread(link, assistant);
        const existing = yield* taskOf(link);
        // The task first: the base refuses a time that has passed, and then nothing changes.
        const task = yield* saveTask(
          { ...next, run_thread_id: thread.id },
          assistant,
          thread,
          existing,
          replacement ? true : (existing?.enabled ?? link.enabled === 1),
        );
        yield* sql`
          UPDATE assistant_schedule_links
          SET check_json = ${next.check_json}, enabled = ${next.enabled},
              check_state_json = CASE WHEN ${replacement !== undefined} THEN NULL ELSE check_state_json END,
              title = ${next.title}, when_json = ${next.when_json}, skill = ${next.skill},
              instruction = ${next.instruction}, timeout_minutes = ${next.timeout_minutes},
              expected_at = ${task.nextRunAt}, revision = revision + 1
          WHERE id = ${link.id}
        `.pipe(Effect.mapError(dbFailed));
        yield* interruptCheck(link.id);
        if (replacement) yield* cancelActive(link.id);
        yield* publish;
        yield* syncRunThread({ ...next, run_thread_id: thread.id });
        return { ...next, run_thread_id: thread.id, expected_at: task.nextRunAt };
      }),
    );
    return yield* present(saved);
  });

  const setEnabled = (id: string, enabled: boolean, stopFor?: string) =>
    locked(
      Effect.gen(function* () {
        const link = yield* requireLink(id);
        const assistant = yield* requireAssistant(link.assistant_id);
        if (stopFor !== undefined && link.assistant_id !== stopFor)
          return yield* refused("not_found", "That schedule isn’t yours.");
        if (enabled) yield* refuseArchived(assistant);
        const existing = yield* taskOf(link);
        if (
          enabled &&
          isDone(decodeWhen(link.when_json), existing, DateTime.toEpochMillis(yield* DateTime.now))
        ) {
          return yield* refused(
            "invalid",
            "Its time has passed. Give it a new time, or run it now.",
          );
        }
        let nextRunAt: string | null = null;
        if (existing === undefined) {
          const thread = yield* ensureRunThread(link, assistant);
          nextRunAt = (yield* saveTask(link, assistant, thread, undefined, enabled)).nextRunAt;
        } else {
          nextRunAt = (yield* tasks
            .setEnabled({ id: existing.id, enabled })
            .pipe(Effect.mapError(taskFailed))).task.nextRunAt;
        }
        yield* sql`
          UPDATE assistant_schedule_links SET enabled = ${enabled ? 1 : 0}, revision = revision + 1, expected_at = ${nextRunAt}
          WHERE id = ${link.id}
        `.pipe(Effect.mapError(dbFailed));
        yield* interruptCheck(link.id);
        if (!enabled && (link.check_json !== null || stopFor !== undefined))
          yield* cancelActive(link.id);
        return {
          ...link,
          revision: link.revision + 1,
          enabled: enabled ? 1 : 0,
          expected_at: nextRunAt,
        };
      }),
    ).pipe(Effect.flatMap((link) => present(link)));

  const activeRuns = (where: Statement.Fragment) =>
    sql<RunRow>`
      SELECT r.*, '' AS title FROM assistant_runs r
      WHERE r.status IN ('running', 'waiting') AND ${where}
    `.pipe(Effect.mapError(dbFailed));

  const cancelActive = Effect.fn("AssistantSchedules.cancelActive")(function* (id: string) {
    for (const row of yield* activeRuns(sql`r.schedule_id = ${id}`)) {
      yield* requestStop(row, "cancelled");
    }
  });

  /** Finishes a delete: runs stopped, the task deleted, the run thread archived, the rows gone. */
  const finishDelete = Effect.fn("AssistantSchedules.finishDelete")(function* (link: LinkRow) {
    yield* interruptCheck(link.id);
    // Its rows go with it, so its runs are asked to stop without waiting to record how they ended.
    for (const row of yield* activeRuns(sql`r.schedule_id = ${link.id}`)) {
      yield* stopBaseRun(row, "Schedule deleted");
    }
    yield* tasks
      .delete({ id: ScheduledTaskId.make(link.task_id) })
      .pipe(Effect.mapError(failed("The schedule's trigger could not be deleted")));
    // Keep the tombstone for restart recovery if archiving fails. No check can fire meanwhile.
    yield* archiveForDelete(link);
    yield* sql`DELETE FROM assistant_schedule_links WHERE id = ${link.id}`.pipe(
      Effect.mapError(dbFailed),
    );
    problems.delete(link.id);
    yield* publish;
  });

  const startDelete = (link: LinkRow) =>
    nowIso.pipe(
      Effect.flatMap(
        (now) => sql`
          UPDATE assistant_schedule_links SET deleted_at = COALESCE(deleted_at, ${now})
          WHERE id = ${link.id}
        `,
      ),
      Effect.mapError(dbFailed),
      Effect.andThen(finishDelete(link)),
    );

  /**
   * A schedule's run thread, when a delete has to archive it: refused while work it delegated still
   * acts. It only reads, so every schedule can be asked before anything of any of them is touched.
   */
  const threadToArchive = Effect.fn("AssistantSchedules.threadToArchive")(function* (
    link: LinkRow,
  ) {
    const thread = yield* findThread(link.run_thread_id);
    if (thread === null || thread.archivedAt !== null) return null;
    const { subagents } = yield* projections
      .getThreadRecords(thread.id, ["subagents"])
      .pipe(Effect.mapError(failed("The run thread could not be read")));
    if (hasWorkingDelegates(subagents)) return yield* refused("busy", STILL_WORKING);
    return thread;
  });

  /** Recheck delegates immediately before archiving, including on restart. */
  const archiveForDelete = Effect.fn("AssistantSchedules.archiveForDelete")(function* (
    link: LinkRow,
  ) {
    const thread = yield* threadToArchive(link);
    if (thread === null) return;
    yield* orchestrator
      .dispatch({
        type: "thread.archive",
        commandId: CommandId.make(`${TASK_COMMAND_PREFIX}archive:${yield* uuid}`),
        threadId: thread.id,
      })
      .pipe(Effect.mapError(failed("The run thread could not be archived")));
  });

  const remove = (id: string) =>
    locked(
      Effect.gen(function* () {
        const link = yield* requireLink(id);
        yield* threadToArchive(link);
        yield* startDelete(link);
      }),
    ).pipe(Effect.withSpan("AssistantSchedules.remove"));

  /**
   * Validate against both histories under the lock. A checked run releases it before waiting on
   * a connector or provider. The scheduler owns the run slot and the gate revalidates the revision.
   */
  const runNow = Effect.fn("AssistantSchedules.runNow")(function* (
    id: string,
    seen: RunNowSeen = {},
  ) {
    const dispatch = yield* locked(
      Effect.gen(function* () {
        const link = yield* requireLink(id);
        const assistant = yield* requireAssistant(link.assistant_id);
        yield* refuseArchived(assistant);
        const thread = yield* ensureRunThread(link, assistant);
        const { runs } = yield* projections
          .getThreadRecords(thread.id, ["runs"])
          .pipe(Effect.mapError(failed("The run thread could not be read")));
        // What the person saw must still be so, in our history and in the base's, which our history
        // can trail: a newer run of the schedule, or a missed record that changed, refuses. Only the
        // runs the observer would record as the schedule's count: its own scheduled messages.
        const scheduleRuns =
          seen.ifLastRun === undefined && seen.ifMissed === undefined
            ? []
            : yield* scheduleRunsOf(link, runs);
        if (seen.ifLastRun !== undefined) {
          const ours = yield* lastRun(link.id);
          if (ours === null || ours.id !== seen.ifLastRun || newerBaseRun(ours, scheduleRuns)) {
            return yield* refused("invalid", "This schedule has run since. Look at it again.");
          }
        }
        if (seen.ifMissed !== undefined) {
          const open = yield* latestMissed(
            link.id,
            Watchman.decodeState(link.check_state_json)?.status.lastSuccessAt,
          );
          // A run since the record's first occurrence settles it, though our history may not say yet;
          // that occurrence is read from our record, which matched what was seen.
          const firstAt =
            open === null ? undefined : Option.getOrUndefined(DateTime.make(open.firstAt));
          if (
            open === null ||
            open.runId !== seen.ifMissed.runId ||
            open.count !== seen.ifMissed.count ||
            open.lastAt !== seen.ifMissed.lastAt ||
            open.firstAt !== seen.ifMissed.firstAt ||
            firstAt === undefined ||
            scheduleRuns.some((run) => DateTime.isGreaterThanOrEqualTo(run.requestedAt, firstAt))
          ) {
            return yield* refused("invalid", "Those missed runs have changed. Look at them again.");
          }
        }
        const busy =
          pendingChecks.has(link.id) ||
          runs.some((run) => !TERMINAL_BASE_RUN.has(run.status)) ||
          (yield* activeRuns(sql`r.schedule_id = ${link.id} AND r.stop_requested IS NULL`)).length >
            0;
        if (busy) {
          return yield* refused(
            "busy",
            "A run of this schedule is still going. Cancel it, or wait for it.",
          );
        }
        // A once task the base removed after its run is made again, paused, to run by hand.
        const existing = yield* taskOf(link);
        if (
          link.check_json !== null &&
          (link.enabled !== 1 ||
            !existing?.enabled ||
            isDone(
              decodeWhen(link.when_json),
              existing,
              DateTime.toEpochMillis(yield* DateTime.now),
            ))
        ) {
          return yield* refused("invalid", "This check is paused or has ended.");
        }
        if (existing === undefined) yield* saveTask(link, assistant, thread, undefined, false);
        else if (existing.threadId !== thread.id) {
          yield* saveTask(link, assistant, thread, existing, existing.enabled);
        }
        const start = Effect.gen(function* () {
          const startedAt = yield* nowIso;
          const result = yield* tasks
            .runNow({ id: ScheduledTaskId.make(link.task_id) })
            .pipe(Effect.provideService(ManualCheckRevision, link.revision), Effect.result);
          if (link.check_json !== null && (yield* findLink(link.id))?.revision !== link.revision) {
            return { link, reason: undefined };
          }
          if (
            result._tag === "Failure" &&
            result.failure.message === ScheduledTasks.TASK_ALREADY_RUNNING
          )
            return yield* refused("busy", "This schedule is already running.");
          const reason =
            result._tag === "Failure"
              ? describe(result.failure)
              : result.success.threadId === null && !result.success.skipped
                ? (result.success.task.lastRunError ?? null)
                : undefined;
          // A checked dispatch records a refusal with its checkpoint. An earlier scheduler
          // failure (before a dispatch result exists) still needs a card.
          if (reason !== undefined && (link.check_json === null || result._tag === "Failure")) {
            yield* recordUnstarted(
              { ...link, run_thread_id: thread.id },
              "manual",
              startedAt,
              reason,
            );
          }
          return { link, reason };
        });
        return link.check_json === null ? Effect.succeed(yield* start) : start;
      }),
    );
    const outcome = yield* dispatch;
    if (outcome.reason !== undefined) {
      return yield* new PatchyAssistantError({
        reason: "failed",
        message: `The run couldn't start: ${outcome.reason ?? "no reason was given."}`,
      });
    }
    return yield* present((yield* findLink(id)) ?? outcome.link);
  });

  const listRuns = Effect.fn("AssistantSchedules.listRuns")(function* (
    input: ListAssistantRunsInput,
  ) {
    const since =
      input.since === undefined
        ? undefined
        : Option.match(DateTime.make(input.since), {
            onNone: () => null,
            onSome: DateTime.formatIso,
          });
    if (since === null) return yield* refused("invalid", "That isn't a time Patchy can read.");
    const filters = [
      ...(input.assistantId === undefined ? [] : [sql`r.assistant_id = ${input.assistantId}`]),
      ...(input.scheduleId === undefined ? [] : [sql`r.schedule_id = ${input.scheduleId}`]),
      ...(input.active === true ? [sql`r.status IN ('running', 'waiting')`] : []),
      // One UTC instant, as the rows are written, so nothing hangs on SQLite reading an offset.
      ...(since === undefined
        ? []
        : [
            sql`(julianday(r.started_at) >= julianday(${since})
              OR julianday(r.finished_at) >= julianday(${since}))`,
          ]),
    ];
    const where = filters.length === 0 ? sql`1 = 1` : sql.and(filters);
    // Every run going, or every run of a window: a day holds at most a few per schedule.
    const limit =
      input.limit ??
      (input.since === undefined && input.active !== true ? DEFAULT_RUNS_LISTED : -1);
    const runs = yield* sql<RunRow>`
      SELECT r.*, COALESCE(r.schedule_title, l.title) AS title FROM assistant_runs r JOIN assistant_schedule_links l ON l.id = r.schedule_id
      WHERE ${where} AND l.deleted_at IS NULL
      ORDER BY r.started_at DESC, r.rowid DESC LIMIT ${limit}
    `.pipe(Effect.mapError(dbFailed));
    const scheduleFilter = [
      ...(input.assistantId === undefined ? [] : [sql`assistant_id = ${input.assistantId}`]),
      ...(input.scheduleId === undefined ? [] : [sql`id = ${input.scheduleId}`]),
    ];
    const schedules = yield* sql<Pick<LinkRow, "id" | "check_state_json">>`
      SELECT id, check_state_json FROM assistant_schedule_links
      WHERE deleted_at IS NULL AND ${scheduleFilter.length === 0 ? sql`1 = 1` : sql.and(scheduleFilter)}
    `.pipe(Effect.mapError(dbFailed));
    const missed: Array<AssistantMissedFor> = [];
    for (const schedule of schedules) {
      const open = yield* latestMissed(
        schedule.id,
        Watchman.decodeState(schedule.check_state_json)?.status.lastSuccessAt,
      );
      if (open !== null) missed.push({ scheduleId: schedule.id, ...open });
    }
    return { runs: runs.map(toRun), missed };
  });

  /** Asks a going run to stop; it reads as `stopping` until the base has stopped it. */
  const cancelRun = Effect.fn("AssistantSchedules.cancelRun")(function* (id: string) {
    const row = yield* requireRun(id);
    // Asked again while stopping, the stop is sent again.
    if (!(yield* requestStop(row, "cancelled"))) {
      return yield* refused("invalid", "That run has already ended.");
    }
    return toRun(yield* requireRun(id));
  });

  // A failed run was always a card, even once a check that works has taken it away (`save`). The
  // person can be writing a reply to it just then.
  const wasCard = (row: RunRow) => row.card === 1 || row.status === "failed";
  const requireCard = (id: string) =>
    requireRun(id).pipe(
      Effect.filterOrFail(wasCard, () => refused("not_found", `No card has the id ${id}.`)),
    );

  const listCards = Effect.fn("AssistantSchedules.listCards")(function* (
    input: ListAssistantCardsInput,
  ) {
    const rows = yield* runRows(
      input.includeAcknowledged === true
        ? sql`r.assistant_id = ${input.assistantId} AND (r.card = 1 OR r.acknowledged_at IS NOT NULL)`
        : sql`r.assistant_id = ${input.assistantId} AND r.card = 1 AND r.acknowledged_at IS NULL`,
    );
    return rows.map(toCard);
  });

  const acknowledgeCard = Effect.fn("AssistantSchedules.acknowledgeCard")(function* (id: string) {
    yield* requireCard(id);
    yield* sql`
      UPDATE assistant_runs SET acknowledged_at = COALESCE(acknowledged_at, ${yield* nowIso})
      WHERE id = ${id}
    `.pipe(Effect.mapError(dbFailed), announced);
    return toCard(yield* requireCard(id));
  });

  const cardReplyContext = Effect.fn("AssistantSchedules.cardReplyContext")(function* (id: string) {
    return renderCardReplyContext(
      toCard(yield* requireCard(id)),
      DateTime.zoneToString(DateTime.zoneMakeLocal()),
    );
  });

  /**
   * The intake's side of Reply: a message whose composer says it replies to a card of its assistant,
   * not yet replied, carries what that run reported. The card is marked replied only once the base
   * accepts the message (`settleReply`); a refused message leaves it as it was, for the retry.
   */
  const attachReply = Effect.fn("AssistantSchedules.attachReply")(
    function* (assistantId: string, messageId: string, cardId: string) {
      const row = yield* findRun(cardId);
      if (
        row === undefined ||
        !wasCard(row) ||
        row.assistant_id !== assistantId ||
        row.acknowledged_at !== null
      ) {
        return null;
      }
      replying.set(messageId, cardId);
      return cardReplyAttachment(toCard(row), DateTime.zoneToString(DateTime.zoneMakeLocal()));
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A reply to a card went without its run", cause).pipe(Effect.as(null)),
        ),
      ),
  );

  const settleReply = (messageId: string, accepted: boolean) =>
    Effect.suspend(() => {
      const cardId = replying.get(messageId);
      replying.delete(messageId);
      return cardId === undefined || !accepted
        ? Effect.void
        : acknowledgeCard(cardId).pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("A replied card was not marked replied", cause),
            ),
          );
    });

  const stepsOf = Effect.fn("AssistantSchedules.runSteps")(function* (id: string) {
    const row = yield* requireRun(id);
    if (row.base_run_id === null) return [];
    const baseRunId = RunId.make(row.base_run_id);
    const ids = [baseRunId];
    if (row.origin_run_id && row.origin_run_id !== baseRunId) {
      const current = yield* baseRunOf(row.run_thread_id, baseRunId);
      const chain = current && (yield* attemptChain(current));
      if (chain?.root.id === row.origin_run_id) ids.unshift(...chain.ancestors.reverse());
    }
    const { turnItems, messages } = yield* projections
      .getThreadRecords(ThreadId.make(row.run_thread_id), ["turnItems", "messages"], {
        turnItemRunIds: ids,
        messageRunIds: ids,
      })
      .pipe(Effect.mapError(failed("The run could not be read")));
    const texts = new Map(messages.map((message) => [message.id, message.text]));
    // Ordinals can restart at each attempt. Preserve the chain order first.
    const byRun = Map.groupBy(turnItems, (item) => item.runId);
    return ids.flatMap((id) =>
      runSteps(byRun.get(id) ?? [], (messageId) => texts.get(MessageId.make(messageId))),
    );
  });

  const list = Effect.fn("AssistantSchedules.list")(function* (assistantId?: string) {
    if (assistantId !== undefined) yield* requireAssistant(assistantId);
    const known = yield* allTasks;
    const own = (yield* links).filter(
      (link) =>
        (assistantId === undefined || link.assistant_id === assistantId) &&
        link.deleted_at === null,
    );
    const latest = yield* latestOfAll();
    return {
      schedules: yield* Effect.forEach(own, (link) => present(link, known, latest)),
      timeZone: DateTime.zoneToString(DateTime.zoneMakeLocal()),
    };
  });

  const runThreads = Effect.map(links, (all) =>
    all.flatMap((link) =>
      link.run_thread_id === null
        ? []
        : [
            {
              threadId: ThreadId.make(link.run_thread_id),
              assistantId: link.assistant_id,
              scheduleId: link.id,
            },
          ],
    ),
  );

  const pauseAll = (assistantId: string) =>
    locked(
      Effect.gen(function* () {
        const known = yield* allTasks;
        for (const link of yield* links) {
          if (link.assistant_id !== assistantId || link.deleted_at !== null) continue;
          const task = known.find((candidate) => candidate.id === link.task_id);
          if (task?.enabled === true) {
            yield* tasks
              .setEnabled({ id: task.id, enabled: false })
              .pipe(Effect.mapError(taskFailed));
          }
          yield* sql`
            UPDATE assistant_schedule_links SET enabled = 0, revision = revision + 1, expected_at = NULL WHERE id = ${link.id}
          `.pipe(Effect.mapError(dbFailed));
          yield* interruptCheck(link.id);
        }
        // Nothing of an archived assistant keeps working or waiting on the person.
        for (const row of yield* activeRuns(sql`r.assistant_id = ${assistantId}`)) {
          yield* requestStop(row, "cancelled");
        }
      }),
    ).pipe(Effect.withSpan("AssistantSchedules.pauseAll"));

  const refuseWhileWorking = (assistantId: string) =>
    locked(
      Effect.gen(function* () {
        const own = (yield* links).filter((link) => link.assistant_id === assistantId);
        for (const link of own) yield* threadToArchive(link);
      }),
    ).pipe(Effect.withSpan("AssistantSchedules.refuseWhileWorking"));

  const removeAll = (assistantId: string) =>
    locked(
      Effect.gen(function* () {
        const own = (yield* links).filter((link) => link.assistant_id === assistantId);
        // Every run thread is asked first: one still working refuses before any thread is archived
        // (which cancels what it has queued) or any schedule removed.
        for (const link of own) yield* threadToArchive(link);
        for (const link of own) yield* startDelete(link);
      }),
    ).pipe(Effect.withSpan("AssistantSchedules.removeAll"));

  /** Brings one schedule in step with its row, under the lock; a failure is kept as its `problem`. */
  const repairOne = (id: string) =>
    locked(
      Effect.gen(function* () {
        const link = yield* findLink(id);
        if (link === undefined) return;
        if (link.deleted_at !== null) return yield* finishDelete(link);
        const assistant = yield* requireAssistant(link.assistant_id);
        const thread = yield* ensureRunThread(link, assistant);
        const task = yield* taskOf(link);
        const archived = assistant.archived_at !== null;
        if (task === undefined) {
          // A once task the base removed after its run is spent, never made again.
          if (
            !isDone(
              decodeWhen(link.when_json),
              undefined,
              DateTime.toEpochMillis(yield* DateTime.now),
            )
          ) {
            const made = yield* saveTask(link, assistant, thread, undefined, link.enabled === 1);
            yield* setExpected(link.id, made.nextRunAt);
          }
        } else if (task.threadId !== thread.id) {
          yield* saveTask(link, assistant, thread, task, task.enabled && !archived);
        } else if (archived && task.enabled) {
          yield* tasks
            .setEnabled({ id: task.id, enabled: false })
            .pipe(Effect.mapError(taskFailed));
        }
        yield* syncRunThread({ ...link, run_thread_id: thread.id });
        problems.delete(id);
      }),
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* () {
          problems.set(id, "Its run thread or trigger couldn't be repaired.");
          yield* Effect.logWarning("A schedule could not be repaired", { scheduleId: id, cause });
        }),
      ),
      Effect.withSpan("AssistantSchedules.repairOne"),
    );

  /**
   * Our history brought in step with the base's: every run of a schedule's message on its run thread
   * gets a record if it has none (a dispatch just before a crash, or while nothing was following),
   * and runs left going are settled from how the base left them; one it no longer has failed.
   */
  const reconcileRuns = Effect.gen(function* () {
    for (const link of yield* links) {
      if (link.run_thread_id === null || link.deleted_at !== null) continue;
      const { runs } = yield* projections
        .getThreadRecords(ThreadId.make(link.run_thread_id), ["runs"])
        .pipe(Effect.orElseSucceed(() => ({ runs: [] })));
      const held = yield* sql<{ readonly base_run_id: string | null; readonly started_at: string }>`
        SELECT base_run_id, started_at FROM assistant_runs WHERE schedule_id = ${link.id}
      `.pipe(Effect.mapError(dbFailed));
      const heldIds = new Set(held.map((row) => row.base_run_id));
      // What isn't held is new only if it is still going, or started after everything held (after
      // the schedule was made, when nothing is): a pruned or deleted old run stays gone.
      const newest = Math.max(
        Date.parse(link.created_at),
        ...held.map((row) => Date.parse(row.started_at)),
      );
      for (const run of runs) {
        const isNew =
          !TERMINAL_BASE_RUN.has(run.status) || DateTime.toEpochMillis(run.requestedAt) > newest;
        if (heldIds.has(run.id) || isNew) yield* observeRun(run);
      }
    }
    for (const row of yield* activeRuns(sql`1 = 1`)) {
      const read =
        row.base_run_id === null
          ? undefined
          : yield* baseRunOf(row.run_thread_id, row.base_run_id).pipe(Effect.result);
      // Unreadable now, it is left going: the time limit's checks settle it later.
      if (read?._tag === "Failure") continue;
      const run = read?.success;
      if (run === undefined) yield* finish(row, "failed", "Patchy stopped before it finished.");
      else yield* observeRun(run);
    }
  }).pipe(Effect.withSpan("AssistantSchedules.reconcileRuns"));

  /** Our tasks with no schedule (an interrupted delete) never run unregistered: deleted. */
  const deleteOrphanTasks = Effect.gen(function* () {
    const known = new Set((yield* links).map((link) => link.task_id));
    for (const task of yield* allTasks) {
      if (task.id.startsWith(OUR_TASK_PREFIX) && !known.has(task.id)) {
        yield* tasks
          .delete({ id: task.id })
          .pipe(Effect.mapError(failed("An orphaned task stayed")));
        yield* Effect.logInfo("Deleted a scheduled task whose schedule is gone", {
          taskId: task.id,
        });
      }
    }
  });

  const repair = Effect.gen(function* () {
    yield* deleteOrphanTasks;
    yield* Effect.forEach(yield* links, (link) => repairOne(link.id), { discard: true });
    yield* reconcileRuns;
    yield* publish;
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Schedules were not repaired", cause)),
    Effect.withSpan("AssistantSchedules.repair"),
  );

  /**
   * Before the scheduler can fire anything (plain writes to the base's tasks, no dispatch): tasks of
   * ours with no schedule, or whose delete a crash interrupted, are deleted; an archived assistant's
   * tasks are paused; and a once task whose time came while Patchy wasn't running is recorded as
   * missed and paused, so it is offered as Run now, like any other missed run, instead of running late.
   */
  const disarm = Effect.gen(function* () {
    yield* deleteOrphanTasks;
    const known = yield* allTasks;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    for (const link of yield* links) {
      const task = known.find((candidate) => candidate.id === link.task_id);
      if (link.deleted_at !== null) {
        yield* tasks.delete({ id: ScheduledTaskId.make(link.task_id) }).pipe(Effect.ignore);
        continue;
      }
      if (task === undefined || !task.enabled) continue;
      const assistant = yield* findAssistant(link.assistant_id);
      const when = decodeWhen(link.when_json);
      const cutoff =
        when.type === "interval" ? when.until : when.type === "once" ? task.nextRunAt : null;
      const late = task.nextRunAt !== null && cutoff != null && Date.parse(cutoff) <= nowMs;
      if (assistant?.archived_at == null && !late) continue;
      // Paused first; the miss is recorded only once the pause holds. If it fails, nothing is
      // recorded and the base does what it would have.
      yield* Effect.gen(function* () {
        yield* tasks.setEnabled({ id: task.id, enabled: false }).pipe(Effect.mapError(taskFailed));
        // Its last run may still wait on a usage limit. Nobody changed what was approved, so a new
        // revision would only refuse the resume.
        const waiting = assistant?.archived_at == null && (yield* recovering(link.id));
        yield* sql`
          UPDATE assistant_schedule_links SET enabled = ${waiting ? link.enabled : 0},
            revision = revision + ${waiting ? 0 : 1}, expected_at = NULL
          WHERE id = ${link.id}
        `.pipe(Effect.mapError(dbFailed));
        if (late && link.check_json !== null) {
          yield* recordUnstarted(
            link,
            "scheduled",
            cutoff,
            "The check’s time passed while Patchy was offline.",
          );
        } else if (late) {
          yield* recordMissed(link, {
            firstAt: task.nextRunAt!,
            lastAt: task.nextRunAt!,
            count: 1,
          });
        }
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("A schedule was not disarmed", { scheduleId: link.id, cause }),
        ),
      );
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Schedules were not disarmed", cause)),
    Effect.withSpan("AssistantSchedules.disarm"),
  );

  const follow = <A, E>(
    changes: Stream.Stream<A, E>,
    apply: (change: A) => Effect.Effect<unknown, PatchyAssistantError>,
  ) =>
    Effect.forkScoped(
      Stream.runForEach(changes, (change) =>
        apply(change).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("A schedule change was not followed", cause),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Schedules stopped following changes", cause),
        ),
      ),
      { startImmediately: true },
    );

  // Registered, disarmed and following run events before the scheduler can dispatch, so no run of
  // a schedule's goes unrecorded; the repair then reconciles with what the base already holds.
  yield* publish;
  yield* disarm;
  // Threads the base's schedules are bound to stay in Recent, known before the first settling sweep.
  setScheduleBoundThreads(yield* allTasks.pipe(Effect.orElseSucceed(() => [])));
  yield* follow(tasks.subscribeList(), (list) =>
    Effect.sync(() => setScheduleBoundThreads(list.tasks)),
  );
  yield* follow(orchestrator.streamDomainEvents, (event) => {
    if (runThreadFor(event.threadId) !== undefined) {
      if (event.type === "run.created" || event.type === "run.updated") {
        return observeRun(event.payload);
      }
      if (
        event.type === "thread.metadata-updated" &&
        event.payload.limitRecovery?.autoResume === false
      ) {
        return announced(
          sql`
          UPDATE assistant_runs SET status = 'cancelled', finished_at = ${DateTime.formatIso(event.occurredAt)},
            resume_at = NULL
          WHERE run_thread_id = ${event.threadId} AND base_run_id = ${event.payload.limitRecovery.runId}
            AND resume_at IS NOT NULL AND stop_requested IS NULL
        `.pipe(Effect.mapError(dbFailed), Effect.asVoid),
        );
      }
      return event.type === "runtime-request.updated"
        ? observeRequest(event.threadId, event.runId, event.payload)
        : Effect.void;
    }
    // An assistant's conversation changed its model, modes or name: its run threads follow.
    const assistant = assistantForThread(event.threadId);
    return assistant !== undefined &&
      (event.type === "thread.metadata-updated" ||
        event.type === "thread.model-selection-updated" ||
        event.type === "thread.runtime-mode-updated" ||
        event.type === "thread.interaction-mode-updated" ||
        event.type === "thread.provider-switched")
      ? syncAssistant(assistant.id)
      : Effect.void;
  });
  tasks.setAssistantCheck?.((task, trigger, occupied) =>
    beforeRun(task, trigger, occupied).pipe(
      Effect.catchCause(() =>
        Effect.logWarning("An assistant schedule couldn’t be checked", { taskId: task.id }).pipe(
          Effect.as({
            action: "fail",
            reason: "The schedule couldn’t be checked. Try again.",
          } as const),
        ),
      ),
    ),
  );
  setReportHook(report);
  setReplyHooks({ attach: attachReply, settle: settleReply });
  // Where the base resolves a run's policy, before the agent gets the prompt: an archived or
  // unreadable assistant's run fails its start (the observer's cancel is the second line for an
  // archive). Otherwise it starts no broader than its conversation.
  setRunModeHook((input) =>
    Effect.gen(function* () {
      const owner = runThreadFor(input.thread.id);
      const refuse = (reason: string) => {
        refusedStarts.set(input.thread.id, reason);
        return new RuntimePolicyResolveError({
          projectId: ProjectId.make(input.thread.projectId),
          providerInstanceId: ProviderInstanceId.make(input.modelSelection.instanceId),
          cause: reason,
        });
      };
      const read =
        owner === undefined ? undefined : yield* Effect.result(findAssistant(owner.assistantId));
      if (read?._tag === "Failure") {
        return yield* refuse(
          "Its assistant couldn't be read, so the run didn't start. Run it again.",
        );
      }
      const assistant = read?.success;
      if (assistant === undefined || assistant.archived_at !== null) {
        return yield* refuse("Its assistant is archived or gone, so the run didn't start.");
      }
      const conversation = yield* findThread(assistant.thread_id).pipe(
        Effect.orElseSucceed(() => null),
      );
      let messageId = input.messageId;
      if (owner && input.run && previousAttemptId(input.run)) {
        const attempt = yield* occurrence(input.run, taskIdOf(owner.scheduleId)).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (!attempt) return yield* refuse("The original scheduled run could not be verified.");
        const [record] = yield* sql<Pick<RunRow, "status" | "stop_requested">>`
          SELECT status, stop_requested FROM assistant_runs
          WHERE schedule_id = ${owner.scheduleId} AND run_thread_id = ${input.thread.id}
            AND (origin_run_id = ${attempt.root.id} OR base_run_id = ${attempt.root.id})
        `.pipe(Effect.mapError(() => refuse("The original scheduled run could not be verified.")));
        if (
          record?.stop_requested ||
          record?.status === "cancelled" ||
          record?.status === "timed_out"
        )
          return yield* refuse("The scheduled run was stopped.");
        messageId = attempt.message.id;
      }
      const revision = checkRevision(messageId ?? "");
      if (revision !== undefined && owner) {
        const link = yield* requireLink(owner.scheduleId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (
          !link ||
          link.enabled !== 1 ||
          link.run_thread_id !== input.thread.id ||
          link.check_json === null ||
          String(link.revision) !== revision
        ) {
          return yield* refuse("This check was changed or stopped before its job started.");
        }
        if (
          !conversation ||
          !(yield* Effect.isSuccess(
            watchman.verifySource(Watchman.decodeCheck(link.check_json), conversation),
          ))
        ) {
          return yield* refuse("This check no longer has access to its source.");
        }
      }
      // Desktop tools and delegates read the stored thread directly. Narrowing only the
      // adapter would still leave those callers with the old permissions.
      const jobId = input.modelSelection.instanceId;
      if (
        !conversation ||
        backgroundModel(assistant, conversation).instanceId !== jobId ||
        (conversation.interactionMode === "plan" && input.thread.interactionMode !== "plan") ||
        (yield* backgroundMode(assistant, conversation, jobId, input.thread)) !==
          input.thread.runtimeMode
      ) {
        return yield* refuse(
          "The background model or permissions changed before this job started. Run it again.",
        );
      }
      refusedStarts.delete(input.thread.id);
      return input.thread.runtimeMode;
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      tasks.setAssistantCheck?.(undefined);
      setReportHook(undefined);
      setReplyHooks(undefined);
      setRunModeHook(undefined);
      clearRunThreads();
      setScheduleBoundThreads([]);
    }),
  );
  const started = yield* Deferred.make<void>();
  yield* forkParked(
    Effect.gen(function* () {
      yield* repair;
      // Each change to the base's tasks (a run dispatched, a missed occurrence skipped) is checked.
      yield* follow(tasks.subscribeList(), () => checkMisses);
      yield* follow(Stream.tick(LATE_RUN_CHECK), () => giveUpLateRuns);
      yield* Deferred.succeed(started, undefined);
    }),
  );

  // A schedule's changes reach clients when the call returns, made or refused part way.
  const announcing =
    <I extends ReadonlyArray<unknown>, A, E>(f: (...input: I) => Effect.Effect<A, E>) =>
    (...input: I) =>
      f(...input).pipe(Effect.ensuring(changed));

  return AssistantSchedules.of({
    list,
    prepareCheck,
    listTools,
    syncModels: syncAssistant,
    create: announcing(create),
    models,
    update: announcing((input: UpdateAssistantScheduleInput) => update(input)),
    replace: announcing(
      (
        assistantId: string,
        input: UpdateAssistantScheduleInput,
        check: ApprovedAssistantCheck | undefined,
      ) => update(input, { assistantId, check }),
    ),
    stop: announcing((assistantId: string, id: string) => setEnabled(id, false, assistantId)),
    pause: announcing(Effect.fn("AssistantSchedules.pause")((id: string) => setEnabled(id, false))),
    resume: announcing(
      Effect.fn("AssistantSchedules.resume")((id: string) => setEnabled(id, true)),
    ),
    remove: announcing(remove),
    runNow: announcing(runNow),
    listRuns,
    cancelRun,
    listCards,
    acknowledgeCard,
    cardReplyContext,
    runSteps: stepsOf,
    changes,
    announce: changed,
    runThreads,
    pauseAll: announcing(pauseAll),
    refuseWhileWorking,
    removeAll: announcing(removeAll),
    repair: Effect.ensuring(repair, changed),
    started: Deferred.await(started),
  });
});

/** The server's schedules; Assistants.layer provides it beside the assistants. */
export const layer = Layer.effect(AssistantSchedules, make);
