// @effect-diagnostics nodeBuiltinImport:off - the window's mark is kept in a real database file.
// Recent tidying itself: the base's own settling sweep (ThreadSettlementService.make), run against
// stand-in services with the clock held, with what `keptInRecent` keeps; and the window set once.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  ProjectId,
  type ServerSettings as ContractServerSettings,
  ThreadId,
} from "@patchy-desktop/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as GitManager from "../git/GitManager.ts";
import * as PendingSettleScripts from "../orchestration-v2/PendingSettleScripts.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectionStoreService from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadSettlementService from "../orchestration-v2/ThreadSettlementService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerActivation from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  clearAssistants,
  clearRunThreads,
  setAssistants,
  setRunThreads,
} from "./AssistantRegistry.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { RecentReads, setScheduleBoundThreads } from "./PatchyRecent.ts";
import * as PatchyRecentReads from "./PatchyRecentReads.ts";
import { setRecentWindowOnce } from "./PatchyRecentWindow.ts";

const NOW_MS = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW_MS + offsetMs);

type Candidate = ProjectionStore.ProjectionSettlementCandidate;
type AutoSettle = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

/** What the base knows of a chat beyond its settlement row. */
interface Beyond {
  /** The thread shell's own summary, where it differs from the settlement row. */
  readonly shell?: Partial<
    Pick<OrchestrationV2ThreadShell, "pendingRuntimeRequest" | "pendingBackgroundTasks">
  >;
  /** An older run still queued behind the newest. */
  readonly queued?: true;
  /** A terminal with a live process: one the base counts, or one it would stop on settling. */
  readonly terminal?: "counted" | "stopped-on-settle";
}

/** A finished, branchless chat whose last run ended `quietFor` ago. */
const chat = (
  id: string,
  quietFor: number,
  overrides: Partial<Candidate> = {},
  beyond: Beyond = {},
): Candidate & { readonly beyond: Beyond } => ({
  id: ThreadId.make(id),
  projectId: ProjectId.make("scratch"),
  branch: null,
  worktreePath: null,
  lineage: { rootThreadId: ThreadId.make(id), parentThreadId: null, relationshipToParent: null },
  pullRequests: [],
  linkedPullRequest: null,
  branchPullRequest: null,
  createdAt: at(-quietFor - HOUR_MS),
  updatedAt: at(-quietFor),
  archivedAt: null,
  settledOverride: null,
  pinnedAt: null,
  autoSettleDisabledAt: null,
  snoozedUntil: null,
  snoozedAt: null,
  latestRunId: null,
  latestRunRequestedAt: at(-quietFor - MINUTE_MS),
  latestRunStartedAt: at(-quietFor - MINUTE_MS),
  latestRunCompletedAt: at(-quietFor),
  latestUserMessageAt: at(-quietFor - MINUTE_MS),
  status: "idle",
  activityRunStartedAt: null,
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  pendingGuestMessageCount: 0,
  lastSnoozeWakeAt: null,
  latestResumingMessageAt: at(-quietFor - MINUTE_MS),
  ...overrides,
  beyond,
});

/**
 * Runs one full sweep over `threads` with `settings`, and names the threads it settled. `reads` is
 * Recent's own reads as the server provides them, a stand-in, or none (as in the base's own tests).
 */
