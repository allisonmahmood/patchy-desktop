// Cards the person answers by id, each written once with exactly what Allow does. A tool call waits
// for the answer (at most an hour); Stop, a reply instead, the run ending, or an archive or delete
// closes it. A message between assistants has no call waiting, so its card stays until it's answered.
// Kept in `assistants.sqlite`.
import { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import {
  type AnswerAssistantProposalInput,
  type AssistantMessageCard,
  type AssistantProposal,
  AssistantProposalCard,
  type AssistantProposalState,
  type ListAssistantProposalsInput,
  PatchyAssistantError,
} from "@patchy-desktop/contracts/patchy";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { deliverMessage, messageArrived } from "./AssistantMessages.ts";
import { forgetScheduledTurn } from "./AssistantRegistry.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";
import * as AssistantsDatabase from "./AssistantsDatabase.ts";

/**
 * How the person answered a card: Create, Not now, a message instead, none before the conversation
 * stopped, or none within the hour a card waits.
 */
export type ProposalAnswer = "accepted" | "declined" | "replaced" | "stopped" | "expired";

/** The assistant made or scheduled. Connection access belongs to no assistant. */
export interface Created {
  readonly assistantId: string | null;
}

export type Asked<A> =
  | { readonly answer: "accepted"; readonly value: A }
  /** `said`: what the person wrote instead, so the agent reads it at once. */
  | { readonly answer: "replaced"; readonly said: string }
  | { readonly answer: "declined" | "stopped" | "expired" };

export interface AskRequest<A, E, R> {
  readonly threadId: string;
  /** The run that asked: its card closes when that run ends. */
  readonly runId?: string | null | undefined;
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
    /** Leaves a card to send `text` between two assistants, by id. The same text twice is one card. */
    readonly askToSend: (input: {
      readonly from: string;
      readonly to: string;
      readonly text: string;
      readonly toModes: AssistantMessageCard["toModes"];
    }) => Effect.Effect<AssistantMessageCard, PatchyAssistantError>;
    readonly list: (
      input: ListAssistantProposalsInput,
    ) => Effect.Effect<ReadonlyArray<AssistantProposal>, PatchyAssistantError>;
    /** Create or Not now on a waiting card; the card as it stands once Create has finished. */
    readonly answer: (
      input: AnswerAssistantProposalInput,
      connectionAccess?: boolean,
    ) => Effect.Effect<AssistantProposal, PatchyAssistantError>;
    /** The person wrote `said` to the conversation: a card waiting there is replaced, making nothing. */
    readonly replaceWaiting: (threadId: string, said: string) => Effect.Effect<void>;
    /** A card waiting in `threadId` is closed, making nothing, with `why` as its line. */
    readonly closeWaiting: (threadId: string, why: string) => Effect.Effect<void>;
  }
>()("patchy-desktop/patchy/AssistantProposals") {}

/** Why a card stopped waiting without an answer. */
export const STOPPED_BY_RESTART = "Patchy closed before you answered.";
export const STOPPED_BY_STOP = "The conversation stopped before you answered.";
export const STOPPED_BY_CLOSE = "Its conversation was archived or deleted before you answered.";
export const STOPPED_BY_DEADLINE = "No answer came within an hour.";

/** Enough for a daily message over a long holiday, and a stop to an agent that keeps asking. */
const MAX_WAITING_MESSAGES = 20;

/** How long a card waits for an answer: inside the 65 minutes Claude and Codex give the call. */
const ANSWER_WAIT = "60 minutes";
const TERMINAL_RUN = new Set(["completed", "interrupted", "failed", "cancelled", "rolled_back"]);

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
  readonly connectionAccess: boolean;
  /** It lets an app pass on the person's answers, so only a card that says so may allow it. */
  readonly answers: boolean;
  readonly threadId: string;
  readonly runId: string | null;
  /** What the person wrote instead, once replaced. */
  said: string;
  /** Why it closed without an answer, once stopped. */
  why: string;
  readonly answer: Deferred.Deferred<ProposalAnswer>;
  /** Done once the card's state is recorded for its answer. */
  readonly settled: Deferred.Deferred<void>;
}

