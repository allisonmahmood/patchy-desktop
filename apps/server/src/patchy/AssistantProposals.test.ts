// oxlint-disable effecttsgo/node-builtin-import -- a temporary home on disk, opened again as a restart would.
// The app's own card for a proposed assistant: what can go wrong without anyone noticing. Not now
// makes nothing; a card the person wrote over can't make what it showed; Stop, its run ending, an
// archive, an hour without an answer or a restart close a card for good; a failed Create says why.
// The real service over a real database; schedules pass its announcements on, runs come as events.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CommandId, ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@patchy-desktop/contracts/orchestrationV2";
import { type AssistantProposalCard, PatchyAssistantError } from "@patchy-desktop/contracts/patchy";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as AssistantProposals from "./AssistantProposals.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";
import { patchyDispatch } from "./PatchyRpc.ts";

const THREAD = ThreadId.make("thread-wren");

const cardNamed = (name: string): AssistantProposalCard => ({
  kind: "assistant",
  name,
  job: "Look at new deals.",
  never: "Change a deal.",
  quietWhen: "Nothing is new.",
  reach: ["It can read your company's tools but not change anything."],
  agent: "Claude, Haiku 5.5. Auto: its agent approves routine actions, and asks for others.",
  runs: [],
});

const ASSISTANT_ID = "00000000-0000-4000-8000-0000000000aa";

/** What the service announced, one entry per change it made to a card. */
class Announced extends Context.Service<Announced, Queue.Queue<void>>()(
  "patchy-desktop/patchy/AssistantProposals.test/Announced",
) {}

/** Schedules that only pass the service's announcements on. */
const announcing = Layer.unwrap(
  Effect.map(Effect.service(Announced), (announced) =>
    Layer.mock(AssistantSchedules.AssistantSchedules)({
      announce: Effect.asVoid(Queue.offer(announced, undefined)),
    }),
  ),
);

/** The base's domain events, as its orchestration publishes them. */
class Events extends Context.Service<Events, PubSub.PubSub<OrchestrationV2DomainEvent>>()(
  "patchy-desktop/patchy/AssistantProposals.test/Events",
) {}

const orchestration = Layer.unwrap(
  Effect.map(Effect.service(Events), (events) =>
    Layer.mock(Orchestrator.OrchestratorV2)({ streamDomainEvents: Stream.fromPubSub(events) }),
  ),
);

/** Publishes what the base does when a run ends, or a thread is archived. */
const publish = (event: { type: string; threadId: string; payload?: unknown }) =>
  Effect.flatMap(Effect.service(Events), (events) =>
    PubSub.publish(events, event as unknown as OrchestrationV2DomainEvent),
  );

/** The service over the database at `file`, as a start of the server opens it. */
const serviceAt = (file: string) =>
  AssistantProposals.layer.pipe(
    Layer.provideMerge(AssistantsDatabase.layerFromPath(file)),
    Layer.provideMerge(announcing),
    Layer.provideMerge(orchestration),
    // Messages between assistants have their own tests (PatchyMessageGate.test.ts).
    Layer.provide(Layer.mock(ThreadManagement.ThreadManagementService)({})),
    Layer.provideMerge(Layer.effect(Events, PubSub.unbounded<OrchestrationV2DomainEvent>())),
    Layer.provideMerge(Layer.effect(Announced, Queue.unbounded<void>())),
    Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
  );

const withHome = <A, E, R>(use: (file: string) => Effect.Effect<A, E, R>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const home = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "patchy-proposals-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.rmSync(home, { recursive: true, force: true })),
      );
      return yield* use(NodePath.join(home, "assistants.sqlite"));
    }),
  );

/** The card waiting in the conversation once it is up, read again on each announcement. */
const waitingCard = Effect.gen(function* () {
  const proposals = yield* AssistantProposals.AssistantProposals;
  const announced = yield* Announced;
  for (;;) {
    const [card] = yield* proposals.list({ threadId: THREAD, waiting: true });
    if (card !== undefined) return card;
    yield* Queue.take(announced);
  }
});

/** Asks `card` from run `runId`, counting each time its Create runs. */
const asking = (card: AssistantProposalCard, made: { count: number }, runId = "run-1") =>
  Effect.gen(function* () {
    const proposals = yield* AssistantProposals.AssistantProposals;
    return yield* proposals.ask({
      threadId: THREAD,
      runId,
      card,
      onCreate: Effect.sync(() => {
        made.count += 1;
        return ["name" in card ? card.name : card.kind, { assistantId: ASSISTANT_ID }] as const;
      }),
    });
  });