const sweep = (
  threads: ReadonlyArray<ReturnType<typeof chat>>,
  settings: Partial<ContractServerSettings> = { sidebarAutoSettleAfterDays: 1 },
  reads: "server" | "none" | Layer.Layer<RecentReads> = "server",
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const settled = yield* Ref.make<ReadonlyArray<string>>([]);
    const read = yield* Queue.unbounded<void>();
    const changes = yield* PubSub.unbounded<ContractServerSettings>();
    const current = { ...DEFAULT_SERVER_SETTINGS, ...settings };
    const beyondOf = (id: string) => threads.find((thread) => thread.id === id)?.beyond ?? {};
    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () => Effect.succeed([]),
        getShell: () => Effect.succeedNone,
      }),
      Layer.mock(ProjectionStoreService.ProjectionStoreV2)({
        getSettlementCandidates: () => Queue.offer(read, undefined).pipe(Effect.as(threads)),
        getThreadsWithPullRequests: () => Effect.succeed([]),
        getThreadShell: (id) => {
          const thread = threads.find((candidate) => candidate.id === id);
          return Effect.succeed(
            thread === undefined
              ? null
              : ({
                  ...thread,
                  ...thread.beyond.shell,
                } as unknown as OrchestrationV2ThreadShell),
          );
        },
        getThreadRecords: (id) =>
          Effect.succeed({
            runs:
              beyondOf(id).queued === true ||
              threads.find((thread) => thread.id === id)?.status === "queued"
                ? [{ id: "run-queued", status: "queued" }]
                : [],
          } as never),
      }),
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.never,
        dispatch: (command) =>
          Ref.update(settled, (ids) => [...ids, (command as AutoSettle).threadId]).pipe(
            Effect.as({ sequence: 1, storedEvents: [] }),
          ),
      }),
      Layer.mock(TerminalManager.TerminalManager)({
        closeOnSettle: () => Effect.void,
        hasActiveSubprocess: ({ threadId }) =>
          Effect.succeed(beyondOf(threadId).terminal === "counted"),
        listMetadata: Effect.succeed(
          threads
            .filter((thread) => thread.beyond.terminal !== undefined)
            .map(
              (thread) =>
                ({
                  threadId: thread.id,
                  terminalId: "preview",
                  status: "running",
                  hasRunningSubprocess: true,
                }) as never,
            ),
        ),
      }),
      Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
      Layer.mock(GitManager.GitManager)({
        branchPullRequest: () => Effect.succeed(null),
        invalidateStatus: () => Effect.void,
      }),
      Layer.mock(PullRequestService.PullRequestService)({
        subscribeMerges: Effect.succeed(Stream.never),
        subscribeRefreshes: Stream.never,
      }),
      Layer.succeed(
        ServerSettings.ServerSettingsService,
        ServerSettings.ServerSettingsService.of({
          start: Effect.void,
          ready: Effect.void,
          getSettings: Effect.succeed(current),
          updateSettings: () => Effect.die("unexpected"),
          updateProviderInstance: () => Effect.die("unexpected"),
          updateProjectMcpServer: () => Effect.die("unexpected"),
          withSettingsSnapshot: (use) => use(current),
          streamChanges: Stream.fromPubSub(changes),
          subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
        }),
      ),
      Layer.succeed(ServerActivation.ServerActivation, Effect.void),
      Layer.succeed(
        SecureRandom.SecureRandom,
        SecureRandom.make((size) => new Uint8Array(size).fill(1)),
      ),
      FileSystem.layerNoop({}),
      Path.layer,
    );
    yield* Effect.scoped(
      Effect.gen(function* () {
        const service = yield* ThreadSettlementService.ThreadSettlementServiceV2;
        yield* service.start();
        yield* Queue.take(read);
        yield* service.drain;
      }).pipe(
        Effect.provide(
          Layer.effect(
            ThreadSettlementService.ThreadSettlementServiceV2,
            ThreadSettlementService.make,
          ).pipe(
            Layer.provideMerge(
              reads === "server" ? PatchyRecentReads.layer : reads === "none" ? Layer.empty : reads,
            ),
            Layer.provide(dependencies),
          ),
        ),
      ),
    );
    return (yield* Ref.get(settled)).toSorted();
  });

describe("Recent's window", () => {
  it.effect("tidies a finished chat after a day, not before", () =>
    Effect.gen(function* () {
      const threads = [
        chat("23h59", 24 * HOUR_MS - MINUTE_MS),
        chat("24h01", 24 * HOUR_MS + MINUTE_MS),
      ];
      assert.deepEqual(yield* sweep(threads), ["24h01"]);
    }),
  );

  it.effect("tidies after two days when set to 48 hours, and never when set to never", () =>
    Effect.gen(function* () {
      const threads = [
        chat("1d", 25 * HOUR_MS),
        chat("47h59", 48 * HOUR_MS - MINUTE_MS),
        chat("48h01", 48 * HOUR_MS + MINUTE_MS),
        chat("30d", 30 * 24 * HOUR_MS),
      ];
      assert.deepEqual(yield* sweep(threads, { sidebarAutoSettleAfterDays: 2 }), ["30d", "48h01"]);
      assert.deepEqual(yield* sweep(threads, { sidebarAutoSettleAfterDays: null }), []);
    }),
  );

  /**
   * Runs `use` on a home with a real database and settings at the base's defaults; `start` opens the
   * home again and sets the window as a server start does.
   */
  const withHome = <A, E>(
    use: (home: {
      readonly settings: { current: ContractServerSettings };
      readonly start: Effect.Effect<void>;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-recent-"));
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => NodeFS.rmSync(folder, { recursive: true, force: true })),
        );
        const settings = { current: DEFAULT_SERVER_SETTINGS };
        const service = {
          getSettings: Effect.sync(() => settings.current),
          updateSettings: (patch: Partial<ContractServerSettings>) =>
            Effect.sync(() => {
              settings.current = { ...settings.current, ...patch };
              return settings.current;
            }),
        } as unknown as ServerSettings.ServerSettingsService["Service"];
        const start = setRecentWindowOnce().pipe(
          Effect.provide(
            Layer.merge(
              AssistantsDatabase.layerFromPath(NodePath.join(folder, "assistants.sqlite")).pipe(
                Layer.provide(NodeServices.layer),
              ),
              Layer.succeed(ServerSettings.ServerSettingsService, service),
            ),
          ),
          Effect.orDie,
        );
        return yield* use({ settings, start });
      }),
    );

  it.effect("starts at a day once per home, and a person's later choice survives restarts", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 7);
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 1);
        // The base's own "reset to default" gives a week, and it stays a week.
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: 7 };
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 7);
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: null };
        yield* start;
        assert.isNull(settings.current.sidebarAutoSettleAfterDays);
      }),
    ),
  );

  it.effect("leaves a window a home already had", () =>
    withHome(({ settings, start }) =>
      Effect.gen(function* () {
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: 3 };
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 3);
        settings.current = { ...settings.current, sidebarAutoSettleAfterDays: 7 };
        yield* start;
        assert.equal(settings.current.sidebarAutoSettleAfterDays, 7);
      }),
    ),
  );
});

