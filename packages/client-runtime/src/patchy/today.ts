// oxlint-disable effecttsgo/global-date -- words times in the person's own locale and clock.
// Patchy prototype: what Today shows, as plain functions over the server's records, so the rules
// read in one place: what waits on the person, what This morning folds, how missed runs read, and
// when the day turns.
import { mSource as m, msg } from "gt-i18n";
import type { EnvironmentThreadShell } from "../state/models.ts";
import type {
  PendingThreadRequests,
  ThreadPendingApproval,
  ThreadPendingUserInput,
  ThreadUserInputQuestion,
} from "../state/threadRequests.ts";
import type { AssistantRun, AssistantSchedule } from "@patchy-desktop/contracts/patchy";

/**
 * How dates and times are written; the person's own locale and zone unless a test fixes them, and
 * 12- or 24-hour as the app's timestamp setting says (undefined: as the locale writes it).
 */
export interface Clock {
  readonly locale?: string | undefined;
  readonly timeZone?: string | undefined;
  readonly hour12?: boolean | undefined;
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

/**
 * Whether an approval shows what it approves: an agent can publish a request before its detail, and
 * until that arrives a card would offer Approve under a bare "Command approval".
 */
export const approvalShown = (approval: Pick<ThreadPendingApproval, "detail" | "options">) =>
  approval.detail !== undefined || approval.options !== undefined;

/** The request's own id. */
export const answerableId = (answerable: Answerable) =>
  answerable.kind === "approval" ? answerable.approval.requestId : answerable.input.requestId;

/**
 * Exactly what a card shows of its request, as one string, with the request's id (an answer goes to
 * that id): a change the person would see is another card, and one they wouldn't see isn't, so a
 * card never remounts under their cursor for nothing.
 */
export function answerableKey(answerable: Answerable): string {
  if (answerable.kind === "approval") {
    // Everything the conversation's row and the buttons draw; a feedback flag draws nothing here.
    return JSON.stringify(["approval", { ...answerable.approval, supportsFeedback: undefined }]);
  }
  const { input } = answerable;
  const asked = input.questions[0];
  const choices = oneClickQuestion(input)?.options.map((option) => [
    option.label,
    shownDescription(option),
  ]);
  return JSON.stringify([
    "question",
    input.requestId,
    input.createdAt,
    asked?.header,
    asked?.question,
    choices ?? null,
  ]);
}

/**
 * The list to show: the previous one while every thread waits on exactly the same request, so
 * nothing redraws for nothing, else the newest, so a click always answers the request as it is now,
 * even when nothing the card shows changed (its key, what it shows, keeps it mounted).
 */
export function keepWaiting<T extends { readonly shell: object; readonly waiting: Answerable }>(
  previous: ReadonlyArray<T>,
  next: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const same =
    previous.length === next.length &&
    previous.every(
      (entry, index) =>
        entry.shell === next[index]!.shell &&
        JSON.stringify(entry.waiting) === JSON.stringify(next[index]!.waiting),
    );
  return same ? previous : next;
}

/**
 * Whether a check that couldn't start has worked since: history, no longer a warning. A failed job
 * (it has a base run) never recovers this way.
 */
export const checkRecovered = (
  run: Pick<AssistantRun, "baseRunId" | "status" | "startedAt">,
  check: AssistantSchedule["lastCheck"],
) =>
  run.status === "failed" &&
  run.baseRunId === null &&
  check?.lastSuccessAt != null &&
  Date.parse(check.lastSuccessAt) >= Date.parse(run.startedAt);

/**
 * Schedules that wait on the person: their newest run failed or gave up. One stops waiting once the
 * schedule runs again (Run again), whatever that run does.
 */
export function failedSchedules<S extends AssistantSchedule>(
  schedules: ReadonlyArray<S>,
): ReadonlyArray<S & { readonly lastRun: AssistantRun }> {
  return schedules
    .flatMap((schedule) => {
      // Absent (an older server) is unknown: never counted as failed.
      const last = schedule.lastRun ?? null;
      // Servers before the grace period still list a recovered check as the newest run.
      if (last !== null && checkRecovered(last, schedule.lastCheck)) return [];
      return last !== null && (last.status === "failed" || last.status === "timed_out")
        ? [{ ...schedule, lastRun: last }]
        : [];
    })
    .sort((a, b) => byFinishedDesc(a.lastRun, b.lastRun));
}

/**
 * What This morning folds from runs that ended since `since` (the start of today): reports worth
 * reading, and runs with nothing to say. Failures wait under Needs you instead; runs still going and
 * runs the person cancelled aren't shown.
 */
export function morningRuns<R extends AssistantRun>(
  runs: ReadonlyArray<R>,
  since: Date,
): { readonly reports: ReadonlyArray<R>; readonly quiet: ReadonlyArray<R> } {
  const ended = runs
    .filter((run) => run.finishedAt !== null && Date.parse(run.finishedAt) >= since.getTime())
    .sort(byFinishedDesc);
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

/** Weekday then day ("Thu 26"), whichever order the locale would put them in. */
function shortDay(iso: string, clock: Clock): string {
  const zone = clock.timeZone === undefined ? {} : { timeZone: clock.timeZone };
  const date = new Date(iso);
  const weekday = date.toLocaleDateString(clock.locale, { weekday: "short", ...zone });
  return `${weekday} ${date.toLocaleDateString(clock.locale, { day: "numeric", ...zone })}`;
}

/** When a run stopped by a usage limit carries on: "Resumes at 1:00 PM", with its day if later. */
export function resumesText(resumeAt: string, now: Date, clock: Clock = {}): string {
  const time = timeOfDay(resumeAt, clock);
  const day = shortDay(resumeAt, clock);
  return day === shortDay(now.toISOString(), clock)
    ? m(msg`Resumes at ${{ time }}`)
    : m(msg`Resumes ${{ day }} at ${{ time }}`);
}

/**
 * Missed occurrences in a few words: "Missed Thu 26", "Missed Thu 26 and Fri 27", "Missed 3 times
 * since Thu 26". It never says why: the server only knows Patchy wasn't running then.
 */
export function missedText(
  missed: { readonly firstAt: string; readonly lastAt: string; readonly count: number },
  clock: Clock = {},
): string {
  const day = (iso: string) => shortDay(iso, clock);
  if (missed.count <= 1) return m(msg`Missed ${{ first: day(missed.firstAt) }}`);
  if (missed.count === 2)
    return m(msg`Missed ${{ first: day(missed.firstAt) }} and ${{ last: day(missed.lastAt) }}`);
  return m(msg`Missed ${{ count: missed.count }} times since ${{ first: day(missed.firstAt) }}`);
}

/** A time of day, as the person's clock writes it. */
export function timeOfDay(iso: string, clock: Clock = {}): string {
  return new Date(iso).toLocaleTimeString(clock.locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(clock.timeZone === undefined ? {} : { timeZone: clock.timeZone }),
    ...(clock.hour12 === undefined ? {} : { hour12: clock.hour12 }),
  });
}

/**
 * The one line for a schedule's missed occurrences: "Missed Thu 26 and Fri 27 while Patchy wasn't
 * running". True whether Patchy was closed or the computer slept with it open; never claims the
 * computer was off.
 */
export function missedLine(
  missed: { readonly firstAt: string; readonly lastAt: string; readonly count: number },
  clock: Clock = {},
): string {
  return m(msg`${{ missed: missedText(missed, clock) }} while Patchy wasn't running`);
}

/**
 * The question Today answers in place: one live question picked from options, with nothing about
 * them the card doesn't show (no preview, no answer already begun). A written answer also being
 * allowed doesn't count: Open is on the card. Anything else opens its conversation.
 */
export function oneClickQuestion(input: ThreadPendingUserInput): ThreadUserInputQuestion | null {
  const [question, ...rest] = input.questions;
  if (question === undefined || rest.length > 0) return null;
  if (input.responseCapability !== "live" || input.responseMode === "message") return null;
  if (question.multiSelect || question.options.length === 0) return null;
  if (question.initialAnswer !== undefined) return null;
  if (question.options.some((option) => option.preview)) return null;
  return question;
}

/** A choice's description as the conversation shows it: none when it only repeats the label. */
export const shownDescription = (option: {
  readonly label: string;
  readonly description: string;
}) => (option.description && option.description !== option.label ? option.description : null);

const byFinishedDesc = (a: AssistantRun, b: AssistantRun) =>
  (b.finishedAt ?? b.startedAt).localeCompare(a.finishedAt ?? a.startedAt);
