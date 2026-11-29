// @effect-diagnostics nodeBuiltinImport:off globalDate:off - the tests edit an assistant's files on disk, as its agent would.
// The assistants service over a real database and real folders, with the base's services it calls
// (projects, thread launch, orchestration, projections, settings) as small in-memory stand-ins.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2DomainEvent,
  type PatchyAssistantError,
  ProjectId,
  ProviderInstanceId,
  type ServerSettings,
  ThreadId,
  type ThreadToolOverrides,
} from "@patchy-desktop/contracts";
import * as Patchy from "@patchy-desktop/provider-core/server/patchy";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { makeClaudeQueryOptions } from "../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { MEMORY_CAP_BYTES, renderTurnHeader, withTurnHeader } from "./AssistantContext.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";

interface FakeThread {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly providerInstanceId: ProviderInstanceId;
  title: string;
  toolOverrides: ThreadToolOverrides | undefined;
  archivedAt: string | null;
  deletedAt: string | null;
  /** While true, a tool change is refused, as the base refuses one during unfinished work. */
  busy: boolean;
}

const server = (enabled = true) => ({
  enabled,
  transport: { type: "stdio" as const, command: "server", args: [], env: [] },
});

// One home per test: the database, the assistants' folders and the base's state.
const makeWorld = Effect.gen(function* () {
  const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-assistants-"));
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
  );
  const threads = new Map<string, FakeThread>();
  const projects = new Map<string, { readonly id: ProjectId; readonly workspaceRoot: string }>();
  const launches = new Map<string, ThreadId>();
  const settingsRef = {
    current: {
      ...DEFAULT_SERVER_SETTINGS,
      mcpServers: { github: server(), notes: server(false) },
    } as ServerSettings,
  };
  const events = yield* PubSub.unbounded<OrchestrationV2DomainEvent>();
  const settingsChanges = yield* PubSub.unbounded<ServerSettings>();
  // Every thread whose tool overrides the stand-in orchestration has just set.
  const overridesSet = yield* Queue.unbounded<string>();

  const projectService = {
    bootstrap: (input: { projectId: ProjectId; workspaceRoot: string }) =>
      Effect.sync(() => {
        const existing = [...projects.values()].find(
          (p) => p.workspaceRoot === input.workspaceRoot,
        );
        const project = existing ?? { id: input.projectId, workspaceRoot: input.workspaceRoot };
        projects.set(project.id, project);
        return { project, created: existing === undefined };
      }),
    update: () => Effect.void,
  } as unknown as ProjectService.ProjectService["Service"];

  const threadLaunch = {
    launch: (input: {
      commandId: string;
      projectId: ProjectId;
      title: string;
      toolOverrides?: ThreadToolOverrides;
    }) =>
      Effect.sync(() => {
        const known = launches.get(input.commandId);
        if (known !== undefined) return { threadId: known };
        const id = ThreadId.make(`thread-${threads.size + 1}`);
        threads.set(id, {
          id,
          projectId: input.projectId,
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          title: input.title,
          toolOverrides: input.toolOverrides,
          archivedAt: null,
          deletedAt: null,
          busy: false,
        });
        launches.set(input.commandId, id);
        return { threadId: id };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"];

  const orchestrator = {
    dispatch: (command: {
      type: string;
      threadId: string;
      toolOverrides?: ThreadToolOverrides;
      title?: string;
    }) =>
      Effect.suspend(() => {
        const thread = threads.get(command.threadId);
        if (thread === undefined) return Effect.fail("Thread not found.");
        switch (command.type) {
          case "thread.tool-overrides.set":
            if (thread.busy)
              return Effect.fail("Tools can change once the thread's work finishes.");
            thread.toolOverrides = command.toolOverrides;
            Queue.offerUnsafe(overridesSet, thread.id);
            break;
          case "thread.archive":
            thread.archivedAt = "2026-11-29T00:00:00.000Z";
            break;
          case "thread.unarchive":
            thread.archivedAt = null;
            break;
          case "thread.metadata.update":
            thread.title = command.title ?? thread.title;
            break;
        }
        return Effect.succeed({});
      }),
    streamDomainEvents: Stream.fromPubSub(events),
  } as unknown as Orchestrator.OrchestratorV2["Service"];

  const projections = {
    findThread: (id: ThreadId) => Effect.succeed(threads.get(id) ?? null),
  } as unknown as ProjectionStore.ProjectionStoreV2["Service"];

  const settings = {
    getSettings: Effect.sync(() => settingsRef.current),
    streamChanges: Stream.fromPubSub(settingsChanges),
  } as unknown as ServerSettingsService.ServerSettingsService["Service"];

  const providers = {
    getProviders: Effect.succeed([]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"];

  const layer = Layer.effect(Assistants.Assistants, Assistants.make).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(ProjectService.ProjectService, projectService),
        Layer.succeed(ThreadLaunch.ThreadLaunchService, threadLaunch),
        Layer.succeed(Orchestrator.OrchestratorV2, orchestrator),
        Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
        Layer.succeed(ServerSettingsService.ServerSettingsService, settings),
        Layer.succeed(ProviderRegistry.ProviderRegistry, providers),
        AssistantsDatabase.layerFromPath(NodePath.join(home, "assistants.sqlite")),
        ServerConfig.layerTest(home, home),
      ),
    ),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

  return {
    home,
    threads,
    settingsRef,
    layer,
    /** Waits until the service sets this thread's tool overrides. */
    overridesApplied: (threadId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        while ((yield* Queue.take(overridesSet)) !== threadId) {
          // Another thread's; keep waiting for this one.
        }
      }),
    /** A run on the thread settles, as the orchestration reports it. */
    settle: (threadId: string) =>
      PubSub.publish(events, {
        type: "run.updated",
        threadId,
        payload: { status: "completed" },
      } as unknown as OrchestrationV2DomainEvent),
    changeSettings: (next: ServerSettings) =>
      Effect.sync(() => {
        settingsRef.current = next;
      }).pipe(Effect.andThen(PubSub.publish(settingsChanges, next))),
  };
});

// Runs `use` against a fresh home, with the service built (and its repair done) first.
const withAssistants = <A, E>(
  use: (
    assistants: Assistants.Assistants["Service"],
    world: Effect.Success<typeof makeWorld>,
  ) => Effect.Effect<A, E>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const world = yield* makeWorld;
      const assistants = Context.get(yield* Layer.build(world.layer), Assistants.Assistants);
      yield* assistants.started;
      return yield* use(assistants, world);
    }),
  );

