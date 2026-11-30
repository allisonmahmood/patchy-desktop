// Patchy prototype: making another assistant from the default assistant's proposal. The proposal is
// checked and frozen with the agent, modes and first runs it will have, shown to the person through
// `ask` (the base's own approval, PatchyMakeAssistantTool.ts), and made only on their yes, from that
// same plan. One proposal waits per conversation; nothing of it outlives the call.
import {
  type Assistant,
  type AssistantSchedule,
  PatchyAssistantError,
  ThreadId,
} from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";

import type { Approval } from "../mcp/McpClientInput.ts";
import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { localTimeZone } from "./AssistantContext.ts";
import {
  CARD_MAX,
  describeMoment,
  freezePlan,
  type MakeAssistantInput,
  normalizeProposal,
  type Plan,
  planState,
  type Proposal,
  refusalFor,
  renderApproval,
} from "./AssistantProposal.ts";
import { isDefaultConversation } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";

/** Asks the person to approve `message`; an answer counts only for the `state` it was given for. */
export type Ask = (request: {
  readonly message: string;
  readonly state: string;
}) => Effect.Effect<Approval>;

export interface MakeOutcome {
  readonly made: boolean;
  /** For the agent to relay in its own words. */
  readonly message: string;
}

export const NOT_HERE =
  "make_assistant works only in the default assistant's own conversation. Here, just answer.";
export const ONE_AT_A_TIME =
  "Another proposal in this conversation is waiting for the person's answer. Wait for it, and propose again only if they ask.";

const NOT_MADE: Record<Exclude<Approval, "accepted">, string> = {
  declined:
    "The person declined, so nothing was made. Carry on with the conversation, and don't propose it again unless they ask.",
  unconfirmed:
    "No approval came back from the person for this proposal, so nothing was made. Call again to ask them.",
  unavailable:
    "This conversation's agent can't show the person an approval, so nothing was made. In a conversation on Claude or Codex it can be asked.",
  // Never read: the question is this call's answer, and the client calls again with the reply.
  asked: "Waiting for the person's answer.",
};

const invalid = (message: string) => new PatchyAssistantError({ reason: "invalid", message });

/** Conversations with a proposal waiting for the person's answer. */
const waiting = new Set<string>();

/** Claims the conversation's one waiting proposal, refused while another holds it. */
const claim = (threadId: string) =>
  Effect.suspend(() => {
    if (waiting.has(threadId)) return Effect.fail(invalid(ONE_AT_A_TIME));
    waiting.add(threadId);
    return Effect.void;
  });

const REFERENCE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Six letters and digits, different on each card so no two read the same. */
const newReference = Effect.forEach(Array.from({ length: 6 }), () =>
  Random.nextIntBetween(0, REFERENCE_LETTERS.length, { halfOpen: true }),
).pipe(Effect.map((picks) => picks.map((pick) => REFERENCE_LETTERS[pick]).join("")));

/** Each schedule's next run from now, as the base's scheduler computes it; null when it has none. */
const firstRunsOf = (proposal: Proposal) =>
  Effect.map(DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone), (now) =>
    proposal.schedules.map((schedule) => {
      const next = nextScheduledRunAt(schedule.when, now);
      return next === null ? null : DateTime.toEpochMillis(next);
    }),
  );

/**
 * Proposes a new assistant from the default assistant's conversation `threadId`, made only if the
 * person approves. Refused, with a reason to relay, anywhere else, while another proposal there
 * waits, or when a check fails before asking or again on acting.
 */
export const makeFromProposal = Effect.fn("AssistantMaker.makeFromProposal")(function* (input: {
  readonly threadId: string;
  readonly proposal: MakeAssistantInput;
  readonly ask: Ask;
  readonly timeZone?: string;
}) {
  if (!isDefaultConversation(input.threadId)) return yield* invalid(NOT_HERE);
  const normalized = normalizeProposal(input.proposal);
  if ("refused" in normalized) return yield* invalid(normalized.refused);
  // One resource: claimed without interruption, and given back on every way out.
  return yield* Effect.acquireUseRelease(
    claim(input.threadId),
    () => propose(input.threadId, normalized.ok, input.ask, input.timeZone ?? localTimeZone()),
    () => Effect.sync(() => waiting.delete(input.threadId)),
  );
});