describe("Recent never tidies away", () => {
  const quiet = 3 * 24 * HOUR_MS;
  const request = (id: string, kind: string) =>
    ({ id, kind, createdAt: at(-quiet) }) as unknown as Candidate["pendingRuntimeRequest"];

  it.effect(
    "a chat that is running, waits on someone, has queued or background work, or is pinned",
    () =>
      Effect.gen(function* () {
        const threads = [
          chat("done", quiet),
          chat("running", quiet, { activityRunStatus: "running", status: "running" }),
          chat("approval", quiet, { pendingRuntimeRequest: request("r-1", "approval") }),
          chat("question", quiet, { pendingRuntimeRequest: request("r-2", "user_input") }),
          chat("queued", quiet, { status: "queued" }),
          chat("subagent", quiet, {
            pendingBackgroundTasks: [
              { taskId: "task-1", kind: "subagent" },
            ] as unknown as Candidate["pendingBackgroundTasks"],
          }),
          chat("pinned", quiet, { pinnedAt: at(-quiet) }),
        ];
        assert.deepEqual(yield* sweep(threads), ["done"]);
      }),
  );

  it.effect("a chat whose preview still runs, as a provider command or in a terminal", () =>
    Effect.gen(function* () {
      const command = [
        { taskId: "task-dev", kind: "command" },
      ] as unknown as Candidate["pendingBackgroundTasks"];
      const threads = [
        chat("done", quiet),
        // The base holds a turn for neither a command nor a monitor unless it was awaited.
        chat("dev-server", quiet, { pendingBackgroundTasks: command }),
        chat("terminal", quiet, {}, { terminal: "counted" }),
        chat("stopped-on-settle", quiet, {}, { terminal: "stopped-on-settle" }),
      ];
      assert.deepEqual(yield* sweep(threads), ["done"]);
    }),
  );

  it.effect("a chat the shell says waits on the person, such as a secret card", () =>
    Effect.gen(function* () {
      const threads = [
        chat("done", quiet),
        chat(
          "secret-card",
          quiet,
          {},
          { shell: { pendingRuntimeRequest: request("s-1", "user_input") } },
        ),
      ];
      assert.deepEqual(yield* sweep(threads), ["done"]);
    }),
  );

  it.effect("a chat with an older run queued behind a finished newer one", () =>
    Effect.gen(function* () {
      const threads = [
        chat("done", quiet),
        chat("queued-behind", quiet, { status: "completed" }, { queued: true }),
      ];
      assert.deepEqual(yield* sweep(threads), ["done"]);
    }),
  );

  it.effect("an assistant's conversation, its run thread, or a thread a schedule is bound to", () =>
    Effect.gen(function* () {
      setAssistants(Number.MAX_SAFE_INTEGER, [
        {
          id: "wren",
          isDefault: true,
          threadId: "conversation",
          scopes: [],
          connections: {},
          context: "",
        },
      ]);
      setRunThreads(Number.MAX_SAFE_INTEGER, [
        { threadId: "run-thread", assistantId: "wren", scheduleId: "s", instructions: "" },
      ]);
      setScheduleBoundThreads([{ threadId: ThreadId.make("bound") }, { threadId: null }]);
      const threads = [
        chat("done", quiet),
        chat("conversation", quiet),
        chat("run-thread", quiet),
        chat("bound", quiet),
      ];
      const settled = yield* sweep(threads).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            clearAssistants();
            clearRunThreads();
            setScheduleBoundThreads([]);
          }),
        ),
      );
      assert.deepEqual(settled, ["done"]);
    }),
  );

  it.effect(
    "a chat whose extra reads fail; with none provided, only the base's own rules apply",
    () =>
      Effect.gen(function* () {
        const failing = Layer.succeed(
          RecentReads,
          RecentReads.of({
            busy: () => Effect.fail({ _tag: "ProjectionStoreV2Error" } as unknown as never),
          }),
        );
        const secret = { shell: { pendingRuntimeRequest: request("s-2", "user_input") } };
        assert.deepEqual(yield* sweep([chat("unread", quiet)], undefined, failing), []);
        // As in the base's own settlement tests: nothing beyond the base's rules is kept.
        assert.deepEqual(
          yield* sweep([chat("secret-card", quiet, {}, secret)], undefined, "none"),
          ["secret-card"],
        );
      }),
  );

  it.effect("a chat brought back, until it has been quiet for the window again", () =>
    Effect.gen(function* () {
      // Un-settle marks it active, which no sweep touches; its next message clears that mark.
      assert.deepEqual(yield* sweep([chat("back", quiet, { settledOverride: "active" })]), []);
      assert.deepEqual(yield* sweep([chat("back", 2 * HOUR_MS)]), []);
      assert.deepEqual(yield* sweep([chat("back", 25 * HOUR_MS)]), ["back"]);
    }),
  );
});
