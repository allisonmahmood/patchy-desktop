// Patchy prototype: making another assistant from the default assistant's proposal: checked, frozen
// with the agent and modes it will have, shown on the app's own card (AssistantProposals.ts) and
// made only on Create, from that plan. Its schedules are a second card, made only on Allow. One
// proposal waits per conversation; nothing of it outlives the call.
import {
  type Assistant,
  type AssistantSchedule,
  PatchyAssistantError,
  ThreadId,
} from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { localTimeZone } from "./AssistantContext.ts";
import {
  asParagraph,
  assistantCard,
  describeMoment,
  describeWhen,
  freezePlan,
  type MakeAssistantInput,
  normalizeProposal,
  type ProposedSchedule,
  type Proposal,
  refusalFor,
  schedulesCard,
} from "./AssistantProposal.ts";
import type { Ask, Asked } from "./AssistantProposals.ts";
import { isDefaultConversation } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";

export interface MakeOutcome {
  readonly made: boolean;
  /** For the agent to relay in its own words. */
  readonly message: string;
}

export const NOT_HERE =
  "make_assistant works only in the default assistant's own conversation. Here, just answer.";
export const ONE_AT_A_TIME =
  "Another proposal in this conversation is waiting for the person's answer. Wait for it, and propose again only if they ask.";

type NotAccepted = Exclude<Asked<unknown>, { readonly answer: "accepted" }>;

/** What the person wrote instead of answering a card, quoted for the agent as their words. */
const wrote = (said: string) => `They wrote: "${asParagraph(said).slice(0, 2000)}"`;

const notMade = (asked: NotAccepted) =>
  asked.answer === "replaced"
    ? `The person wrote to you instead of answering, so nothing was made and the card is closed. ${wrote(asked.said)} If they want it changed, propose it again with their changes; otherwise answer them.`
    : asked.answer === "declined"
      ? "The person chose Not now, so nothing was made. Carry on with the conversation, and don't propose it again unless they ask."
      : "The conversation stopped before the person answered, so nothing was made.";

const noSchedules = (asked: NotAccepted) =>
  asked.answer === "replaced"
    ? `The person wrote to you instead of answering about its schedules, so it has none. ${wrote(asked.said)}`
    : asked.answer === "declined"
      ? "The person chose Not now for its schedules, so it has none and runs only when asked."
      : "The conversation stopped before the person answered about its schedules, so it has none.";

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

/** Each schedule's next run from now, as the base's scheduler computes it; null when it has none. */
const firstRunsOf = (schedules: ReadonlyArray<ProposedSchedule>) =>
  Effect.map(DateTime.withCurrentZoneLocal(DateTime.nowInCurrentZone), (now) =>
    schedules.map((schedule) => {
      const next = nextScheduledRunAt(schedule.when, now);
      return next === null ? null : DateTime.toEpochMillis(next);
    }),
  );

/**
 * Proposes a new assistant from the default assistant's conversation `threadId`, made only if the
 * person presses Create, and its schedules only if they then press Allow. Refused, with a reason to
 * relay, anywhere else, while another proposal there waits, or when a check fails before asking or
 * again on acting.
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
  const missing = (yield* firstRunsOf(proposal.schedules)).indexOf(null);
  if (missing !== -1) return yield* invalid(`Schedule ${missing + 1} has no time ahead to run at.`);
  const plan = freezePlan({
    proposal,
    launch: yield* assistants.launchFor(ThreadId.make(threadId)),
  });

  // The limits are checked again inside, against what exists when Create is pressed.
  const asked = yield* ask({
    threadId,
    card: assistantCard(plan),
    onCreate: Effect.map(
      assistants.createProposed(plan),
      (made) => [made, { assistantId: made.id }] as const,
    ),
  });
  if (asked.answer !== "accepted") {
    return { made: false, message: notMade(asked) } satisfies MakeOutcome;
  }
  const made = asked.value;
  const listed = `${made.name} is made and listed under Assistants.`;
  if (proposal.schedules.length === 0) {
    return { made: true, message: `${listed} It runs only when asked.` } satisfies MakeOutcome;
  }
  return {
    made: true,
    message: `${listed} ${yield* askForSchedules(threadId, made, proposal.schedules, ask, timeZone)}`,
  } satisfies MakeOutcome;
});

/**
 * The new assistant's schedules, on a card of their own with the first runs as they are now, made
 * only on Allow. Whatever happens it has been made, so this says what became of its schedules.
 */
