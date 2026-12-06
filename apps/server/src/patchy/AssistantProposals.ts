// Patchy prototype: the app's own card for what the default assistant proposes (AssistantMaker.ts).
// Written once with exactly what Create makes and answered by its id; a message the person sends
// instead replaces it. The tool call waits for the answer, so it works on every agent. Kept in
// `assistants.sqlite`; a card a restart left waiting reads as stopped.
import {
  type AnswerAssistantProposalInput,
  type AssistantProposal,
  AssistantProposalCard,
  type AssistantProposalState,
  type ListAssistantProposalsInput,
  PatchyAssistantError,
  ThreadId,
} from "@patchy-desktop/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";

/** How the person answered a card: Create, Not now, a message instead, or none before a stop. */
export type ProposalAnswer = "accepted" | "declined" | "replaced" | "stopped";

/** What a card's Create made, recorded on the card: the assistant it made or scheduled. */
export interface Created {
  readonly assistantId: string;
}

export type Asked<A> =
  | { readonly answer: "accepted"; readonly value: A }
  /** `said`: what the person wrote instead, so the agent reads it at once. */
  | { readonly answer: "replaced"; readonly said: string }
  | { readonly answer: "declined" | "stopped" };

export interface AskRequest<A, E, R> {
  readonly threadId: string;
  readonly card: AssistantProposalCard;
  /** What Create does, once, to its end; it fails with what the card then says. */
  readonly onCreate: Effect.Effect<readonly [A, Created], E, R>;
}

/** Shows a card and waits for its answer; on Create, runs `onCreate` and records what it made. */
export type Ask = <A, E extends { readonly message: string }, R>(
  request: AskRequest<A, E, R>,
) => Effect.Effect<Asked<A>, E | PatchyAssistantError, R>;

export class AssistantProposals extends Context.Service<
  AssistantProposals,
  {
    readonly ask: Ask;
    readonly list: (
      input: ListAssistantProposalsInput,
    ) => Effect.Effect<ReadonlyArray<AssistantProposal>, PatchyAssistantError>;
    /** Create or Not now on a waiting card; the card as it stands once Create has finished. */
    readonly answer: (
      input: AnswerAssistantProposalInput,
    ) => Effect.Effect<AssistantProposal, PatchyAssistantError>;
    /** The person wrote `said` to the conversation: a card waiting there is replaced, making nothing. */
    readonly replaceWaiting: (threadId: string, said: string) => Effect.Effect<void>;
  }
>()("patchy-desktop/patchy/AssistantProposals") {}

/** Why a card stopped waiting without an answer. */
export const STOPPED_BY_RESTART = "Patchy closed before you answered.";
export const STOPPED_BY_STOP = "The conversation stopped before you answered.";

interface Row {
  readonly id: string;
  readonly thread_id: string;
  readonly card: string;
  readonly state: string;
  readonly outcome: string | null;
  readonly assistant_id: string | null;
  readonly created_at: string;
  readonly decided_at: string | null;
}

const decodeCard = Schema.decodeUnknownOption(Schema.fromJsonString(AssistantProposalCard));
const encodeCard = Schema.encodeSync(Schema.fromJsonString(AssistantProposalCard));
const isState = Schema.is(
  Schema.Literals(["waiting", "created", "declined", "replaced", "stopped", "failed"]),
);

const toProposal = (row: Row): AssistantProposal | null => {
  const card = decodeCard(row.card);
  if (Option.isNone(card) || !isState(row.state)) return null;
  return {
    id: row.id,
    threadId: ThreadId.make(row.thread_id),
    card: card.value,
    state: row.state,
    outcome: row.outcome,
    assistantId: row.assistant_id,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
  };
};

const failed = (cause: unknown) =>
  new PatchyAssistantError({
    reason: "failed",
    message: `Patchy's assistants database could not be read or written: ${String(cause)}`,
  });

const NO_LONGER_WAITING: Record<Exclude<AssistantProposalState, "waiting">, string> = {
  created: "This was already answered.",
  declined: "This was already answered.",
  replaced: "This was replaced by a newer proposal.",
  stopped: "This no longer waits for an answer.",
  failed: "This was already answered.",
};

interface Waiter {
  readonly threadId: string;
  /** What the person wrote instead, once replaced. */
  said: string;
  readonly answer: Deferred.Deferred<ProposalAnswer>;
  /** Done once the card's state is recorded for its answer. */
  readonly settled: Deferred.Deferred<void>;
}