const propose = Effect.fn("AssistantMaker.propose")(function* (
  threadId: string,
  proposal: Proposal,
  ask: Ask,
  timeZone: string,
) {
  const assistants = yield* Assistants.Assistants;
  const facts = yield* assistants.proposalFacts;
  const refusal = refusalFor(proposal, {
    ...facts,
    now: DateTime.toEpochMillis(yield* DateTime.now),
  });
  if (refusal !== undefined) return yield* invalid(refusal);
  const firstRuns = yield* firstRunsOf(proposal);
  const missing = firstRuns.indexOf(null);
  if (missing !== -1) return yield* invalid(`Schedule ${missing + 1} has no time ahead to run at.`);
  const plan = freezePlan({
    proposal,
    launch: yield* assistants.launchFor(ThreadId.make(threadId)),
    firstRuns: firstRuns.filter((run) => run !== null),
  });
  const message = renderApproval(plan, yield* newReference, timeZone);
  if (message.length > CARD_MAX) {
    return yield* invalid("The proposal is too long to read on one approval. Say it more briefly.");
  }

  const answer = yield* ask({ message, state: planState(plan) });
  if (answer !== "accepted")
    return { made: false, message: NOT_MADE[answer] } satisfies MakeOutcome;

  // A first run the person read must still be the first run; the rest is checked again inside.
  const runsNow = yield* firstRunsOf(proposal);
  const moved = runsNow.findIndex((run, index) => run !== plan.firstRuns[index]);
  if (moved !== -1) {
    return yield* invalid(
      `Schedule ${moved + 1} would first run at another time than the approval showed, so nothing was made. Propose it again.`,
    );
  }
  const made = yield* assistants.createProposed(plan);
  yield* scheduled(made, plan, timeZone).pipe(
    // All of it or none of it. A process stopping in between leaves at most paused schedules.
    Effect.catch((error) =>
      assistants.remove(made.id).pipe(
        Effect.matchEffect({
          onSuccess: () => Effect.fail(invalid(`${error.message} Nothing was kept.`)),
          onFailure: () =>
            Effect.fail(
              invalid(
                `${error.message} An assistant named “${made.name}” was left behind and couldn't be removed; delete it from Assistants.`,
              ),
            ),
        }),
      ),
    ),
  );
  return {
    made: true,
    message: `${made.name} is made and listed under Assistants. ${
      plan.firstRuns.length === 0
        ? "It runs only when asked."
        : plan.firstRuns
            .map(
              (run, index) => `Schedule ${index + 1} first runs ${describeMoment(run, timeZone)}.`,
            )
            .join(" ")
    }`,
  } satisfies MakeOutcome;
});

/**
 * The plan's schedules, made paused and switched on only once all exist, each then starting when
 * the approval said. One approval covers them, since it showed when they run; to ask for them
 * apart, leave them off the card and ask again here, with a state of their own.
 */
const scheduled = Effect.fn("AssistantMaker.scheduled")(function* (
  made: Assistant,
  plan: Plan,
  timeZone: string,
) {
  const schedules = yield* AssistantSchedules.AssistantSchedules;
  const paused = yield* Effect.forEach(plan.proposal.schedules, (schedule) =>
    schedules.create({
      assistantId: made.id,
      when: schedule.when,
      instruction: schedule.instruction,
      title: schedule.title,
      enabled: false,
    }),
  );
  yield* switchOn(schedules, paused, plan, timeZone);
});

/**
 * Switches the paused schedules on as one step nothing interrupts. If one can't be, or would start
 * other than shown, those already on are paused again. A process that stops in the middle can
 * still leave some on and the rest paused: each one the person approved.
 */
const switchOn = (
  schedules: AssistantSchedules.AssistantSchedules["Service"],
  paused: ReadonlyArray<AssistantSchedule>,
  plan: Plan,
  timeZone: string,
) =>
  Effect.suspend(() => {
    const on: Array<string> = [];
    return Effect.forEach(
      paused,
      (schedule, index) =>
        schedules.resume(schedule.id).pipe(
          Effect.tap(() => Effect.sync(() => on.push(schedule.id))),
          Effect.flatMap((resumed) => {
            const expected = plan.firstRuns[index]!;
            return resumed.nextRunAt !== null && Date.parse(resumed.nextRunAt) === expected
              ? Effect.void
              : Effect.fail(
                  invalid(
                    `Schedule ${index + 1} would first run ${resumed.nextRunAt === null ? "never" : describeMoment(Date.parse(resumed.nextRunAt), timeZone)}, not ${describeMoment(expected, timeZone)} as the approval showed.`,
                  ),
                );
          }),
        ),
      { discard: true },
    ).pipe(
      Effect.tapError(() =>
        Effect.forEach(on, (id) => schedules.pause(id).pipe(Effect.ignore), { discard: true }),
      ),
    );
  }).pipe(Effect.uninterruptible);