const askForSchedules = Effect.fn("AssistantMaker.askForSchedules")(function* (
  threadId: string,
  made: Assistant,
  schedules: ReadonlyArray<ProposedSchedule>,
  ask: Ask,
  timeZone: string,
) {
  const firstRuns = yield* firstRunsOf(schedules);
  const gone = firstRuns.indexOf(null);
  if (gone !== -1) {
    return `Schedule ${gone + 1} has no time ahead to run at any more, so it has no schedules; the person can add one on its page.`;
  }
  const shown = firstRuns.filter((run) => run !== null);
  return yield* ask({
    threadId,
    card: schedulesCard(made.name, schedules, shown),
    onCreate: Effect.as(createSchedules(made, schedules, shown, timeZone), [
      undefined,
      { assistantId: made.id },
    ] as const),
  }).pipe(
    Effect.map((asked) =>
      asked.answer === "accepted"
        ? shown
            .map(
              (run, index) =>
                `Schedule ${index + 1} (${describeWhen(schedules[index]!.when)}) first runs ${describeMoment(run, timeZone)}.`,
            )
            .join(" ")
        : noSchedules(asked),
    ),
    Effect.catch((error) =>
      Effect.succeed(`Its schedules weren't made: ${error.message} It runs only when asked.`),
    ),
  );
});

/**
 * The schedules the card showed, each first running when it said: made paused and switched on only
 * once all exist. If any part fails, the schedules made so far are removed; the assistant stays.
 */
const createSchedules = Effect.fn("AssistantMaker.createSchedules")(function* (
  made: Assistant,
  schedules: ReadonlyArray<ProposedSchedule>,
  shown: ReadonlyArray<number>,
  timeZone: string,
) {
  const service = yield* AssistantSchedules.AssistantSchedules;
  const now = yield* firstRunsOf(schedules);
  const moved = now.findIndex((run, index) => run !== shown[index]);
  if (moved !== -1) {
    return yield* invalid(
      `Schedule ${moved + 1} would first run at another time than the card showed, so none was made. Ask for it again.`,
    );
  }
  const created: Array<AssistantSchedule> = [];
  yield* Effect.gen(function* () {
    for (const schedule of schedules) {
      created.push(
        yield* service.create({
          assistantId: made.id,
          when: schedule.when,
          instruction: schedule.instruction,
          title: schedule.title,
          enabled: false,
        }),
      );
    }
    yield* switchOn(service, created, shown, timeZone);
  }).pipe(
    Effect.tapError(() =>
      Effect.forEach(created, (schedule) => service.remove(schedule.id).pipe(Effect.ignore), {
        discard: true,
      }),
    ),
  );
});

/**
 * Switches the paused schedules on as one step nothing interrupts. If one can't be, or would start
 * other than shown, those already on are paused again. A process that stops in the middle can
 * still leave some on and the rest paused: each one the person allowed.
 */
const switchOn = (
  schedules: AssistantSchedules.AssistantSchedules["Service"],
  paused: ReadonlyArray<AssistantSchedule>,
  shown: ReadonlyArray<number>,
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
            const expected = shown[index]!;
            return resumed.nextRunAt !== null && Date.parse(resumed.nextRunAt) === expected
              ? Effect.void
              : Effect.fail(
                  invalid(
                    `Schedule ${index + 1} would first run ${resumed.nextRunAt === null ? "never" : describeMoment(Date.parse(resumed.nextRunAt), timeZone)}, not ${describeMoment(expected, timeZone)} as the card showed.`,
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
