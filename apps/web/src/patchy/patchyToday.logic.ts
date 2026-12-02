// Patchy prototype: what Today shows, as plain functions over the server's records, so the rules
// read in one place: what waits on the person, what This morning folds, how missed runs read, and
// when the day turns.
import type { EnvironmentThreadShell } from "@patchy-desktop/client-runtime/state/models";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
  ThreadUserInputQuestion,
} from "@patchy-desktop/client-runtime/state/thread-requests";
import type { AssistantRun, AssistantSchedule } from "@patchy-desktop/contracts";

/** How dates and times are written; the person's own locale and zone unless a test fixes them. */
export interface Clock {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
}

/**
 * Threads whose details are worth reading for what waits: any request open on them, as their
 * shells say (a waiting run covers requests the shell names no flag for, such as a sign-in).
 */
export function mayWait(
  shell: Pick<
    EnvironmentThreadShell,
    "archivedAt" | "hasPendingApprovals" | "hasPendingUserInput" | "runtime"
  >,
): boolean {
  return (
    shell.archivedAt === null &&
    (shell.hasPendingApprovals || shell.hasPendingUserInput || shell.runtime?.status === "waiting")
  );
}

export type Answerable =
  | { readonly kind: "approval"; readonly approval: ThreadPendingApproval }
  | { readonly kind: "question"; readonly input: ThreadPendingUserInput };

/**
 * What a thread waits on the person for, one at a time as its conversation shows them: its
 * requests as the conversation derives them (`derivePendingThreadRequests`), which leaves out what
 * the person can't answer (a sign-in refresh, a tool the agent runs itself).
 */
export function firstAnswerable(requests: PendingThreadRequests | null): Answerable | null {
  const approval = requests?.approvals[0];
  if (approval !== undefined) return { kind: "approval", approval };
  const input = requests?.userInputs[0];
  return input === undefined ? null : { kind: "question", input };
}

/** The request's own id. */
export const answerableId = (answerable: Answerable) =>
  answerable.kind === "approval" ? answerable.approval.requestId : answerable.input.requestId;

/**
 * Everything a card shows of its request, as one string: a request whose detail or choices changed
 * under the same id is another card, so the person never answers what they no longer see.
 */
export const answerableKey = (answerable: Answerable) => JSON.stringify(answerable);

/** Equal while each thread waits on what its card already shows, so the list keeps its identity. */
export const sameWaiting = (
  a: ReadonlyArray<{ readonly shell: object; readonly key: string }>,
  b: ReadonlyArray<{ readonly shell: object; readonly key: string }>,
) =>
  a.length === b.length &&
  a.every((entry, index) => entry.shell === b[index]!.shell && entry.key === b[index]!.key);

/**
 * Schedules that wait on the person: their newest run failed or gave up. One stops waiting once the
 * schedule runs again (Run again), whatever that run does.
 */
export function failedSchedules(
  schedules: ReadonlyArray<AssistantSchedule>,
): ReadonlyArray<AssistantSchedule & { readonly lastRun: AssistantRun }> {
  return schedules
    .flatMap((schedule) => {
      // Absent (an older server) is unknown: never counted as failed.
      const last = schedule.lastRun ?? null;
      return last !== null && (last.status === "failed" || last.status === "timed_out")
        ? [{ ...schedule, lastRun: last }]
        : [];
    })
    .toSorted((a, b) => byFinishedDesc(a.lastRun, b.lastRun));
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

/**
 * The start of the day `now` is in, in the person's zone, by calendar: midnight, or the first
 * instant of the day where a clock change skips midnight.
 */
export function startOfDay(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

/** When the next calendar day starts after `now`: when Today's date and This morning turn over. */
export function nextMidnight(now: Date): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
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
