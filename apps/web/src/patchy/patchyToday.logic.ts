// Patchy prototype: what Today shows, as plain functions over the server's records, so the rules
// read in one place: what waits on the person, what This morning folds, and how missed runs read.
import type { AssistantRun } from "@patchy-desktop/contracts";
import type {
  ThreadPendingUserInput,
  ThreadUserInputQuestion,
} from "@patchy-desktop/client-runtime/state/thread-requests";

/** How dates and times are written; the person's own locale and zone unless a test fixes them. */
export interface Clock {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
}

/**
 * Runs that wait on the person: a schedule whose newest run failed or gave up. It stops waiting
 * once the schedule runs again (Run again), whatever that run does.
 */
export function failedRuns(runs: ReadonlyArray<AssistantRun>): ReadonlyArray<AssistantRun> {
  const newest = new Map<string, AssistantRun>();
  for (const run of runs) {
    if (run.status === "missed") continue;
    const seen = newest.get(run.scheduleId);
    if (seen === undefined || run.startedAt > seen.startedAt) newest.set(run.scheduleId, run);
  }
  return [...newest.values()]
    .filter((run) => run.status === "failed" || run.status === "timed_out")
    .toSorted(byFinishedDesc);
}

/**
 * What This morning folds from runs that ended since `since` (the start of today): reports worth
 * reading, and runs with nothing to say. Failures wait under Needs you instead; runs still going and
 * runs the person cancelled aren't shown.
 */
export function morningRuns(
  runs: ReadonlyArray<AssistantRun>,
  since: Date,
): { readonly reports: ReadonlyArray<AssistantRun>; readonly quiet: ReadonlyArray<AssistantRun> } {
  const ended = runs
    .filter((run) => run.finishedAt !== null && Date.parse(run.finishedAt) >= since.getTime())
    .toSorted(byFinishedDesc);
  return {
    reports: ended.filter((run) => run.status === "attention" || run.status === "unreported"),
    quiet: ended.filter((run) => run.status === "quiet"),
  };
}

/** The start of the day `now` is in, in the person's zone. */
export function startOfDay(now: Date): Date {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  return start;
}

/**
 * Missed occurrences in a few words: "Missed Thu 26", "Missed Thu 26 and Fri 27", "Missed 3 times
 * since Thu 26". It never says why: the server only knows Patchy wasn't running then.
 */
export function missedText(
  missed: { readonly firstAt: string; readonly lastAt: string; readonly count: number },
  clock: Clock = {},
): string {
  const zone = clock.timeZone === undefined ? {} : { timeZone: clock.timeZone };
  // Weekday then day ("Thu 26"), whichever order the locale would put them in.
  const day = (iso: string) => {
    const date = new Date(iso);
    const weekday = date.toLocaleDateString(clock.locale, { weekday: "short", ...zone });
    return `${weekday} ${date.toLocaleDateString(clock.locale, { day: "numeric", ...zone })}`;
  };
  if (missed.count <= 1) return `Missed ${day(missed.firstAt)}`;
  if (missed.count === 2) return `Missed ${day(missed.firstAt)} and ${day(missed.lastAt)}`;
  return `Missed ${missed.count} times since ${day(missed.firstAt)}`;
}

/** A time of day, as the person's clock writes it. */
export function timeOfDay(iso: string, clock: Clock = {}): string {
  return new Date(iso).toLocaleTimeString(clock.locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(clock.timeZone === undefined ? {} : { timeZone: clock.timeZone }),
  });
}

/**
 * The question Today can answer in place: a single question picked from its options, which the
 * agent is still waiting on. Anything else (several questions, several picks, text, attachments, an
 * answer by message) opens its conversation instead.
 */
export function oneClickQuestion(input: ThreadPendingUserInput): ThreadUserInputQuestion | null {
  const [question, ...rest] = input.questions;
  if (question === undefined || rest.length > 0) return null;
  if (input.responseCapability !== "live" || input.responseMode === "message") return null;
  if (question.multiSelect || question.options.length === 0) return null;
  return question;
}

const byFinishedDesc = (a: AssistantRun, b: AssistantRun) =>
  (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt);
