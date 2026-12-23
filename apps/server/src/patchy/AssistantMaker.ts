// Patchy prototype: making another assistant from the default assistant's proposal: checked, frozen
// with the agent and modes it will have, shown on the app's own card (AssistantProposals.ts) and
// made only on Create, from that plan. Its schedules are a second card, made only on Allow, which
// any assistant can also ask for itself (`proposeSchedules`). One proposal waits per conversation.
import { ThreadId } from "@patchy-desktop/contracts/baseSchemas";
import {
  type Assistant,
  type AssistantSchedule,
  PatchyAssistantError,
} from "@patchy-desktop/contracts/patchy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { runScript } from "./WatchmanSandbox.ts";
import { localTimeZone } from "./AssistantContext.ts";
import {
  assistantCard,
  describeMoment,
  describeWhen,
  freezePlan,
  type MakeAssistantInput,
  normalizeProposal,
  normalizeSchedules,
  type ProposedSchedule,
  type Proposal,
  refusalFor,
  schedulesCard,
} from "./AssistantProposal.ts";
import type { Ask, Asked } from "./AssistantProposals.ts";
import { assistantForThread, isDefaultConversation } from "./AssistantRegistry.ts";
import * as Assistants from "./Assistants.ts";
import * as AssistantSchedules from "./AssistantSchedules.ts";

export interface MakeOutcome {
  readonly made: boolean;
  /** For the agent to relay in its own words. */
  readonly message: string;
  /** What the person wrote instead of answering, as they wrote it: their words, not the tool's. */
  readonly said?: string;
}

export const NOT_HERE =
  "make_assistant works only in the default assistant's own conversation. Here, just answer.";
export const SCHEDULES_HERE =
  "propose_schedule works only in an assistant's own conversation, for that assistant.";
export const ONE_AT_A_TIME =
  "Another proposal in this conversation is waiting for the person's answer. Wait for it, and propose again only if they ask.";

type NotAccepted = Exclude<Asked<unknown>, { readonly answer: "accepted" }>;

/** At most this many characters of what the person wrote go back with the answer. */
const SAID_MAX = 2000;

/** The person's words for `said`: well formed, cut between characters, never quoted into the message. */
const theirWords = (said: string) => Array.from(said.toWellFormed()).slice(0, SAID_MAX).join("");