export const make = Effect.gen(function* () {
  const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
  const schedules = yield* AssistantSchedules.AssistantSchedules;
  const random = yield* SecureRandom.SecureRandom;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  // Cards waiting for this process's tool calls. A card waits only while its call does.
  const waiters = new Map<string, Waiter>();

  // A card left waiting by an earlier process has no call to answer it any more.
  yield* sql`
    UPDATE assistant_proposals SET state = 'stopped', outcome = ${STOPPED_BY_RESTART},
      decided_at = ${yield* nowIso}
    WHERE state = 'waiting'
  `.pipe(Effect.mapError(failed));

  const rowOf = (id: string) =>
    sql<Row>`SELECT * FROM assistant_proposals WHERE id = ${id}`.pipe(
      Effect.mapError(failed),
      Effect.map(([row]) => (row === undefined ? null : toProposal(row))),
    );

  const record = Effect.fn("AssistantProposals.record")(function* (
    id: string,
    state: Exclude<AssistantProposalState, "waiting">,
    details: { readonly outcome?: string | null; readonly assistantId?: string | null } = {},
  ) {
    yield* sql`
      UPDATE assistant_proposals SET state = ${state}, outcome = ${details.outcome ?? null},
        assistant_id = ${details.assistantId ?? null}, decided_at = ${yield* nowIso}
      WHERE id = ${id} AND state = 'waiting'
    `.pipe(Effect.mapError(failed));
    yield* schedules.announce;
  });

  const ask: Ask = Effect.fn("AssistantProposals.ask")(function* <
    A,
    E extends { readonly message: string },
    R,
  >(request: AskRequest<A, E, R>) {
    const id = yield* random.uuidV4();
    const waiter: Waiter = {
      threadId: request.threadId,
      said: "",
      answer: yield* Deferred.make<ProposalAnswer>(),
      settled: yield* Deferred.make<void>(),
    };
    // Registered before the card is written, so a click on a card just shown always finds it.
    waiters.set(id, waiter);
    const settle = (
      state: Exclude<AssistantProposalState, "waiting">,
      details?: Parameters<typeof record>[2],
    ) =>
      record(id, state, details).pipe(
        Effect.ensuring(
          Effect.sync(() => waiters.delete(id)).pipe(
            Effect.andThen(Deferred.succeed(waiter.settled, undefined)),
          ),
        ),
      );
    return yield* Effect.gen(function* (): Effect.fn.Return<Asked<A>, E | PatchyAssistantError, R> {
      yield* sql`
          INSERT INTO assistant_proposals (id, thread_id, card, state, created_at)
          VALUES (${id}, ${request.threadId}, ${encodeCard(request.card)}, 'waiting', ${yield* nowIso})
        `.pipe(Effect.mapError(failed));
      yield* schedules.announce;
      const answer = yield* Deferred.await(waiter.answer);
      if (answer === "replaced") {
        yield* settle(answer);
        return { answer, said: waiter.said } as const;
      }
      if (answer !== "accepted") {
        yield* settle(answer, answer === "stopped" ? { outcome: STOPPED_BY_STOP } : {});
        return { answer } as const;
      }
      // What Create does runs to its end once started, and its outcome is on the card.
      const made = yield* Effect.exit(Effect.uninterruptible(request.onCreate));
      if (Exit.isSuccess(made)) {
        const [value, created] = made.value;
        yield* settle("created", { assistantId: created.assistantId });
        return { answer: "accepted", value } as const;
      }
      const reason = Exit.findErrorOption(made);
      yield* settle("failed", {
        outcome: Option.isSome(reason) ? reason.value.message : "It couldn't be made.",
      });
      return yield* Effect.failCause(made.cause);
    }).pipe(
      // A call that ends before its card is answered (the conversation stopped) stops the card.
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) || waiters.get(id) === undefined
          ? Effect.void
          : settle("stopped", { outcome: STOPPED_BY_STOP }).pipe(Effect.ignore),
      ),
    );
  });

  const list = Effect.fn("AssistantProposals.list")(function* (input: ListAssistantProposalsInput) {
    const rows = yield* sql<Row>`
      SELECT * FROM assistant_proposals
      WHERE (${input.threadId ?? null} IS NULL OR thread_id = ${input.threadId ?? null})
        AND (${input.waiting === true ? 1 : 0} = 0 OR state = 'waiting')
      ORDER BY created_at, rowid
    `.pipe(Effect.mapError(failed));
    return rows.flatMap((row) => {
      const proposal = toProposal(row);
      return proposal === null ? [] : [proposal];
    });
  });

  const refuse = (message: string) => new PatchyAssistantError({ reason: "invalid", message });

  const answer = Effect.fn("AssistantProposals.answer")(function* (
    input: AnswerAssistantProposalInput,
  ) {
    const waiter = waiters.get(input.id);
    const taken =
      waiter !== undefined &&
      (yield* Deferred.succeed(waiter.answer, input.create ? "accepted" : "declined"));
    if (!taken || waiter === undefined) {
      const proposal = yield* rowOf(input.id);
      if (proposal === null) {
        return yield* new PatchyAssistantError({
          reason: "not_found",
          message: "That proposal is gone.",
        });
      }
      return yield* refuse(
        proposal.state === "waiting"
          ? NO_LONGER_WAITING.stopped
          : NO_LONGER_WAITING[proposal.state],
      );
    }
    yield* Deferred.await(waiter.settled);
    const proposal = yield* rowOf(input.id);
    if (proposal === null) return yield* refuse("That proposal is gone.");
    return proposal;
  });

  const replaceWaiting = (threadId: string, said: string) =>
    Effect.forEach(
      [...waiters.values()].filter((waiter) => waiter.threadId === threadId),
      (waiter) =>
        Effect.suspend(() => {
          waiter.said = said;
          return Deferred.succeed(waiter.answer, "replaced");
        }),
      { discard: true },
    );

  return AssistantProposals.of({ ask, list, answer, replaceWaiting });
});

/** Beside the assistants (Assistants.layer), over their database and schedules' announcements. */
export const layer = Layer.effect(AssistantProposals, make);