const failureReason = (error: PatchyAssistantError) => error.reason;

const read = (file: string) => NodeFS.readFileSync(file, "utf8");

describe("the default assistant", () => {
  it.effect("is the first one made, renamed only, never archived or deleted", () =>
    withAssistants((assistants, world) =>
      Effect.gen(function* () {
        const first = yield* assistants.create({ name: "Fermy" });
        const second = yield* assistants.create({ name: "Scout" });
        assert.isTrue(first.isDefault);
        assert.isFalse(second.isDefault);

        assert.equal(
          failureReason(yield* Effect.flip(assistants.archive(first.id))),
          "default_assistant",
        );
        assert.equal(
          failureReason(yield* Effect.flip(assistants.remove(first.id))),
          "default_assistant",
        );
        const renamed = yield* assistants.update({ id: first.id, name: "Ferm" });
        assert.equal(renamed.name, "Ferm");
        assert.equal(world.threads.get(first.threadId!)?.title, "Ferm");

        // Another assistant archives, restores and deletes, its conversation with it.
        const archived = yield* assistants.archive(second.id);
        assert.isNotNull(archived.archivedAt);
        assert.isNotNull(world.threads.get(second.threadId!)?.archivedAt);
        yield* assistants.restore(second.id);
        assert.isNull(world.threads.get(second.threadId!)?.archivedAt);
        yield* assistants.remove(second.id);
        assert.isFalse(NodeFS.existsSync(second.folder));
        assert.isNotNull(world.threads.get(second.threadId!)?.archivedAt);
        assert.deepEqual(
          (yield* assistants.list).map((assistant) => assistant.name),
          ["Ferm"],
        );
      }),
    ),
  );
});

