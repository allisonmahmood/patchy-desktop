// Patchy prototype: the rules of an assistant's scheduled runs that need no service: what a run is
// told, the prompt its trigger sends, how a base run's status maps to how our run went, which
// occurrences were missed, and what a reply to a card starts with. AssistantSchedules.ts applies them.
import type {
  AssistantCard,
  AssistantRunStatus,
  AssistantScheduleWhen,
  OrchestrationV2RunStatus,
} from "@patchy-desktop/contracts";
import * as DateTime from "effect/DateTime";

import { nextScheduledRunAt } from "../scheduledTasks/Schedule.ts";
import { SKILL_FILE, SKILLS_DIR } from "./AssistantContext.ts";

/** What a run does: a skill from the assistant's folder, or the person's own instruction. */
export interface RunJob {
  readonly title: string;
  readonly skill: string | null;
  readonly instruction: string | null;
  readonly timeoutMinutes: number;
}

// Text can't close the block it sits in.
const neutralised = (text: string) => text.replaceAll(/<\/(scheduled-run)\b/gi, "<⁠/$1");

const skillPath = (skill: string) => `${SKILLS_DIR}/${skill}/${SKILL_FILE}`;

/**
 * What a run thread's sessions are told beside the assistant's own context: this is a scheduled
 * run, what it is for, end with `report`, and stay quiet when there is nothing worth the person's time.
 */
export function renderRunInstructions(job: RunJob): string {
  return [
    "<scheduled-run>",
    `This session is not your conversation with the person. It is a scheduled run of "${neutralised(job.title)}", which Patchy started on its own. The person isn't watching, and nothing you write here reaches them unless you report it.`,
    job.skill !== null
      ? `What it is for: the job in ${skillPath(neutralised(job.skill))}. Read that file first and follow it.`
      : `What it is for, in the person's words: ${neutralised(job.instruction ?? "")}`,
    `Do the job with the tools you have. Don't ask the person anything or wait for an approval unless you can't go on without it: the run gives up after ${job.timeoutMinutes} minutes.`,
    "End by calling the `report` tool once, with a short summary and whether the person needs to see it:",
    "- needsAttention true when something is worth their time: a result they asked for, a problem, a decision only they can make. The summary is shown to them in your conversation, so write it for them in a few plain sentences.",
    "- needsAttention false when nothing is. Stay quiet: the summary is only logged.",
    "Then stop.",
    "</scheduled-run>",
  ].join("\n");
}

/** The message each occurrence sends to the run thread. */
export function renderRunPrompt(job: RunJob): string {
  const what = job.skill !== null ? `Do the job in ${skillPath(job.skill)}.` : job.instruction;
  return `${what}\n\nWhen you're done, call report.`;
}

/** A title for a schedule the person didn't name: the skill's name, or the instruction's first line. */
export function defaultTitle(job: {
  readonly skillName: string | null;
  readonly instruction: string | null;
}): string {
  const text = job.skillName ?? job.instruction?.split("\n")[0]?.trim() ?? "Scheduled run";
  const points = Array.from(text);
  return points.length <= 80 ? text : `${points.slice(0, 79).join("")}…`;
}

const ACTIVE = new Set<OrchestrationV2RunStatus>(["preparing", "queued", "starting", "running"]);

/**
 * How a base run's status moves our run: still going, waiting on the person, or ended. A completed
 * run's outcome depends on its report, which the caller adds; an interruption nobody here asked for
 * (a restart, a stop from elsewhere) counts as a failure, so the person hears of it.
 */
export function runMove(
  status: OrchestrationV2RunStatus,
):
  | { readonly kind: "going" }
  | { readonly kind: "waiting" }
  | { readonly kind: "completed" }
  | { readonly kind: "ended"; readonly status: AssistantRunStatus; readonly error: string } {
  if (ACTIVE.has(status)) return { kind: "going" };
  if (status === "waiting") return { kind: "waiting" };
  if (status === "completed") return { kind: "completed" };
  if (status === "failed") return { kind: "ended", status: "failed", error: "The run failed." };
  return { kind: "ended", status: "failed", error: "It was stopped before it finished." };
}

/** The outcomes the person should see, as a card in the assistant's conversation. */
export const CARD_STATUSES = new Set<AssistantRunStatus>([
  "attention",
  "failed",
  "timed_out",
  "unreported",
]);

const MAX_OCCURRENCES = 1000;

// The base keeps one next run per task. A dispatch moves it on (with `lastRunAt` at or after the old
// one); waking past a fixed-time occurrence's grace skips it to the next future one with no run.
/**
 * Occurrences the base passed over with no run: those from `expectedAt` up to the new `nextRunAt`,
 * and not after `now`. Returns the next run to expect, and the misses.
 */
export function missedSince(input: {
  readonly when: AssistantScheduleWhen;
  readonly expectedAt: string | null;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly now: DateTime.DateTime;
}): {
  readonly expectedAt: string | null;
  readonly missed: {
    readonly firstAt: string;
    readonly lastAt: string;
    readonly count: number;
  } | null;
} {
  const settled = { expectedAt: input.nextRunAt, missed: null };
  if (input.when.type !== "fixed_time" || input.expectedAt === null || input.nextRunAt === null) {
    return settled;
  }
  const expected = Date.parse(input.expectedAt);
  const next = Date.parse(input.nextRunAt);
  if (!(next > expected)) return settled;
  if (input.lastRunAt !== null && Date.parse(input.lastRunAt) >= expected) return settled;
  const until = Math.min(next - 1, DateTime.toEpochMillis(input.now));
  const zone = DateTime.zoneMakeLocal();
  const missed: Array<number> = [];
  let from: DateTime.DateTime = DateTime.makeZonedUnsafe(expected - 1, { timeZone: zone });
  while (missed.length < MAX_OCCURRENCES) {
    const occurrence = nextScheduledRunAt(input.when, from);
    if (occurrence === null || DateTime.toEpochMillis(occurrence) > until) break;
    missed.push(DateTime.toEpochMillis(occurrence));
    from = occurrence;
  }
  if (missed.length === 0) return settled;
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  return {
    expectedAt: input.nextRunAt,
    missed: { firstAt: iso(missed[0]!), lastAt: iso(missed.at(-1)!), count: missed.length },
  };
}

/** A moment as people read it, in the server's zone: "Sunday 29 November 2026 at 09:00 (Europe/London)". */
export function readableTime(iso: string, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone,
      weekday: "long",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(DateTime.toDate(DateTime.makeUnsafe(iso)))
      .map((part) => [part.type, part.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year} at ${parts.hour}:${parts.minute} (${timeZone})`;
}

/**
 * What a reply to a card starts with, before the person's own words: which run, when, and what it
 * said. Every client prepends the same text.
 */
export function renderCardReplyContext(
  card: Pick<
    AssistantCard,
    "kind" | "scheduleTitle" | "ranAt" | "summary" | "error" | "runThreadId"
  >,
  timeZone: string,
): string {
  const said =
    card.kind === "attention"
      ? `It reported: ${card.summary ?? "(no summary)"}`
      : card.kind === "unreported"
        ? "It ended without reporting."
        : `${card.kind === "timed_out" ? "It gave up" : "It failed"}: ${card.error ?? "no reason given."}${card.summary === null ? "" : ` Before that it reported: ${card.summary}`}`;
  return `[The person is replying to a card from your scheduled run "${card.scheduleTitle}" on ${readableTime(card.ranAt, timeZone)}. ${said} The whole run is thread ${card.runThreadId}.]`;
}
