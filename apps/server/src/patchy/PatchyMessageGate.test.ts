// oxlint-disable effecttsgo/node-builtin-import -- a temporary home on disk, opened again as a restart would.
// A message to an assistant with more access, through the real `pd_thread_send`, the real cards and
// the real orchestrator: nothing arrives without Allow, Allow sends what the card showed, once, as
// the asking assistant's, and a card nobody answered is still there in the morning.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
} from "@patchy-desktop/contracts/baseSchemas";
import { withMessageSenderNote } from "@patchy-desktop/contracts/orchestrationV2";
import type { AssistantProposal } from "@patchy-desktop/contracts/patchy";
import { ProviderDriverKind, ProviderInstanceId } from "@patchy-desktop/contracts/providerInstance";
import type { RuntimeMode } from "@patchy-desktop/contracts/providerPolicy";
import type * as ProviderAdapter from "@patchy-desktop/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { deliverMessage, messageText } from "./AssistantMessages.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import {
  clearAssistants,
  clearRunThreads,
  runThreadFor,
  setAssistants,
} from "./AssistantRegistry.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { patchyDispatch } from "./PatchyRpc.ts";

const WREN = ThreadId.make("thread-wren");
const WREN_NIGHTLY = ThreadId.make("thread-wren-nightly");
const JUNIPER = ThreadId.make("thread-juniper");
const JUNIPER_NIGHTLY = ThreadId.make("thread-juniper-nightly");
const CHAT = ThreadId.make("thread-chat");

const NIGHTLY = JSON.stringify({
  type: "fixed_time",
  timeOfDay: "02:00",
  weekdays: [0, 1, 2, 3, 4, 5, 6],
});
const TEXT = "The Harbor deal closed.\n\nPlease update the forecast.";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No agent runs in these tests"),
} as ProviderAdapter.ProviderAdapter["Service"];

const base = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "patchy-messages",
  adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([adapter]),
});

/** The cards and the send tool over the database at `file`, as one start of the server has them. */
const serverAt = (file: string) =>
  McpHttpServer.layerOrchestratorToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(AssistantProposals.layer),
    Layer.provideMerge(AssistantSchedules.layer),
    Layer.provideMerge(AssistantsDatabase.layerFromPath(file)),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "patchy-messages", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "patchy-messages", version: "1" },
  },
  getClient: Effect.die("unused"),
});

/** Calls `pd_thread_send` as the agent working in `from`, and answers what it was told. */
const send = (
  from: ThreadId,
  to: ThreadId,
  args: Record<string, unknown> = {},
  caller: Partial<McpInvocationContext.McpThreadCaller> = {},
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) =>
      server.callTool({
        name: "pd_thread_send",
        arguments: { threadId: to, message: TEXT, ...args },
      }),
    ),
    Effect.map(({ content }) =>
      content.map((part) => (part.type === "text" ? part.text : "")).join(""),
    ),
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: `session:${from}`,
      thread: {
        threadId: from,
        providerSessionId: from,
        providerInstanceId: instanceId,
        ...caller,
      },
      client: undefined,
      capabilities: new Set(["orchestration"] as const),
      issuedAt: 0,
    }),
    Effect.provideService(McpSchema.McpServerClient, mcpClient),
  );

const createThread = (threadId: ThreadId, runtimeMode: RuntimeMode) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:patchy-messages"),
      title: threadId,
      modelSelection: { instanceId, model: "gpt-5" },
      runtimeMode,
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    // Every conversation is at work: only a live turn may send, and the target's isn't to be steered.
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`start:${threadId}`),
      threadId,
      messageId: MessageId.make(`start:${threadId}`),
      text: "Start.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
  });

/** What `threadId` holds beside its first message, with the run each message is. */
const received = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const { messages, runs } = yield* threads.getThreadRecords(threadId, ["messages", "runs"]);
    return messages
      .filter((message) => message.id !== `start:${threadId}`)
      .map((message) => ({ message, run: runs.find((run) => run.id === message.runId) }));
  });