describe("folder and conversation", () => {
  it.effect("are made at creation, keyed by id, and remade by the repair after a crash", () =>
    withAssistants((assistants, world) =>
      Effect.gen(function* () {
        const made = yield* assistants.create({ name: "Fermy" });
        assert.equal(made.folder, NodePath.join(world.home, "assistants", made.id));
        assert.equal(read(NodePath.join(made.folder, "IDENTITY.md")), "");
        assert.equal(read(NodePath.join(made.folder, "MEMORY.md")), "");
        assert.isTrue(NodeFS.existsSync(NodePath.join(made.folder, "skills")));
        const thread = world.threads.get(made.threadId!);
        assert.isDefined(thread);

        // A crash left the folder gone, the thread deleted, and a folder no row owns.
        NodeFS.rmSync(made.folder, { recursive: true });
        thread!.deletedAt = "2026-11-29T00:00:00.000Z";
        const orphan = NodePath.join(
          world.home,
          "assistants",
          "00000000-0000-4000-8000-000000000000",
        );
        NodeFS.mkdirSync(orphan);
        NodeFS.writeFileSync(NodePath.join(orphan, "MEMORY.md"), "kept");

        yield* assistants.repair;
        const repaired = yield* assistants.get(made.id);
        assert.isTrue(NodeFS.existsSync(NodePath.join(made.folder, "MEMORY.md")));
        assert.notEqual(repaired.threadId, made.threadId);
        assert.isNull(world.threads.get(repaired.threadId!)?.deletedAt);
        assert.isFalse(NodeFS.existsSync(orphan));
        assert.equal(
          read(
            NodePath.join(
              world.home,
              "assistants",
              ".orphaned",
              NodePath.basename(orphan),
              "MEMORY.md",
            ),
          ),
          "kept",
        );
      }),
    ),
  );
});

describe("what a session is told", () => {
  it.effect("identity and memory, capped at 4 KB, following edits made outside the session", () =>
    withAssistants((assistants) =>
      Effect.gen(function* () {
        const { folder, name } = yield* assistants.create({ name: "Fermy" });
        const told = () => Patchy.instructions({ runtimePolicy: { cwd: folder } });
        const memory = NodePath.join(folder, "MEMORY.md");

        // An agent's own file edits, between turns.
        NodeFS.writeFileSync(NodePath.join(folder, "IDENTITY.md"), "Answer in French.");
        NodeFS.writeFileSync(memory, "- Jordan prefers short answers.");
        assert.include(told(), `You are ${name}`);
        assert.include(told(), "Answer in French.");
        assert.include(told(), "- Jordan prefers short answers.");
        assert.include(told(), folder);

        const at = `${"a".repeat(MEMORY_CAP_BYTES - 5)}\nend`.padEnd(MEMORY_CAP_BYTES, "!");
        NodeFS.writeFileSync(memory, at);
        assert.include(told(), at);
        assert.notInclude(told(), "Consolidate it now");

        // Codex carries it in entries under its 4,000-byte cap, and not in its runtime entry.
        const entries = Object.values(Patchy.assistantContextEntries(folder) ?? {});
        assert.isAbove(entries.length, 1);
        for (const entry of entries) {
          assert.isAtMost(new TextEncoder().encode(entry.value).length, 4000);
        }
        assert.include(entries.map((entry) => entry.value).join("\n"), "end!");
        assert.notInclude(Patchy.instructions({ harness: "Codex", cwd: folder }), "end!");

        const over = `OLDEST\n${"b".repeat(MEMORY_CAP_BYTES)}\nNEWEST`;
        NodeFS.writeFileSync(memory, over);
        assert.notInclude(told(), "OLDEST");
        assert.include(told(), "NEWEST");
        assert.include(told(), "Consolidate it now");

        // Claude takes it in its system prompt, rendered fresh each request rather than pinned to
        // the session's first one, so an edit reaches a resumed conversation.
        const claudePrompt = (cwd: string) =>
          makeClaudeQueryOptions({
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-haiku-5-5",
            },
            nativeThreadId: "native-assistant",
            resume: true,
            cwd,
          }).systemPrompt;
        const pinned = claudePrompt(folder);
        assert.include(pinned, { type: "preset", snapshot: false });
        assert.include(JSON.stringify(pinned), "NEWEST");
        assert.notProperty(claudePrompt(NodePath.dirname(folder)), "snapshot");

        // Any other folder is told nothing.
        assert.equal(Patchy.instructions({ runtimePolicy: { cwd: NodePath.dirname(folder) } }), "");
      }),
    ),
  );
});

