// Recent tidying itself: the base's own settling sweep (ThreadSettlementService.make), run against
// stand-in services with the clock held, with Patchy's window and the threads it keeps.
import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2Command,
  ProjectId,
  type ServerSettings as ContractServerSettings,
  ServerSettings as ServerSettingsSchema,
  SidebarAutoSettleAfterDays,
  ThreadId,
} from "@patchy-desktop/contracts";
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
import * as Schema from "effect/Schema";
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
import { setScheduleBoundThreads } from "./PatchyRecent.ts";

const NOW_MS = Date.parse("2026-11-30T12:00:00.000Z");
const HOUR_MS = 60 * 60 * 1_000;
const MINUTE_MS = 60 * 1_000;
const at = (offsetMs: number) => DateTime.makeUnsafe(NOW_MS + offsetMs);

type Candidate = ProjectionStore.ProjectionSettlementCandidate;
type AutoSettle = Extract<OrchestrationV2Command, { readonly type: "thread.auto-settle" }>;

/** A finished, branchless chat whose last run ended `quietFor` ago. */
const chat = (id: string, quietFor: number, overrides: Partial<Candidate> = {}): Candidate => ({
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
});

/** Runs one full sweep over `threads` with `settings`, and names the threads it settled. */
const sweep = (threads: ReadonlyArray<Candidate>, settings: Partial<ContractServerSettings> = {}) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(NOW_MS);
    const settled = yield* Ref.make<ReadonlyArray<string>>([]);
    const read = yield* Queue.unbounded<void>();
    const changes = yield* PubSub.unbounded<ContractServerSettings>();
    const current = { ...DEFAULT_SERVER_SETTINGS, ...settings };
    const dependencies = Layer.mergeAll(
      PendingSettleScripts.layer,
      Layer.mock(ProjectStore.ProjectStoreV2)({
        listShells: () => Effect.succeed([]),
        getShell: () => Effect.succeedNone,
      }),
      Layer.mock(ProjectionStoreService.ProjectionStoreV2)({
        getSettlementCandidates: () => Queue.offer(read, undefined).pipe(Effect.as(threads)),
        getThreadsWithPullRequests: () => Effect.succeed([]),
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
        hasActiveSubprocess: () => Effect.succeed(false),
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
          ).pipe(Layer.provide(dependencies)),
        ),
      ),
    );
    return (yield* Ref.get(settled)).toSorted();
  });

const decodeSettings = Schema.decodeUnknownSync(ServerSettingsSchema);
const isWindow = Schema.is(SidebarAutoSettleAfterDays);

describe("Recent's window", () => {
  it("is a day unless changed, can be two days, never, or a minute to try it", () => {
    assert.equal(DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays, 1);
    assert.equal(decodeSettings({}).sidebarAutoSettleAfterDays, 1);
    assert.isTrue(isWindow(2) && isWindow(1 / 1440));
    assert.isFalse(isWindow(0) || isWindow(1 / 1441));
  });

  it.effect("tidies a finished chat after a day by default, not before", () =>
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
});

describe("Recent never tidies away", () => {
  const quiet = 3 * 24 * HOUR_MS;

  it.effect(
    "a chat that is running, waits on someone, has queued or background work, or is pinned",
    () =>
      Effect.gen(function* () {
        const threads = [
          chat("done", quiet),
          chat("running", quiet, { activityRunStatus: "running", status: "running" }),
          chat("approval", quiet, {
            pendingRuntimeRequest: {
              id: "request-1",
              kind: "approval",
              createdAt: at(-quiet),
            } as unknown as Candidate["pendingRuntimeRequest"],
          }),
          chat("question", quiet, {
            pendingRuntimeRequest: {
              id: "request-2",
              kind: "user_input",
              createdAt: at(-quiet),
            } as unknown as Candidate["pendingRuntimeRequest"],
          }),
          chat("queued", quiet, { status: "queued" }),
          chat("background", quiet, {
            pendingBackgroundTasks: [
              { taskId: "task-1", kind: "subagent" },
            ] as unknown as Candidate["pendingBackgroundTasks"],
          }),
          chat("pinned", quiet, { pinnedAt: at(-quiet) }),
        ];
        assert.deepEqual(yield* sweep(threads), ["done"]);
      }),
  );

  it.effect("an assistant's conversation, its run thread, or a thread a schedule is bound to", () =>
    Effect.gen(function* () {
      setAssistants(Number.MAX_SAFE_INTEGER, [
        { id: "wren", isDefault: true, threadId: "conversation", scopes: [], context: "" },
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

  it.effect("a chat brought back, until it has been quiet for the window again", () =>
    Effect.gen(function* () {
      // Un-settle marks it active, which no sweep touches; its next message clears that mark.
      assert.deepEqual(yield* sweep([chat("back", quiet, { settledOverride: "active" })]), []);
      const replied = chat("back", 2 * HOUR_MS, { settledOverride: null });
      assert.deepEqual(yield* sweep([replied]), []);
      assert.deepEqual(yield* sweep([chat("back", 25 * HOUR_MS)]), ["back"]);
    }),
  );
});