const cards = (input: { readonly threadId?: ThreadId; readonly waiting?: boolean } = {}) =>
  Effect.flatMap(Effect.service(AssistantProposals.AssistantProposals), (proposals) =>
    proposals.list({ ...input, messages: true }),
  );

const answer = (card: AssistantProposal | undefined, create: boolean) =>
  Effect.flatMap(Effect.service(AssistantProposals.AssistantProposals), (proposals) =>
    proposals.answer({ id: card!.id, create }),
  );

const assistant = (id: string, threadId: ThreadId) => ({
  id,
  isDefault: false,
  threadId,
  scopes: [],
  connections: {},
  context: "",
});

/** Runs `use` with Wren, who has `wren` access, Juniper, who has `juniper`, and an ordinary chat. */
const withAssistants = <A, E, R>(
  use: (file: string) => Effect.Effect<A, E, R>,
  access: { readonly wren?: RuntimeMode; readonly juniper?: RuntimeMode } = {},
) =>
  Effect.gen(function* () {
    const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-messages-"));
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        clearAssistants();
        clearRunThreads();
        NodeFS.rmSync(home, { recursive: true, force: true });
      }),
    );
    const file = NodePath.join(home, "assistants.sqlite");
    yield* Effect.gen(function* () {
      const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
      yield* sql`INSERT INTO assistants (id, name, thread_id, created_at) VALUES
        ('wren', 'Wren', ${WREN}, '2026-01-01T00:00:00.000Z'),
        ('juniper', 'Juniper', ${JUNIPER}, '2026-01-01T00:00:00.000Z')`;
      yield* sql`INSERT INTO assistant_schedule_links
        (id, assistant_id, task_id, run_thread_id, title, when_json, instruction, timeout_minutes, enabled, created_at)
        VALUES
        ('s1', 'wren', 't1', ${WREN_NIGHTLY}, 'Nightly', ${NIGHTLY}, 'Look.', 30, 0, '2026-01-01T00:00:00.000Z'),
        ('s2', 'juniper', 't2', ${JUNIPER_NIGHTLY}, 'Nightly', ${NIGHTLY}, 'Look.', 30, 0, '2026-01-01T00:00:00.000Z')`;
    }).pipe(
      Effect.provide(
        AssistantsDatabase.layerFromPath(file).pipe(Layer.provide(NodeServices.layer)),
      ),
    );
    setAssistants(1, [assistant("wren", WREN), assistant("juniper", JUNIPER)]);
    yield* createThread(WREN, access.wren ?? "auto");
    yield* createThread(WREN_NIGHTLY, access.wren ?? "auto");
    yield* createThread(JUNIPER, access.juniper ?? "full-access");
    yield* createThread(JUNIPER_NIGHTLY, access.juniper ?? "full-access");
    yield* createThread(CHAT, "auto");
    return yield* use(file);
  }).pipe(Effect.scoped, Effect.provide(base));

/** The same, over one start of the server. */
const withServer = <A, E, R>(
  use: Effect.Effect<A, E, R>,
  access?: Parameters<typeof withAssistants>[1],
) => withAssistants((file) => use.pipe(Effect.provide(serverAt(file))), access);

