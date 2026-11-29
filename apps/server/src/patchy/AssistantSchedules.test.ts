// @effect-diagnostics nodeBuiltinImport:off - a temporary home on disk.
// An assistant's schedules over the base's real scheduler and our real services, with the clock
// controlled. The agent side (thread launch, orchestration, projections, sending) is a small
// in-memory stand-in: a send starts a run, and a test moves the run as an agent would.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2DomainEvent,
  type PatchyAssistantError,
  type ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  type ServerSettings,
  ThreadId,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";
import * as IdAllocator from "@patchy-desktop/provider-core/server/IdAllocator";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  assistantForThread,
  assistantPrompt,
  contextForThread,
  reportForThread,
  runThreadFor,
} from "./AssistantRegistry.ts";
import { missedSince } from "./AssistantRunRules.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { resolveAgentTools } from "./PatchyAgentTools.ts";

interface FakeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly modelSelection: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly runtimeMode: string;
  readonly interactionMode: string;
  title: string;
  toolOverrides: ThreadToolOverrides | undefined;
  archivedAt: string | null;
  deletedAt: string | null;
  activeRunId: string | null;
}

interface FakeRun {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly ordinal: number;
  readonly userMessageId: string;
  status: string;
}

interface FakeMessage {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly scheduledTaskId: string | undefined;
  readonly text: string;
}

const server = (enabled = true) => ({
  enabled,
  transport: { type: "stdio" as const, command: "server", args: [], env: [] },
});

const TERMINAL = new Set(["completed", "failed", "interrupted", "cancelled", "rolled_back"]);

/** Lets the followers forked off the clock (run events, task changes) take what was published. */
const settle = Effect.forEach(Array.from({ length: 20 }), () => Effect.yieldNow, { discard: true });

const waitFor = <A, E>(read: Effect.Effect<A, E>, done: (value: A) => boolean, what: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 500; attempt += 1) {
      const value = yield* read;
      if (done(value)) return value;
      yield* settle;
    }
    return yield* Effect.die(`Timed out waiting for ${what}`);
  });

/** Moves the clock in the base scheduler's own steps, letting the work each step starts finish. */
const advance = (ms: number) =>
  Effect.gen(function* () {
    for (let moved = 0; moved < ms; moved += 5_000) {
      yield* TestClock.adjust(Math.min(5_000, ms - moved));
      yield* settle;
    }
  });

const local = (parts: { month?: number; day: number; hour: number; minute: number }) =>
  DateTime.toEpochMillis(
    DateTime.makeZonedUnsafe(
      { year: 2026, month: 11, second: 0, millisecond: 0, ...parts },
      { timeZone: DateTime.zoneMakeLocal(), adjustForTimeZone: true },
    ),
  );
const START = local({ day: 30, hour: 10, minute: 0 });
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

/**
 * One home, and what outlives a restart: the base's database, the agent side's threads and runs,
 * and `assistants.sqlite`. `start` builds the server's services over them, in a scope a test closes
 * to stop it, as quitting the app would.
 */