/** Why nothing (or no schedule) was made, for the agent; their words ride in `said` beside it. */
const notMade = (asked: NotAccepted, what: "assistant" | "schedules"): MakeOutcome => {
  const none = what === "assistant" ? "nothing was made" : "no schedule was made";
  switch (asked.answer) {
    case "replaced":
      return {
        made: false,
        message: `The person wrote to you instead of answering, so ${none} and the card is closed. What they wrote is in \`said\`. If they want it changed, propose it again with their changes; otherwise answer them.`,
        said: theirWords(asked.said),
      };
    case "declined":
      return {
        made: false,
        message: `The person chose Not now, so ${none}. Carry on with the conversation, and don't propose it again unless they ask.`,
      };
    case "expired":
      return {
        made: false,
        message: `No answer came within an hour, so ${none}. Propose it again only if they ask.`,
      };
    case "stopped":
      return {
        made: false,
        message: `The conversation stopped before the person answered, so ${none}.`,
      };
  }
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

/** Runs `use` holding the conversation's one waiting proposal, given back on every way out. */
const holdingTheConversation = <A, E, R>(threadId: string, use: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    claim(threadId),
    () => use,
    () => Effect.sync(() => waiting.delete(threadId)),
  );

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
 * again on acting. `runId` is the run asking: its cards close when it ends.
 */
export const makeFromProposal = Effect.fn("AssistantMaker.makeFromProposal")(function* (input: {
  readonly threadId: string;
  readonly runId?: string | null;
  readonly proposal: MakeAssistantInput;
  readonly ask: Ask;
  readonly timeZone?: string;
}) {
  if (!isDefaultConversation(input.threadId)) return yield* invalid(NOT_HERE);
  const normalized = normalizeProposal(input.proposal);
  if ("refused" in normalized) return yield* invalid(normalized.refused);
  const ask: Ask = (request) => input.ask({ ...request, runId: input.runId ?? null });
  return yield* holdingTheConversation(
    input.threadId,
    propose(input.threadId, normalized.ok, ask, input.timeZone ?? localTimeZone()),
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
  for (const { check } of proposal.schedules) {
    if (!check) continue;
    if (check.reads?.some((read) => read.patch !== undefined) && proposal.patchy === "off")
      return yield* invalid("This schedule needs Patchy read access.");
    const inaccessible = check.reads?.find(
      ({ server }) => server !== undefined && !proposal.mcpServers.includes(server),
    );
    if (inaccessible)
      return yield* invalid(`This schedule needs access to ${inaccessible.server}.`);
    if (check.question && !check.reads?.length)
      return yield* invalid("A Watchman question needs an approved read.");
    yield* runScript({ code: check.code, cursor: null, due: false, now: "" }).pipe(
      Effect.mapError((error) => invalid(error.message)),
    );
  }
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
  if (asked.answer !== "accepted") return notMade(asked, "assistant");
  const made = asked.value;
  const listed = `${made.name} is made and listed under Assistants.`;
  if (proposal.schedules.length === 0) {
    return { made: true, message: `${listed} It runs only when asked.` } satisfies MakeOutcome;
  }
  // Create already committed. A second-card preparation failure must never suggest creating
  // the assistant a second time.
  const scheduled = yield* askForSchedules(threadId, made, proposal.schedules, ask, timeZone).pipe(
    Effect.catch((error) =>
      Effect.succeed({ made: false, message: `No schedules were made. ${error.message}` }),
    ),
  );
  return { ...scheduled, made: true, message: `${listed} ${scheduled.message}` };
});

/**
 * An assistant asks the person for schedules of its own, from its conversation `threadId`: the
 * schedules card, made only on Allow.
 */
export const proposeSchedules = Effect.fn("AssistantMaker.proposeSchedules")(function* (input: {
  readonly threadId: string;
  readonly runId?: string | null;
  readonly schedules: NonNullable<MakeAssistantInput["schedules"]>;
  readonly replace?: string;
  readonly ask: Ask;
  readonly timeZone?: string;
}) {
  const own = assistantForThread(input.threadId);
  if (own === undefined || own.threadId !== input.threadId) return yield* invalid(SCHEDULES_HERE);
  const normalized = normalizeSchedules(input.schedules);
  if ("refused" in normalized) return yield* invalid(normalized.refused);
  if (normalized.ok.length === 0) {
    return yield* invalid("Give at least one schedule: when it runs and what one run does.");
  }
  const assistant = yield* (yield* Assistants.Assistants).get(own.id);
  let previous: AssistantSchedule | undefined;
  if (input.replace !== undefined) {
    const { schedules } = yield* (yield* AssistantSchedules.AssistantSchedules).list(own.id);
    previous = schedules.find((schedule) => schedule.id === input.replace);
    if (previous?.revision === undefined || normalized.ok.length !== 1) {
      return yield* invalid("Replace one of your own schedules with one new schedule.");
    }
  }
  const now = DateTime.toEpochMillis(yield* DateTime.now);
  const passed = normalized.ok.findIndex(
    (schedule) => schedule.when.type === "once" && Date.parse(schedule.when.runAt) <= now,
  );
  if (passed !== -1) {
    return yield* invalid(`Schedule ${passed + 1}'s time has passed. Pick a time in the future.`);
  }
  const ask: Ask = (request) => input.ask({ ...request, runId: input.runId ?? null });
  return yield* holdingTheConversation(
    input.threadId,
    askForSchedules(
      input.threadId,
      assistant,
      normalized.ok,
      ask,
      input.timeZone ?? localTimeZone(),
      previous,
    ),
  );
});

/**
 * Schedules for `assistant`, on a card of their own with the first runs as they are now, made only
 * on Allow; what became of them, for the agent.
 */
const askForSchedules = Effect.fn("AssistantMaker.askForSchedules")(function* (
  threadId: string,
  assistant: Pick<Assistant, "id" | "name">,
  schedules: ReadonlyArray<ProposedSchedule>,
  ask: Ask,
  timeZone: string,
  previous?: AssistantSchedule,
) {
  const service = yield* AssistantSchedules.AssistantSchedules;
  const approved = yield* Effect.forEach(schedules, (schedule) =>
    schedule.check
      ? service
          .prepareCheck(assistant.id, schedule.check)
          .pipe(Effect.map((check) => ({ ...schedule, check })))
      : Effect.succeed(schedule),
  );
  const firstRuns = yield* firstRunsOf(approved);
  const gone = firstRuns.indexOf(null);
  if (gone !== -1) {
    return {
      made: false,
      message: `Schedule ${gone + 1} has no time ahead to run at any more, so none was made; the person can add one on its page.`,
    } satisfies MakeOutcome;
  }
  const shown = firstRuns.filter((run) => run !== null);
  return yield* ask({
    threadId,
    card: schedulesCard(assistant.name, approved, shown, previous?.title),
    onCreate: Effect.as(createSchedules(assistant, approved, shown, timeZone, previous), [
      undefined,
      { assistantId: assistant.id },
    ] as const),
  }).pipe(
    Effect.map((asked): MakeOutcome =>
      asked.answer === "accepted"
        ? {
            made: true,
            message: shown
              .map((run, index) =>
                schedules[index]!.when.type === "interval"
                  ? `Schedule ${index + 1}: ${describeWhen(schedules[index]!.when)} starting from Allow.`
                  : `Schedule ${index + 1} (${describeWhen(schedules[index]!.when)}) first runs ${describeMoment(run, timeZone)}.`,
              )
              .join(" "),
          }
        : notMade(asked, "schedules"),
    ),
    Effect.catch((error) =>
      Effect.succeed({
        made: false,
        message: `The schedules weren't made: ${error.message}`,
      } satisfies MakeOutcome),
    ),
  );
});

/**
 * The schedules the card showed, each first running when it said: made paused and switched on only
 * once all exist. If any part fails, the schedules made so far are removed; the assistant stays.
 */
const createSchedules = Effect.fn("AssistantMaker.createSchedules")(function* (
  made: Pick<Assistant, "id">,
  schedules: ReadonlyArray<ProposedSchedule>,
  shown: ReadonlyArray<number>,
  timeZone: string,
  previous?: AssistantSchedule,
) {
  const service = yield* AssistantSchedules.AssistantSchedules;
  const now = yield* firstRunsOf(schedules);
  const moved = now.findIndex(
    (run, index) =>
      run === null || (schedules[index]?.when.type !== "interval" && run !== shown[index]),
  );
  if (moved !== -1) {
    return yield* invalid(
      `Schedule ${moved + 1} would first run at another time than the card showed, so none was made. Ask for it again.`,
    );
  }
  if (previous) {
    const next = schedules[0];
    if (!next || previous.revision === undefined)
      return yield* invalid("Review the schedule again.");
    yield* service.replace(
      made.id,
      {
        id: previous.id,
        ifRevision: previous.revision,
        when: next.when,
        instruction: next.instruction,
        title: next.title,
      },
      next.check,
    );
    return;
  }
  const created: Array<AssistantSchedule> = [];
  yield* Effect.gen(function* () {
    for (const schedule of schedules) {
      created.push(
        yield* service.create({
          assistantId: made.id,
          when: schedule.when,
          ...(schedule.check ? { check: schedule.check } : {}),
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
            return resumed.nextRunAt !== null &&
              (schedule.when.type === "interval" || Date.parse(resumed.nextRunAt) === expected)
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
