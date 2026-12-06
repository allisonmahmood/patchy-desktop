// @effect-diagnostics nodeBuiltinImport:off - a temporary home on disk, opened again as a restart would.
// The app's own card for a proposed assistant: what can go wrong without anyone noticing. Not now
// makes nothing, a card the person wrote over can't make what it showed, a card left by a restart
// or a stopped conversation can't be answered, and a Create that fails says why on the card. The
// real service over a real database; schedules only pass its announcements on.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  type AssistantProposalCard,
  PatchyAssistantError,
  ThreadId,
} from "@patchy-desktop/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";

import * as AssistantProposals from "./AssistantProposals.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";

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

/** The service over the database at `file`, as a start of the server opens it. */
const serviceAt = (file: string) =>
  AssistantProposals.layer.pipe(
    Layer.provideMerge(AssistantsDatabase.layerFromPath(file)),
    Layer.provideMerge(announcing),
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

/** Asks `card`, counting each time its Create runs. */
const asking = (card: AssistantProposalCard, made: { count: number }) =>
  Effect.gen(function* () {
    const proposals = yield* AssistantProposals.AssistantProposals;
    return yield* proposals.ask({
      threadId: THREAD,
      card,
      onCreate: Effect.sync(() => {
        made.count += 1;
        return [card.name, { assistantId: ASSISTANT_ID }] as const;
      }),
    });
  });

describe("a proposal's card", () => {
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
            entry.card.name,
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

  it.effect("stops when its conversation stops, and says why", () =>
    withHome((file) =>
      Effect.gen(function* () {
        const proposals = yield* AssistantProposals.AssistantProposals;
        const fiber = yield* Effect.forkChild(asking(cardNamed("Deal Watch"), { count: 0 }));
        const card = yield* waitingCard;
        yield* Fiber.interrupt(fiber);
        const [stopped] = yield* proposals.list({ threadId: THREAD });
        assert.equal(stopped!.state, "stopped");
        assert.equal(stopped!.outcome, AssistantProposals.STOPPED_BY_STOP);
        assert.equal(
          (yield* Effect.flip(proposals.answer({ id: card.id, create: true }))).reason,
          "invalid",
        );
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