const makeWorld = Effect.gen(function* () {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-schedules-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
  );
  const baseDatabase = yield* Layer.build(SqlitePersistence.layerMemory);
  const threads = new Map<string, FakeThread>();
  const runs = new Map<string, FakeRun>();
  const messages = new Map<string, FakeMessage>();
  // Approvals and questions the agents asked, by id.
  const requests = new Map<
    string,
    { readonly id: string; readonly threadId: string; readonly kind: string; status: string }
  >();
  const projects = new Map<string, { id: ProjectId; workspaceRoot: string; archivedAt: null }>();
  const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  // Each message sent to a thread, as the agent would receive it.
  const sends = yield* Queue.unbounded<{ readonly threadId: string; readonly runId: string }>();
  const interrupts: Array<string> = [];
  const settings = {
    current: {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { github: server(), notes: server() },
    } as ServerSettings,
  };

  const publishRun = (run: FakeRun, type: "run.created" | "run.updated") =>
    PubSub.publish(events, {
      type,
      threadId: run.threadId,
      payload: { ...run },
    } as unknown as OrchestrationV2DomainEvent);

  const moveRun = (runId: string, status: string) =>
    Effect.gen(function* () {
      const run = runs.get(runId)!;
      run.status = status;
      const thread = threads.get(run.threadId)!;
      if (TERMINAL.has(status) && thread.activeRunId === runId) thread.activeRunId = null;
      yield* publishRun(run, "run.updated");
    });

  const threadLaunch = {
    launch: (input: {
      threadId: ThreadId;
      projectId: ProjectId;
      title: string;
      modelSelection?: FakeThread["modelSelection"];
      runtimeMode?: string;
      interactionMode?: string;
      toolOverrides?: ThreadToolOverrides;
    }) =>
      Effect.sync(() => {
        if (!threads.has(input.threadId)) {
          threads.set(input.threadId, {
            id: input.threadId,
            projectId: input.projectId,
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
            modelSelection: input.modelSelection ?? {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-haiku-5-5",
            },
            runtimeMode: input.runtimeMode ?? "full-access",
            interactionMode: input.interactionMode ?? "default",
            title: input.title,
            toolOverrides: input.toolOverrides,
            archivedAt: null,
            deletedAt: null,
            activeRunId: null,
          });
        }
        return { threadId: input.threadId };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"];

  const orchestrator = {
    dispatch: (command: {
      type: string;
      threadId: string;
      runId?: string;
      toolOverrides?: ThreadToolOverrides;
      title?: string;
    }) =>
      Effect.gen(function* () {
        const thread = threads.get(command.threadId);
        if (thread === undefined) return yield* Effect.fail("Thread not found.");
        if (command.type === "thread.tool-overrides.set")
          thread.toolOverrides = command.toolOverrides;
        if (command.type === "thread.archive") thread.archivedAt = "2026-11-30T00:00:00.000Z";
        if (command.type === "thread.unarchive") thread.archivedAt = null;
        if (command.type === "thread.metadata.update") thread.title = command.title ?? thread.title;
        if (command.type === "run.interrupt") {
          interrupts.push(command.runId!);
          yield* moveRun(command.runId!, "interrupted");
        }
        return {};
      }),
    getThreadShell: (threadId: string) =>
      Effect.succeed(
        threads.has(threadId) ? { activeRunId: threads.get(threadId)!.activeRunId } : null,
      ),
    streamDomainEvents: Stream.fromPubSub(events),
  } as unknown as Orchestrator.OrchestratorV2["Service"];

  const records = (
    threadId: string,
    filter?: {
      readonly runIds?: ReadonlyArray<string>;
      readonly messageIds?: ReadonlyArray<string>;
    },
  ) => ({
    thread: threads.get(threadId),
    runs: [...runs.values()].filter(
      (run) =>
        run.threadId === threadId &&
        (filter?.runIds === undefined || filter.runIds.includes(run.id)),
    ),
    messages: [...messages.values()].filter(
      (message) =>
        message.threadId === threadId &&
        (filter?.messageIds === undefined || filter.messageIds.includes(message.id)),
    ),
    turnItems: [],
    runtimeRequests: [...requests.values()].filter((request) => request.threadId === threadId),
  });

  const projections = {
    findThread: (id: string) => Effect.succeed(threads.get(id) ?? null),
    getThreadRecords: (threadId: string, _fields: unknown, filter?: { runIds?: string[] }) =>
      Effect.succeed(records(threadId, filter)),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

  // What the base scheduler calls to send an occurrence to a bound thread.
  const threadManagement = {
    sendToThread: (input: {
      threadId: ThreadId;
      messageId: string;
      scheduledTaskId?: string;
      text: string;
    }) =>
      Effect.gen(function* () {
        const thread = threads.get(input.threadId);
        if (thread === undefined) return yield* Effect.fail("Thread not found.");
        messages.set(input.messageId, {
          id: input.messageId,
          threadId: input.threadId,
          scheduledTaskId: input.scheduledTaskId,
          text: input.text,
        });
        const run: FakeRun = {
          id: `run-${runs.size + 1}`,
          threadId: input.threadId,
          ordinal: runs.size + 1,
          userMessageId: input.messageId,
          status: "running",
        };
        runs.set(run.id, run);
        thread.activeRunId = run.id;
        yield* publishRun(run, "run.created");
        yield* Queue.offer(sends, { threadId: input.threadId, runId: run.id });
        return {};
      }),
    getThreadShell: (threadId: string) =>
      Effect.succeed(
        threads.has(threadId)
          ? { ...threads.get(threadId)!, archivedAt: null, deletedAt: null }
          : null,
      ),
    getThreadRecords: (threadId: string, _fields: unknown, filter?: { messageIds?: string[] }) =>
      Effect.succeed(records(threadId, filter)),
    getProjectThreadRecords: (thread: { threadId: string }) =>
      Effect.succeed(records(thread.threadId)),
    waitForThread: () => Effect.succeed({ run: null }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];

  const projectService = {
    bootstrap: (input: { projectId: ProjectId; workspaceRoot: string }) =>
      Effect.sync(() => {
        const project = {
          id: input.projectId,
          workspaceRoot: input.workspaceRoot,
          archivedAt: null,
        };
        projects.set(project.id, project);
        return { project, created: true };
      }),
    getById: (id: ProjectId) => Effect.sync(() => Option.fromNullishOr(projects.get(id))),
    update: () => Effect.void,
  } as unknown as ProjectService.ProjectService["Service"];

  const settingsService = {
    getSettings: Effect.sync(() => settings.current),
    streamChanges: Stream.never,
  } as unknown as ServerSettingsService.ServerSettingsService["Service"];

  /** The server's services over this world, until `scope` closes. */
  const start = (scope: Scope.Scope) =>
    Effect.gen(function* () {
      const shared = Layer.mergeAll(
        Layer.succeedContext(baseDatabase),
        Layer.succeed(ThreadLaunch.ThreadLaunchService, threadLaunch),
        Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(ProjectService.ProjectService, projectService),
        Layer.succeed(ServerSettingsService.ServerSettingsService, settingsService),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        AssistantsDatabase.layerFromPath(NodePath.join(home, "assistants.sqlite")),
        IdAllocator.layer,
        ServerConfig.layerTest(home, home),
      ).pipe(Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)));
      const scheduledTasks = ScheduledTasks.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Scheduler.layer,
            ManagedPolicy.layerTest(),
            Layer.succeed(ThreadManagement.ThreadManagementService, threadManagement),
            Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
              namedProjectsRoot: "/projects",
              isScratchProject: () => Effect.succeed(false),
            }),
            Layer.mock(SecretRequests.SecretRequests)({}),
          ),
        ),
      );
      const services = Layer.effect(Assistants.Assistants, Assistants.make).pipe(
        Layer.provideMerge(AssistantSchedules.layer),
        Layer.provideMerge(scheduledTasks),
        Layer.provide(shared),
      );
      const context = yield* Layer.buildWithScope(services, scope);
      const assistants = Context.get(context, Assistants.Assistants);
      const schedules = Context.get(context, AssistantSchedules.AssistantSchedules);
      yield* assistants.started;
      yield* schedules.started;
      return {
        assistants,
        schedules,
        tasks: Context.get(context, ScheduledTasks.ScheduledTaskService),
      };
    });

  /** The run's agent asks for an approval (or it is answered), as the orchestration reports it. */
  const request = (runId: string, status: "pending" | "resolved", kind = "command_approval") =>
    Effect.gen(function* () {
      const run = runs.get(runId)!;
      const id = `request-${runId}`;
      const entry = requests.get(id) ?? { id, threadId: run.threadId, kind, status };
      entry.status = status;
      requests.set(id, entry);
      yield* PubSub.publish(events, {
        type: "runtime-request.updated",
        threadId: run.threadId,
        runId,
        payload: { ...entry },
      } as unknown as OrchestrationV2DomainEvent);
    });

  return {
    home,
    threads,
    runs,
    request,
    settings,
    interrupts,
    start,
    moveRun,
    /** The next occurrence a thread received, as the agent would. */
    nextSend: Queue.take(sends),
    pendingSends: Queue.size(sends),
  };
});