describe("a proposal's card", () => {
  it.effect("the ordinary answer RPC cannot approve connection access", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const made = { count: 0 };
        const fiber = yield* Effect.forkChild(
          asking({ kind: "connection-access", label: "Tracker", connections: [] }, made),
        );
        const { id } = yield* waitingCard;
        assert.isTrue(yield* Effect.isFailure(proposals.answer({ id, create: true })));
        assert.equal(made.count, 0);
        yield* proposals.answer({ id, create: true }, true);
        assert.equal((yield* Fiber.join(fiber)).answer, "accepted");
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("a client that can't show an app may pass on answers can't allow it", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const made = { count: 0 };
        const tool = { name: "send_message", changes: true, description: "", answers: true };
        const fiber = yield* Effect.forkChild(
          asking(
            {
              kind: "connection-access",
              label: "Inbox",
              connections: [{ server: "mail", origin: "https://mail.example", tools: [tool] }],
            },
            made,
          ),
        );
        const { id } = yield* waitingCard;
        const older = yield* Effect.flip(proposals.answer({ id, create: true }, true));
        assert.include(older.message, "Update Patchy");
        assert.equal(made.count, 0);
        yield* proposals.answer({ id, create: true, showsAnswers: true }, true);
        assert.equal((yield* Fiber.join(fiber)).answer, "accepted");
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("makes nothing on Not now, and takes no second answer", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const made = { count: 0 };
        const fiber = yield* Effect.forkChild(asking(cardNamed("Deal Watch"), made));
        const card = yield* waitingCard;
        const answered = yield* proposals.answer({ id: card.id, create: false });
        assert.equal(answered.state, "declined");
        assert.deepEqual(yield* Fiber.join(fiber), { answer: "declined" });
        const again = yield* Effect.flip(proposals.answer({ id: card.id, create: true }));
        assert.equal(again.reason, "invalid");
        assert.equal(made.count, 0);
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("can't make what it showed once the person wrote instead; the newer card can", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const made = { count: 0 };
        const first = yield* Effect.forkChild(asking(cardNamed("Deal Watch"), made));
        const old = yield* waitingCard;
        // "Make it 9:00 instead": the message closes the card, and the agent proposes again.
        yield* proposals.replaceWaiting(THREAD, "Make it 9:00 instead.");
        assert.deepEqual(yield* Fiber.join(first), {
          answer: "replaced",
          said: "Make it 9:00 instead.",
        });
        const second = yield* Effect.forkChild(asking(cardNamed("Deal Watch at nine"), made));
        const newer = yield* waitingCard;
        assert.notEqual(newer.id, old.id);

        const stale = yield* Effect.flip(proposals.answer({ id: old.id, create: true }));
        assert.equal(stale.message, "This was replaced by a newer proposal.");
        assert.equal(made.count, 0);

        const created = yield* proposals.answer({ id: newer.id, create: true });
        assert.deepEqual(yield* Fiber.join(second), {
          answer: "accepted",
          value: "Deal Watch at nine",
        });
        assert.equal(made.count, 1);
        assert.equal(created.state, "created");
        assert.equal(created.assistantId, ASSISTANT_ID);
        assert.deepEqual(
          (yield* proposals.list({ threadId: THREAD })).map((entry) => [
            "name" in entry.card ? entry.card.name : entry.card.kind,
            entry.state,
          ]),
          [
            ["Deal Watch", "replaced"],
            ["Deal Watch at nine", "created"],
          ],
        );
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("left waiting by a process that died, reads as stopped and can't be answered", () =>
    withHome((file) =>
      Effect.gen(function* () {
        // A process that died with a card up left it waiting, with no call to answer it.
        const id = "00000000-0000-4000-8000-0000000000c1";
        yield* Effect.scoped(
          Effect.gen(function* () {
            const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
            yield* sql`
              INSERT INTO assistant_proposals (id, thread_id, card, state, created_at)
              VALUES (${id}, ${THREAD}, ${JSON.stringify(cardNamed("Deal Watch"))}, 'waiting',
                '2026-12-06T09:00:00.000Z')
            `;
          }).pipe(
            Effect.provide(
              AssistantsDatabase.layerFromPath(file).pipe(Layer.provide(NodeServices.layer)),
            ),
          ),
        );
        // The next start opens the same database.
        yield* Effect.gen(function* () {
          const proposals = yield* AssistantProposals.AssistantProposals;
          const [card] = yield* proposals.list({ threadId: THREAD });
          assert.equal(card!.id, id);
          assert.equal(card!.state, "stopped");
          assert.equal(card!.outcome, AssistantProposals.STOPPED_BY_RESTART);
          const refused = yield* Effect.flip(proposals.answer({ id, create: true }));
          assert.equal(refused.reason, "invalid");
        }).pipe(Effect.provide(serviceAt(file)));
      }),
    ),
  );

  it.effect("closes when the person presses Stop, and then makes nothing", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const made = { count: 0 };
        const fiber = yield* Effect.forkChild(asking(cardNamed("Deal Watch"), made));
        const card = yield* waitingCard;
        // The app's Stop, as the client sends it and the server takes it in.
        yield* patchyDispatch({
          type: "thread.stop",
          threadId: THREAD,
          commandId: CommandId.make("stop-1"),
        } as { readonly type: string; readonly threadId: string })(Effect.void);
        assert.deepEqual(yield* Fiber.join(fiber), { answer: "stopped" });
        const [stopped] = yield* proposals.list({ threadId: THREAD });
        assert.equal(stopped!.state, "stopped");
        assert.equal(stopped!.outcome, AssistantProposals.STOPPED_BY_STOP);
        const late = yield* Effect.flip(proposals.answer({ id: card.id, create: true }));
        assert.equal(late.reason, "invalid");
        assert.equal(made.count, 0);
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("closes when the run that asked ends, or its conversation is archived", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const ended = yield* Effect.forkChild(asking(cardNamed("Deal Watch"), { count: 0 }));
        yield* waitingCard;
        // Another run of the conversation ending leaves it be; the one that asked ending closes it.
        yield* publish({
          type: "run.updated",
          threadId: THREAD,
          payload: { id: "run-0", status: "completed" },
        });
        yield* publish({
          type: "run.updated",
          threadId: THREAD,
          payload: { id: "run-1", status: "failed" },
        });
        assert.deepEqual(yield* Fiber.join(ended), { answer: "stopped" });

        const archived = yield* Effect.forkChild(
          asking(cardNamed("Spend Watch"), { count: 0 }, "run-2"),
        );
        yield* waitingCard;
        yield* publish({ type: "thread.archived", threadId: THREAD, payload: {} });
        assert.deepEqual(yield* Fiber.join(archived), { answer: "stopped" });
        assert.deepEqual(
          (yield* proposals.list({ threadId: THREAD })).map((entry) => [
            entry.state,
            entry.outcome,
          ]),
          [
            ["stopped", AssistantProposals.STOPPED_BY_STOP],
            ["stopped", AssistantProposals.STOPPED_BY_CLOSE],
          ],
        );
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("closes after an hour without an answer, and says so", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const made = { count: 0 };
        const fiber = yield* Effect.forkChild(asking(cardNamed("Deal Watch"), made));
        const card = yield* waitingCard;
        yield* TestClock.adjust("61 minutes");
        assert.deepEqual(yield* Fiber.join(fiber), { answer: "expired" });
        const [expired] = yield* proposals.list({ threadId: THREAD });
        assert.equal(expired!.outcome, AssistantProposals.STOPPED_BY_DEADLINE);
        assert.equal(
          (yield* Effect.flip(proposals.answer({ id: card.id, create: true }))).reason,
          "invalid",
        );
        assert.equal(made.count, 0);
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );

  it.effect("says on the card why Create failed", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const reason = "There are already 12 assistants, the most there can be.";
        const fiber = yield* Effect.forkChild(
          proposals.ask({
            threadId: THREAD,
            card: cardNamed("Deal Watch"),
            onCreate: Effect.fail(new PatchyAssistantError({ reason: "invalid", message: reason })),
          }),
        );
        const card = yield* waitingCard;
        const answered = yield* proposals.answer({ id: card.id, create: true });
        assert.equal(answered.state, "failed");
        assert.equal(answered.outcome, reason);
        assert.equal((yield* Effect.flip(Fiber.join(fiber))).message, reason);
      }).pipe(Effect.provide(serviceAt(file))),
    ),
  );
});