describe("a message to an assistant with more access", () => {
  it.effect("waits for Allow, then arrives once, as written, as a new turn from its sender", () =>
    withServer(
      Effect.gen(function* () {
        const told = yield* send(WREN, JUNIPER, { mode: "steer" });
        assert.include(told, "Not sent yet. Juniper has more access than you");
        assert.lengthOf(yield* received(JUNIPER), 0);

        const [card, ...others] = yield* cards({ threadId: WREN, waiting: true });
        assert.lengthOf(others, 0);
        assert.deepInclude(card?.card, {
          kind: "message",
          from: "Wren",
          to: "Juniper",
          text: TEXT,
        });

        assert.equal((yield* answer(card, true)).state, "created");
        const again = yield* Effect.flip(answer(card, true));
        assert.equal(again.message, "This was already answered.");

        const [arrived, ...more] = yield* received(JUNIPER);
        assert.lengthOf(more, 0);
        assert.equal(arrived?.message.text, TEXT);
        // Behind Juniper's own turn, never into it.
        assert.equal(arrived?.run?.status, "queued");
        assert.isTrue(arrived?.run?.explicitQueue);
        assert.include(
          withMessageSenderNote(arrived!.message, arrived!.message.text),
          `the agent in Patchy thread "${WREN}" sent this message, not the user.`,
        );
      }),
    ),
  );

  it.effect("sends nothing on Not now", () =>
    withServer(
      Effect.gen(function* () {
        yield* send(WREN, JUNIPER);
        const [card] = yield* cards();
        assert.equal((yield* answer(card, false)).state, "declined");
        assert.isTrue(yield* Effect.isFailure(answer(card, true)));
        assert.lengthOf(yield* received(JUNIPER), 0);
      }),
    ),
  );

  it.effect("arrives once when two windows press Allow together", () =>
    withServer(
      Effect.gen(function* () {
        yield* send(WREN, JUNIPER);
        const [card] = yield* cards();
        const pressed = yield* Effect.all(
          [Effect.exit(answer(card, true)), Effect.exit(answer(card, true))],
          { concurrency: "unbounded" },
        );
        assert.lengthOf(
          pressed.filter((exit) => exit._tag === "Success"),
          1,
        );
        assert.lengthOf(yield* received(JUNIPER), 1);
      }),
    ),
  );

  it.effect("from a scheduled run at night, waits in its assistant's conversation for days", () =>
    withAssistants((file) =>
      Effect.gen(function* () {
        const asked = yield* Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          assert.equal(runThreadFor(WREN_NIGHTLY)?.assistantId, "wren");
          yield* send(WREN_NIGHTLY, JUNIPER);
          // The run ends, and the person writes to Wren and stops it before they see the card.
          yield* threads.dispatch({
            type: "thread.stop",
            commandId: CommandId.make("stop:nightly"),
            threadId: WREN_NIGHTLY,
          });
          for (const type of ["message.dispatch", "thread.stop"]) {
            yield* patchyDispatch({ type, threadId: WREN })(Effect.void);
          }
          yield* TestClock.adjust("3 days");
          return yield* cards({ threadId: WREN, waiting: true });
        }).pipe(Effect.provide(serverAt(file)));
        assert.lengthOf(asked, 1);

        // Patchy was restarted in between.
        yield* Effect.gen(function* () {
          const [card] = yield* cards({ threadId: WREN, waiting: true });
          assert.equal(card?.id, asked[0]?.id);
          assert.equal((yield* answer(card, true)).state, "created");
          const [arrived] = yield* received(JUNIPER);
          assert.equal(arrived?.message.text, TEXT);
          // An answer goes to the conversation the person reads, not the hidden run.
          assert.equal(arrived?.message.senderThreadId, WREN);
        }).pipe(Effect.provide(serverAt(file)));
      }),
    ),
  );

  it.effect("isn't sent once the other one has more access than the card was about", () =>
    withServer(
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* send(WREN, JUNIPER);
        const [card] = yield* cards();
        yield* threads.dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:juniper"),
          threadId: JUNIPER,
          runtimeMode: "full-access",
        });
        const answered = yield* answer(card, true);
        assert.equal(answered.state, "failed");
        assert.equal(answered.outcome, "Juniper has more access now than when this was asked.");
        assert.lengthOf(yield* received(JUNIPER), 0);
      }),
      { wren: "approval-required", juniper: "auto" },
    ),
  );

  it.effect("reads as sent when Patchy stopped between sending it and saying so", () =>
    withServer(
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* send(WREN, JUNIPER);
        const [card] = yield* cards();
        if (card?.card.kind !== "message") return assert.fail("Expected a message card");
        yield* deliverMessage(threads, { id: card.id, senderThreadId: WREN, card: card.card });
        assert.equal((yield* answer(card, false)).state, "created");
        assert.lengthOf(yield* received(JUNIPER), 1);
      }),
    ),
  );

  it.effect("closes with its conversation", () =>
    withServer(
      Effect.gen(function* () {
        const threads = yield* ThreadManagement.ThreadManagementService;
        yield* send(WREN, JUNIPER);
        yield* threads.dispatch({
          type: "thread.delete",
          commandId: CommandId.make("delete:wren"),
          threadId: WREN,
        });
        yield* Effect.yieldNow;
        const [card] = yield* cards();
        yield* Effect.exit(answer(card, true));
        assert.equal((yield* cards())[0]?.outcome, AssistantProposals.STOPPED_BY_CLOSE);
        assert.lengthOf(yield* received(JUNIPER), 0);
      }),
    ),
  );

  it.effect(
    "is one card however often it is sent, and different messages are different cards",
    () =>
      withServer(
        Effect.gen(function* () {
          yield* send(WREN, JUNIPER);
          yield* send(WREN, JUNIPER);
          assert.lengthOf(yield* cards(), 1);
          for (let index = 1; index < 20; index += 1) {
            yield* send(WREN, JUNIPER, { message: `Update ${index}.` });
          }
          const told = yield* send(WREN, JUNIPER, { message: "One more." });
          assert.include(told, "20 of your messages already wait");
          assert.lengthOf(yield* cards(), 20);
        }),
      ),
  );

  it.effect("is left out for an app that can't show it, which would lose every other card", () =>
    withServer(
      Effect.gen(function* () {
        yield* send(WREN, JUNIPER);
        const proposals = yield* AssistantProposals.AssistantProposals;
        assert.lengthOf(yield* proposals.list({ waiting: true }), 0);
      }),
    ),
  );

  it.effect("is only ever asked between two assistants' own conversations", () =>
    withServer(
      Effect.gen(function* () {
        const notAsked = [
          yield* send(CHAT, JUNIPER),
          yield* send(WREN, JUNIPER_NIGHTLY),
          yield* send(WREN, JUNIPER, {}, { subagent: true }),
        ];
        for (const told of notAsked) assert.include(told, "runtime_mode_escalation_denied");
        for (const told of notAsked) assert.notInclude(told, "Not sent yet");
        assert.include(yield* send(WREN, JUNIPER, { freshContext: true }), "without freshContext");
        assert.include(yield* send(WREN, JUNIPER, { message: "/compact" }), "can't start with");
        assert.lengthOf(yield* cards(), 0);
      }),
    ),
  );

  it.effect("needs no card with the same access", () =>
    withServer(
      Effect.gen(function* () {
        yield* send(WREN, JUNIPER);
        assert.lengthOf(yield* cards(), 0);
        assert.lengthOf(yield* received(JUNIPER), 1);
      }),
      { juniper: "auto" },
    ),
  );
});

describe("the text on the card", () => {
  it.each([
    ["keeps its lines", "Two things:\r\n\t- one\n- two", { text: "Two things:\n  - one\n- two" }],
    ["drops what a screen doesn't draw", "Pay\u202E \u200Bnow\u0007", { text: "Pay now" }],
    ["can't push words out of sight", `Hi${"\n \n".repeat(200)}there`, { text: "Hi\n\nthere" }],
  ])("%s", (_name, raw, expected) => {
    assert.deepEqual(messageText(raw, WREN), expected);
  });

  it.each([
    ["nothing to read", " \u200B\n"],
    ["more than a card holds", "a".repeat(4_001)],
    ["a command, which would arrive unmarked", "/goal ship it"],
    ["a skill, which would arrive unmarked", "$deploy now"],
  ])("refuses %s", (_name, raw) => {
    assert.property(messageText(raw, WREN), "refused");
  });
});