const make = Effect.gen(function* () {
  const { sql } = yield* AssistantsDatabase.AssistantsDatabase;
  const schedules = yield* AssistantSchedules.AssistantSchedules;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const random = yield* SecureRandom.SecureRandom;
  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

  // Cards waiting for this process's tool calls. A card waits only while its call does.
  const waiters = new Map<string, Waiter>();

  // Messages are asked, answered and closed one at a time, so none is sent twice.
  const messages = Semaphore.makeUnsafe(1);

  // A card left waiting by an earlier process has no call to answer it any more. A message needs none.
  yield* sql`
    UPDATE assistant_proposals SET state = 'stopped', outcome = ${STOPPED_BY_RESTART},
      decided_at = ${yield* nowIso}
    WHERE state = 'waiting' AND json_extract(card, '$.kind') IS NOT 'message'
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
      connectionAccess: request.card.kind === "connection-access",
      answers:
        request.card.kind === "connection-access" &&
        request.card.connections.some((c) => c.tools.some((t) => t.answers)),
      threadId: request.threadId,
      runId: request.runId ?? null,
      said: "",
      why: STOPPED_BY_STOP,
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
      const answer = yield* Deferred.await(waiter.answer).pipe(
        Effect.timeoutOption(ANSWER_WAIT),
        Effect.map(Option.getOrElse((): ProposalAnswer => "expired")),
      );
      if (answer === "replaced") {
        yield* settle(answer);
        return { answer, said: waiter.said } as const;
      }
      if (answer === "expired") {
        yield* settle("stopped", { outcome: STOPPED_BY_DEADLINE });
        return { answer } as const;
      }
      if (answer !== "accepted") {
        yield* settle(answer, answer === "stopped" ? { outcome: waiter.why } : {});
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
      return proposal === null || (proposal.card.kind === "message" && input.messages !== true)
        ? []
        : [proposal];
    });
  });

  const refuse = (message: string) => new PatchyAssistantError({ reason: "invalid", message });

  const askToSend = Effect.fn("AssistantProposals.askToSend")(function* (
    input: Parameters<AssistantProposals["Service"]["askToSend"]>[0],
  ) {
    const rows = yield* sql<{
      readonly id: string;
      readonly name: string;
      readonly thread_id: string;
    }>`
      SELECT id, name, thread_id FROM assistants
      WHERE id IN (${input.from}, ${input.to}) AND thread_id IS NOT NULL AND archived_at IS NULL
    `.pipe(Effect.mapError(failed));
    const from = rows.find((row) => row.id === input.from);
    const to = rows.find((row) => row.id === input.to);
    if (from === undefined || to === undefined) return yield* refuse("It was archived or deleted.");
    const card: AssistantMessageCard = {
      kind: "message",
      from: from.name,
      to: to.name,
      text: input.text,
      toThreadId: ThreadId.make(to.thread_id),
      toModes: input.toModes,
    };
    const waiting = (yield* list({
      threadId: ThreadId.make(from.thread_id),
      waiting: true,
      messages: true,
    })).flatMap(({ card }) => (card.kind === "message" ? [card] : []));
    const same = waiting.find(
      (one) => one.toThreadId === card.toThreadId && one.text === card.text,
    );
    if (same !== undefined) return same;
    if (waiting.length >= MAX_WAITING_MESSAGES) {
      return yield* refuse(
        `${waiting.length} of your messages already wait for the person, so this one wasn't kept. Tell them yourself, in your reply or report.`,
      );
    }
    yield* sql`
      INSERT INTO assistant_proposals (id, thread_id, card, state, created_at)
      VALUES (${yield* random.uuidV4()}, ${from.thread_id}, ${encodeCard(card)}, 'waiting', ${yield* nowIso})
    `.pipe(Effect.mapError(failed));
    yield* schedules.announce;
    return card;
  }, messages.withPermits(1));

  /**
   * Sends a waiting message on Allow, or doesn't on Not now; false when `id` isn't one. One that got
   * there without its record (a crash) reads as sent. When that can't be told, the card keeps waiting.
   */
  const answerMessage = Effect.fn("AssistantProposals.answerMessage")(
    function* ({ id, create }: AnswerAssistantProposalInput) {
      const proposal = yield* rowOf(id);
      if (proposal?.state !== "waiting" || proposal.card.kind !== "message") return false;
      const message = { id, senderThreadId: proposal.threadId, card: proposal.card };
      const arrived = messageArrived(threads, message);
      if (yield* arrived) yield* record(id, "created");
      else if (!create) yield* record(id, "declined");
      else {
        const why = yield* deliverMessage(threads, message).pipe(
          Effect.as(null),
          Effect.catch((error) => Effect.succeed(error.message)),
        );
        if (why === null || (yield* arrived)) yield* record(id, "created");
        else yield* record(id, "failed", { outcome: why });
      }
      return true;
    },
    messages.withPermits(1),
    Effect.uninterruptible,
  );

  const answer = Effect.fn("AssistantProposals.answer")(function* (
    input: AnswerAssistantProposalInput,
    connectionAccess = false,
  ) {
    const waiter = waiters.get(input.id);
    if (waiter?.answers && input.create && !input.showsAnswers)
      return yield* refuse("Update Patchy on this device, or allow this on your computer.");
    const taken =
      waiter !== undefined &&
      waiter.connectionAccess === connectionAccess &&
      (yield* Deferred.succeed(waiter.answer, input.create ? "accepted" : "declined"));
    if (!taken || waiter === undefined) {
      const answered = !connectionAccess && (yield* answerMessage(input));
      const proposal = yield* rowOf(input.id);
      if (proposal === null) {
        return yield* new PatchyAssistantError({
          reason: "not_found",
          message: "That proposal is gone.",
        });
      }
      if (answered) return proposal;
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

  /** Answers every waiting card that `matches` as `answer`, after `before` notes why on it. */
  const answerWaiting = (
    matches: (waiter: Waiter) => boolean,
    answer: ProposalAnswer,
    before: (waiter: Waiter) => void,
  ) =>
    Effect.forEach(
      [...waiters.values()].filter(matches),
      (waiter) =>
        Effect.suspend(() => {
          before(waiter);
          return Deferred.succeed(waiter.answer, answer);
        }),
      { discard: true },
    );

  const replaceWaiting = (threadId: string, said: string) =>
    answerWaiting(
      (waiter) => waiter.threadId === threadId,
      "replaced",
      (waiter) => (waiter.said = said),
    );

  const closeWaiting = (threadId: string, why: string) =>
    answerWaiting(
      (waiter) => waiter.threadId === threadId,
      "stopped",
      (waiter) => (waiter.why = why),
    );

  /** Closes the messages waiting in an archived or deleted conversation, unless one got there. */
  const closeMessages = Effect.fn("AssistantProposals.closeMessages")(
    function* (senderThreadId: ThreadId) {
      const waiting = yield* list({ threadId: senderThreadId, waiting: true, messages: true });
      for (const { id, card } of waiting) {
        if (card.kind !== "message") continue;
        // One that can't be told apart keeps waiting, and doesn't keep the others open.
        yield* messageArrived(threads, { id, senderThreadId, card }).pipe(
          Effect.flatMap((arrived) =>
            arrived ? record(id, "created") : record(id, "stopped", { outcome: STOPPED_BY_CLOSE }),
          ),
          Effect.ignore({ log: true }),
        );
      }
    },
    messages.withPermits(1),
    Effect.ignore({ log: true }),
  );

  // A card closes when the run that asked ends (stopped, failed or done without an answer), and
  // when its conversation is archived or deleted, however that happened.
  yield* Effect.forkScoped(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
      if (event.type === "run.updated" && TERMINAL_RUN.has(event.payload.status)) {
        const runId = event.payload.id;
        forgetScheduledTurn(event.threadId, runId);
        return answerWaiting(
          (waiter) => waiter.runId === runId,
          "stopped",
          (waiter) => (waiter.why = STOPPED_BY_STOP),
        );
      }
      return event.type === "thread.archived" || event.type === "thread.deleted"
        ? Effect.andThen(
            closeWaiting(event.threadId, STOPPED_BY_CLOSE),
            closeMessages(event.threadId),
          )
        : Effect.void;
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("Proposals stopped following runs", cause)),
    ),
    { startImmediately: true },
  );

  return AssistantProposals.of({ ask, askToSend, list, answer, replaceWaiting, closeWaiting });
});

/** Beside the assistants (Assistants.layer), over their database, schedules' announcements and runs. */
export const layer = Layer.effect(AssistantProposals, make);