describe("a turn's header", () => {
  it("names the local time and who sent it, well under 100 tokens", () => {
    const header = renderTurnHeader({
      now: new Date("2026-11-29T17:04:00Z"),
      timeZone: "Europe/London",
      trigger: { kind: "person", name: "Jordan Lee" },
    });
    assert.equal(
      header,
      "[Now: Sunday 29 November 2026, 17:04 (Europe/London). From: Jordan Lee, in this chat.]",
    );
  });

  it.effect("opens an assistant's prompts only, never a slash command", () =>
    withAssistants((assistants) =>
      Effect.gen(function* () {
        const { folder } = yield* assistants.create({ name: "Fermy" });
        const turn = (cwd: string, createdBy = "user") => [cwd, { createdBy }] as const;
        assert.match(withTurnHeader(...turn(folder), "hello"), /^\[Now: .+\. From: .+\]\n\nhello$/);
        assert.match(
          withTurnHeader(...turn(folder, "agent"), "hello"),
          /^\[Now: [^\]]+\.\]\n\nhello$/,
        );
        assert.equal(withTurnHeader(...turn(folder), "/compact"), "/compact");
        assert.equal(withTurnHeader(...turn(NodePath.dirname(folder)), "hello"), "hello");
      }),
    ),
  );
});

describe("reach", () => {
  it.effect(
    "a server added later is off for an assistant but the default, and applied to its thread",
    () =>
      withAssistants((assistants, world) =>
        Effect.gen(function* () {
          const fermy = yield* assistants.create({ name: "Fermy" });
          const scout = yield* assistants.create({ name: "Scout" });
          const reachOf = (id: string, name: string) =>
            Effect.map(
              assistants.getReach(id),
              (reach) => reach.mcpServers.find((entry) => entry.name === name)?.enabled,
            );
          // Servers known at creation stay as settings have them.
          assert.isTrue(yield* reachOf(scout.id, "github"));
          assert.isFalse(yield* reachOf(scout.id, "notes"));

          yield* world.changeSettings({
            ...world.settingsRef.current,
            mcpServers: { ...world.settingsRef.current.mcpServers, calendar: server() },
          });
          yield* world.overridesApplied(scout.threadId!);
          assert.isTrue(yield* reachOf(fermy.id, "calendar"));
          assert.isFalse(yield* reachOf(scout.id, "calendar"));
          assert.isFalse(world.threads.get(scout.threadId!)?.toolOverrides?.mcpServers?.calendar);
          assert.isUndefined(
            world.threads.get(fermy.threadId!)?.toolOverrides?.mcpServers?.calendar,
          );
          assert.isTrue((yield* assistants.getReach(scout.id)).applied);
        }),
      ),
  );

  it.effect(
    "waits while the conversation is busy, then applies, leaving other overrides alone",
    () =>
      withAssistants((assistants, world) =>
        Effect.gen(function* () {
          const fermy = yield* assistants.create({ name: "Fermy" });
          const thread = world.threads.get(fermy.threadId!)!;
          thread.toolOverrides = {
            ...thread.toolOverrides,
            mcpServers: { ...thread.toolOverrides?.mcpServers, unknown: true },
            skills: { review: false },
          };
          thread.busy = true;

          const waiting = yield* assistants.setReach({
            id: fermy.id,
            mcpServers: { github: false },
          });
          assert.isFalse(waiting.applied);
          assert.isFalse(waiting.mcpServers.find((entry) => entry.name === "github")?.enabled);
          assert.isTrue(thread.toolOverrides?.mcpServers?.github);

          thread.busy = false;
          yield* world.settle(thread.id);
          yield* world.overridesApplied(thread.id);
          assert.isTrue((yield* assistants.getReach(fermy.id)).applied);
          assert.deepEqual(thread.toolOverrides, {
            mcpServers: { github: false, notes: false, unknown: true },
            skills: { review: false },
          });
        }),
      ),
  );
});

describe("editing files", () => {
  it.effect("refuses a write over an edit the editor hasn't seen", () =>
    withAssistants((assistants) =>
      Effect.gen(function* () {
        const { id, folder } = yield* assistants.create({ name: "Fermy" });
        const seen = yield* assistants.readFile(id, "MEMORY.md");
        NodeFS.writeFileSync(NodePath.join(folder, "MEMORY.md"), "- The agent remembered this.");

        const stale = yield* Effect.flip(
          assistants.writeFile({ id, file: "MEMORY.md", content: "mine", expectedHash: seen.hash }),
        );
        assert.equal(stale.reason, "stale_file");
        assert.equal(read(NodePath.join(folder, "MEMORY.md")), "- The agent remembered this.");

        const current = yield* assistants.readFile(id, "MEMORY.md");
        assert.equal(stale.currentHash, current.hash);
        const saved = yield* assistants.writeFile({
          id,
          file: "MEMORY.md",
          content: `${current.content}\n- And this.`,
          expectedHash: current.hash,
        });
        assert.equal(read(NodePath.join(folder, "MEMORY.md")), saved.content);
      }),
    ),
  );
});