type World = Effect.Success<typeof makeWorld>;
type Services = Effect.Success<ReturnType<World["start"]>>;

/** Runs `use` with the server started over a fresh home, at 10:00 local time. */
const withServer = <A, E>(use: (services: Services, world: World) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const world = yield* makeWorld;
      const scope = yield* Scope.make();
      const services = yield* world.start(scope);
      return yield* use(services, world).pipe(Effect.ensuring(Scope.close(scope, Exit.void)));
    }),
  );

const reason = (error: PatchyAssistantError) => error.reason;
const at = (ms: number) => ({ type: "once" as const, runAt: iso(ms) });
const daily = (hour: number, minute: number) => ({
  type: "fixed_time" as const,
  timeOfDay: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}`,
});

/** One run of a schedule, as the client lists it. */
const runsOf = (services: Services, scheduleId: string) =>
  Effect.map(services.schedules.listRuns({ scheduleId, limit: 50 }), (listed) => listed.runs);

describe("a scheduled run", () => {
  it.effect("is the assistant, on its own thread, and a quiet report leaves no card", () =>
    withServer((services, world) =>
      Effect.gen(function* () {
        const wren = yield* services.assistants.create({ name: "Wren" });
        yield* services.assistants.setReach({ id: wren.id, mcpServers: { notes: false } });
        const schedule = yield* services.schedules.create({
          assistantId: wren.id,
          when: at(START + 2 * 60_000),
          instruction: "Check the shared inbox for anything from a customer.",
        });
        const runThread = schedule.runThreadId!;
        assert.notEqual(runThread, wren.threadId);
        assert.equal(schedule.state, "scheduled");
        assert.equal(schedule.nextRunAt, iso(START + 2 * 60_000));
        // Registered as the assistant before anything runs, and listed as a run thread.
        assert.equal(assistantForThread(runThread)?.id, wren.id);
        assert.equal(runThreadFor(runThread)?.scheduleId, schedule.id);
        assert.deepEqual(
          (yield* services.schedules.runThreads).map((thread) => thread.threadId),
          [runThread],
        );
        // Its sessions are told who they are and that this is a scheduled run ending in report.
        const told = contextForThread(runThread);
        assert.include(told, "You are Wren");
        assert.include(told, "<scheduled-run>");
        assert.include(told, "Check the shared inbox");
        assert.include(told, "`report`");
        assert.notInclude(contextForThread(wren.threadId), "<scheduled-run>");
        // Its reach holds by thread id, whatever the thread's own overrides say.
        const resolved = resolveAgentTools(
          world.settings.current,
          { id: runThread, projectId: null, toolOverrides: { mcpServers: { notes: true } } },
          undefined,
        );
        assert.deepEqual(
          resolved.servers.map((entry) => entry.name),
          ["github"],
        );

        yield* advance(2 * 60_000 + 5_000);
        const sent = yield* world.nextSend;
        assert.equal(sent.threadId, runThread);
        const headed = yield* assistantPrompt(
          { id: sent.runId, threadId: runThread },
          { driver: "claudeAgent" },
          { createdBy: "user", scheduledTaskId: "scheduled-task:any" },
          "Check the shared inbox for anything from a customer.",
        );
        assert.include(headed, "From: a schedule, not the person typing.");

        const running = yield* waitFor(
          runsOf(services, schedule.id),
          (r) => r.length === 1,
          "the run",
        );
        assert.equal(running[0]?.status, "running");
        assert.equal(running[0]?.trigger, "scheduled");
        // An approval makes it wait until it is answered.
        yield* world.request(sent.runId, "pending");
        yield* waitFor(runsOf(services, schedule.id), (r) => r[0]?.status === "waiting", "waiting");
        yield* world.request(sent.runId, "resolved");
        yield* waitFor(runsOf(services, schedule.id), (r) => r[0]?.status === "running", "running");
        assert.include(
          yield* reportForThread(runThread, { summary: "Nothing new.", needsAttention: false }),
          "quietly",
        );
        yield* world.moveRun(sent.runId, "completed");
        const [quiet] = yield* waitFor(
          runsOf(services, schedule.id),
          (r) => r[0]?.status !== "running",
          "the run to end",
        );
        assert.equal(quiet?.status, "quiet");
        assert.equal(quiet?.summary, "Nothing new.");
        assert.deepEqual(yield* services.schedules.listCards({ assistantId: wren.id }), []);
        assert.equal((yield* services.schedules.list(wren.id)).schedules[0]?.state, "done");
      }),
    ),
  );

  it.effect(
    "leaves exactly one card for something to read, a failure, no report and a timeout",
    () =>
      withServer((services, world) =>
        Effect.gen(function* () {
          const wren = yield* services.assistants.create({ name: "Wren" });
          const make = (instruction: string, timeoutMinutes?: number) =>
            services.schedules.create({
              assistantId: wren.id,
              when: at(START + 60_000),
              instruction,
              ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }),
            });
          const found = yield* make("Find the overdue invoices.");
          const failing = yield* make("Read the sales report.");
          const silent = yield* make("Tidy the notes.");
          const stuck = yield* make("Ask before sending.", 5);
          const cancelled = yield* make("Ask about the budget.");
          yield* advance(65_000);
          const sent = new Map<string, string>();
          for (let index = 0; index < 5; index += 1) {
            const next = yield* world.nextSend;
            sent.set(next.threadId, next.runId);
          }
          const runOf = (schedule: { readonly runThreadId: ThreadId | null }) =>
            sent.get(schedule.runThreadId!)!;
          yield* waitFor(
            services.schedules.listRuns({ assistantId: wren.id, active: true, limit: 50 }),
            (listed) => listed.runs.length === 5,
            "five runs",
          );

          yield* reportForThread(found.runThreadId!, {
            summary: "Two invoices are overdue: Acme and Globex.",
            needsAttention: true,
          });
          yield* world.moveRun(runOf(found), "completed");
          yield* world.moveRun(runOf(failing), "failed");
          yield* world.moveRun(runOf(silent), "completed");
          // Two ask the person, an approval and a question; the runs themselves stay running.
          yield* world.request(runOf(stuck), "pending");
          yield* world.request(runOf(cancelled), "pending", "user_input");
          const waiting = yield* waitFor(
            services.schedules.listRuns({ assistantId: wren.id, active: true, limit: 50 }),
            (listed) =>
              listed.runs.length === 2 && listed.runs.every((run) => run.status === "waiting"),
            "two waiting runs",
          );
          assert.isNotNull(waiting.runs[0]?.waitingSince);
          // The person cancels one waiting run: it stops, and leaves no card.
          const cancelledRun = waiting.runs.find((run) => run.scheduleId === cancelled.id)!;
          assert.equal((yield* services.schedules.cancelRun(cancelledRun.id)).status, "cancelled");
          assert.include(world.interrupts, runOf(cancelled));
          assert.equal(
            reason(yield* Effect.flip(services.schedules.cancelRun(cancelledRun.id))),
            "invalid",
          );
          // The other gives up at its time limit.
          yield* advance(5 * 60_000 + 20_000);
          yield* waitFor(
            runsOf(services, stuck.id),
            (r) => r[0]?.status === "timed_out",
            "the stuck run to give up",
          );
          assert.include(world.interrupts, runOf(stuck));

          const cards = yield* services.schedules.listCards({ assistantId: wren.id });
          assert.deepEqual(
            cards.map((card) => [card.scheduleId, card.kind]).toSorted(),
            [
              [found.id, "attention"],
              [failing.id, "failed"],
              [silent.id, "unreported"],
              [stuck.id, "timed_out"],
            ].toSorted(),
          );
          const attention = cards.find((card) => card.kind === "attention")!;
          assert.equal(attention.summary, "Two invoices are overdue: Acme and Globex.");
          assert.equal(attention.runThreadId, found.runThreadId);
          const context = yield* services.schedules.cardReplyContext(attention.id);
          assert.include(context, "Find the overdue invoices.");
          assert.include(context, "It reported: Two invoices are overdue: Acme and Globex.");
          assert.include(context, `thread ${found.runThreadId}`);
          assert.include(
            yield* services.schedules.cardReplyContext(
              cards.find((card) => card.kind === "timed_out")!.id,
            ),
            "It gave up: It gave up after 5 minutes waiting for an answer.",
          );
          // Acknowledged cards leave the default list.
          yield* services.schedules.acknowledgeCard(attention.id);
          assert.equal((yield* services.schedules.listCards({ assistantId: wren.id })).length, 3);
          assert.equal(
            (yield* services.schedules.listCards({
              assistantId: wren.id,
              includeAcknowledged: true,
            })).length,
            4,
          );
        }),
      ),
  );

  it.effect("that waits gives up, and the next day's occurrence still runs", () =>
    withServer((services, world) =>
      Effect.gen(function* () {
        const wren = yield* services.assistants.create({ name: "Wren" });
        const schedule = yield* services.schedules.create({
          assistantId: wren.id,
          when: daily(10, 2),
          instruction: "Send the morning summary once it's approved.",
          timeoutMinutes: 5,
        });
        yield* advance(2 * 60_000 + 5_000);
        const first = yield* world.nextSend;
        yield* waitFor(runsOf(services, schedule.id), (r) => r.length === 1, "the first run");
        yield* world.request(first.runId, "pending");
        yield* waitFor(runsOf(services, schedule.id), (r) => r[0]?.status === "waiting", "waiting");
        assert.equal(reason(yield* Effect.flip(services.schedules.runNow(schedule.id))), "busy");
        yield* advance(5 * 60_000 + 20_000);
        yield* waitFor(
          runsOf(services, schedule.id),
          (r) => r[0]?.status === "timed_out",
          "the run to give up",
        );
        // The next morning: one big step to just before 10:02, then the scheduler's own steps.
        yield* TestClock.setTime(local({ month: 12, day: 1, hour: 10, minute: 1 }));
        yield* advance(65_000);
        const second = yield* world.nextSend;
        assert.equal(second.threadId, schedule.runThreadId);
        const both = yield* waitFor(
          runsOf(services, schedule.id),
          (r) => r.length === 2,
          "the next run",
        );
        assert.deepEqual(
          both.map((run) => run.status),
          ["running", "timed_out"],
        );
      }),
    ),
  );
});

describe("missed occurrences", () => {
  it.effect(
    "coalesce into one record while Patchy was closed, none fire, and run now runs it",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(START);
          const world = yield* makeWorld;
          const first = yield* Scope.make();
          const before = yield* world.start(first);
          const wren = yield* before.assistants.create({ name: "Wren" });
          const schedule = yield* before.schedules.create({
            assistantId: wren.id,
            when: daily(10, 2),
            instruction: "Check the overnight orders.",
          });
          // Patchy closes before 10:02 and opens three days later at 10:30.
          yield* Scope.close(first, Exit.void);
          yield* TestClock.setTime(local({ month: 12, day: 3, hour: 10, minute: 30 }));
          const second = yield* Scope.make();
          const services = yield* world.start(second);
          const listed = yield* waitFor(
            services.schedules.listRuns({ assistantId: wren.id }),
            (result) => result.missed.length === 1,
            "the missed record",
          );
          assert.deepEqual(listed.missed[0], {
            scheduleId: schedule.id,
            runId: listed.missed[0]!.runId,
            firstAt: iso(local({ day: 30, hour: 10, minute: 2 })),
            lastAt: iso(local({ month: 12, day: 3, hour: 10, minute: 2 })),
            count: 4,
          });
          assert.deepEqual(
            listed.runs.map((run) => [run.status, run.trigger, run.missedCount]),
            [["missed", "missed", 4]],
          );
          assert.equal((yield* services.schedules.list(wren.id)).schedules[0]?.missed?.count, 4);
          // Nothing fired for the backlog.
          yield* advance(30_000);
          assert.equal(yield* world.pendingSends, 0);

          yield* services.schedules.runNow(schedule.id);
          const sent = yield* world.nextSend;
          assert.equal(sent.threadId, schedule.runThreadId);
          const after = yield* waitFor(
            services.schedules.listRuns({ assistantId: wren.id }),
            (result) => result.runs.length === 2,
            "the run now",
          );
          assert.deepEqual(after.missed, []);
          assert.equal(after.runs[0]?.trigger, "manual");
          assert.isNull((yield* services.schedules.list(wren.id)).schedules[0]?.missed);
          yield* Scope.close(second, Exit.void);
        }),
      ),
  );

  it("count only occurrences the base passed over with no run", () => {
    const now = DateTime.makeZonedUnsafe(local({ day: 30, hour: 12, minute: 0 }), {
      timeZone: DateTime.zoneMakeLocal(),
    });
    const when = daily(10, 2);
    const expected = iso(local({ day: 30, hour: 10, minute: 2 }));
    const next = iso(local({ month: 12, day: 1, hour: 10, minute: 2 }));
    // It ran at 10:02, so the next run moving on is no miss.
    assert.isNull(
      missedSince({ when, expectedAt: expected, nextRunAt: next, lastRunAt: expected, now }).missed,
    );
    // An edit that moved the time later is no miss either: nothing was due before now.
    assert.isNull(
      missedSince({
        when: daily(14, 0),
        expectedAt: iso(local({ day: 30, hour: 13, minute: 0 })),
        nextRunAt: iso(local({ day: 30, hour: 14, minute: 0 })),
        lastRunAt: null,
        now,
      }).missed,
    );
    assert.deepEqual(
      missedSince({ when, expectedAt: expected, nextRunAt: next, lastRunAt: null, now }).missed,
      { firstAt: expected, lastAt: expected, count: 1 },
    );
  });
});

describe("an assistant's lifecycle", () => {
  it.effect("archive pauses its schedules, restore leaves them paused, delete removes them", () =>
    withServer((services, world) =>
      Effect.gen(function* () {
        yield* services.assistants.create({ name: "Wren" });
        const scout = yield* services.assistants.create({ name: "Scout" });
        const schedule = yield* services.schedules.create({
          assistantId: scout.id,
          when: daily(9, 0),
          instruction: "Check the calendar.",
        });
        const taskEnabled = Effect.map(
          services.tasks.list(),
          (listed) => listed.tasks.find((task) => task.title === "Check the calendar.")?.enabled,
        );
        assert.isTrue(yield* taskEnabled);

        yield* services.assistants.archive(scout.id);
        const paused = (yield* services.schedules.list(scout.id)).schedules[0]!;
        assert.equal(paused.state, "paused");
        assert.isFalse(yield* taskEnabled);
        assert.equal(
          reason(yield* Effect.flip(services.schedules.resume(schedule.id))),
          "archived",
        );
        assert.equal(
          reason(yield* Effect.flip(services.schedules.runNow(schedule.id))),
          "archived",
        );

        yield* services.assistants.restore(scout.id);
        assert.equal((yield* services.schedules.list(scout.id)).schedules[0]?.state, "paused");
        assert.isFalse(yield* taskEnabled);
        assert.equal((yield* services.schedules.resume(schedule.id)).state, "scheduled");
        assert.isTrue(yield* taskEnabled);

        yield* services.assistants.remove(scout.id);
        assert.isUndefined(yield* taskEnabled);
        assert.isUndefined(runThreadFor(schedule.runThreadId));
        assert.deepEqual(yield* services.schedules.runThreads, []);
        assert.isNotNull(world.threads.get(schedule.runThreadId!)?.archivedAt);
      }),
    ),
  );
});

describe("repair", () => {
  it.effect(
    "remakes what is missing, deletes a task of ours without a schedule, settles stranded runs",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* TestClock.setTime(START);
          const world = yield* makeWorld;
          const first = yield* Scope.make();
          const before = yield* world.start(first);
          const wren = yield* before.assistants.create({ name: "Wren" });
          const daySchedule = yield* before.schedules.create({
            assistantId: wren.id,
            when: daily(9, 0),
            instruction: "Check the calendar.",
          });
          const spent = yield* before.schedules.create({
            assistantId: wren.id,
            when: at(START + 60_000),
            instruction: "Remind me about the dentist.",
          });
          const stranded = yield* before.schedules.create({
            assistantId: wren.id,
            when: daily(23, 0),
            instruction: "Wind down.",
          });
          const strandedRun = yield* before.schedules
            .runNow(stranded.id)
            .pipe(Effect.andThen(world.nextSend));
          yield* waitFor(runsOf(before, stranded.id), (r) => r.length === 1, "the stranded run");
          // A task of ours whose schedule is gone, as an interrupted delete leaves it.
          const orphan = yield* before.tasks.upsert({
            commandId: CommandId.make("patchy-schedule:00000000-0000-4000-8000-000000000000"),
            title: "Orphan",
            prompt: "Nobody owns this.",
            enabled: true,
            schedule: daily(8, 0),
            projectId: world.threads.get(wren.threadId!)!.projectId,
            workspaceStrategy: { type: "root" },
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1" },
            runtimeMode: "full-access",
            interactionMode: "default",
          });
          // The base loses the daily task and the once task before Patchy closes.
          yield* before.tasks.delete({
            id: ScheduledTaskId.make(`scheduled-task:patchy-schedule:${daySchedule.id}`),
          });
          yield* before.tasks.delete({
            id: ScheduledTaskId.make(`scheduled-task:patchy-schedule:${spent.id}`),
          });
          yield* Scope.close(first, Exit.void);

          // While closed: the first schedule's run thread is deleted, and the stranded run finished
          // without reporting.
          yield* TestClock.setTime(START + 2 * 60_000);
          world.threads.get(daySchedule.runThreadId!)!.deletedAt = "2026-11-30T10:01:00.000Z";
          world.runs.get(strandedRun.runId)!.status = "completed";

          const third = yield* Scope.make();
          const services = yield* world.start(third);
          const tasks = (yield* services.tasks.list()).tasks;
          const dayTask = tasks.find((task) => task.id.endsWith(daySchedule.id));
          const repaired = (yield* services.schedules.list(wren.id)).schedules;
          const day = repaired.find((schedule) => schedule.id === daySchedule.id)!;
          assert.isDefined(dayTask);
          assert.notEqual(day.runThreadId, daySchedule.runThreadId);
          assert.equal(dayTask?.threadId, day.runThreadId);
          assert.equal(assistantForThread(day.runThreadId)?.id, wren.id);
          assert.isUndefined(tasks.find((task) => task.id.endsWith(spent.id)));
          assert.equal(repaired.find((schedule) => schedule.id === spent.id)?.state, "done");
          assert.isUndefined(tasks.find((task) => task.id === orphan.task.id));
          const [settled] = yield* runsOf(services, stranded.id);
          assert.equal(settled?.status, "unreported");
          assert.equal((yield* services.schedules.listCards({ assistantId: wren.id })).length, 1);
          yield* Scope.close(third, Exit.void);
        }),
      ),
  );
});

describe("report", () => {
  it.effect("is refused outside a run thread", () =>
    withServer((services) =>
      Effect.gen(function* () {
        const wren = yield* services.assistants.create({ name: "Wren" });
        const refusal = yield* Effect.flip(
          reportForThread(wren.threadId!, { summary: "Hello.", needsAttention: true }),
        );
        assert.include(refusal, "only works in a scheduled run");
        assert.include(
          yield* Effect.flip(
            reportForThread("thread-elsewhere", { summary: "Hi.", needsAttention: false }),
          ),
          "only works in a scheduled run",
        );
        // On a run thread with no run going, it says so.
        const schedule = yield* services.schedules
          .create({
            assistantId: wren.id,
            when: daily(9, 0),
            skill: "missing",
          })
          .pipe(Effect.flip);
        assert.equal(reason(schedule), "invalid");
        const made = yield* services.schedules.create({
          assistantId: wren.id,
          when: daily(9, 0),
          instruction: "Check the calendar.",
        });
        assert.include(
          yield* Effect.flip(
            reportForThread(made.runThreadId!, { summary: "Nothing.", needsAttention: false }),
          ),
          "No run is going",
        );
        // A time that has passed is refused, and leaves no schedule or run thread behind.
        const late = yield* Effect.flip(
          services.schedules.create({
            assistantId: wren.id,
            when: at(START - 60_000),
            instruction: "Too late.",
          }),
        );
        assert.equal(reason(late), "invalid");
        assert.equal((yield* services.schedules.runThreads).length, 1);
        // The base's own refusal comes through as words for people, too.
        const moved = yield* Effect.flip(
          services.schedules.update({ id: made.id, when: at(START - 60_000) }),
        );
        assert.equal(reason(moved), "invalid");
        assert.include(moved.message, "has passed");
        assert.equal(
          (yield* services.schedules.list(wren.id)).schedules[0]?.when.type,
          "fixed_time",
        );
      }),
    ),
  );
});
