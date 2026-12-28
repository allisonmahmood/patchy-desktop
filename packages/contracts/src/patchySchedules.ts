// Patchy prototype: the wire contract for an assistant's schedules. A schedule is a time trigger on an
// assistant: once, a time of day on chosen days, or an interval with a check. Each run is a quiet session that is the assistant,
// on the schedule's own run thread (a base thread no listing shows as a conversation), and ends by
// reporting. The server keeps schedules, runs and cards in `assistants.sqlite` (apps/server/src/patchy).
import * as Rpc from "effect/rpc/Rpc";
import * as Schema from "effect/Schema";

import { McpServerName } from "./agentTools.ts";
import { EnvironmentAuthorizationError } from "./auth.ts";
import { RunId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { AssistantId, PatchyAssistantError } from "./patchyAssistants.ts";

export const PATCHY_SCHEDULE_WS_METHODS = {
  listAssistantSchedules: "patchy.listAssistantSchedules",
  createAssistantSchedule: "patchy.createAssistantSchedule",
  updateAssistantSchedule: "patchy.updateAssistantSchedule",
  pauseAssistantSchedule: "patchy.pauseAssistantSchedule",
  resumeAssistantSchedule: "patchy.resumeAssistantSchedule",
  deleteAssistantSchedule: "patchy.deleteAssistantSchedule",
  runAssistantScheduleNow: "patchy.runAssistantScheduleNow",
  listAssistantRuns: "patchy.listAssistantRuns",
  cancelAssistantRun: "patchy.cancelAssistantRun",
  listAssistantCards: "patchy.listAssistantCards",
  acknowledgeAssistantCard: "patchy.acknowledgeAssistantCard",
  getAssistantCardReplyContext: "patchy.getAssistantCardReplyContext",
  getAssistantRunSteps: "patchy.getAssistantRunSteps",
  listRunThreads: "patchy.listRunThreads",
  patchySubscribeActivity: "patchy.subscribeActivity",
} as const;

const Uuid = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);
export const AssistantScheduleId = Uuid;
export const AssistantRunId = Uuid;

/** Local time on the server, as HH:MM; days 0 (Sunday) to 6, every day when left out or empty. */
export const AssistantScheduleDaily = Schema.Struct({
  type: Schema.Literal("fixed_time"),
  timeOfDay: TrimmedNonEmptyString.check(Schema.isPattern(/^([01]?\d|2[0-3]):([0-5]\d)$/)),
  weekdays: Schema.optional(
    Schema.Array(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }))),
  ),
});

const INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

const daysInMonth = (year: number, month: number) =>
  month === 2
    ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
      ? 29
      : 28
    : month === 4 || month === 6 || month === 9 || month === 11
      ? 30
      : 31;

/**
 * Whether `value` names a real instant: a date on the calendar, a time, and an offset a zone can have
 * (at most 14:00 either way).
 */
export function isInstant(value: string): boolean {
  const match = INSTANT.exec(value);
  if (match === null) return false;
  const part = (group: number) => Number(match[group] ?? 0);
  const month = part(2);
  const day = part(3);
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= daysInMonth(part(1), month) &&
    part(4) <= 23 &&
    part(5) <= 59 &&
    part(6) <= 59 &&
    part(8) <= 59 &&
    (part(7) < 14 || (part(7) === 14 && part(8) === 0))
  );
}

/** An instant: an ISO date and time that exists, with its offset (or `Z`). */
const Instant = TrimmedNonEmptyString.check(
  Schema.makeFilter((value: string) =>
    isInstant(value) ? true : "An instant: a real date and time, with its offset.",
  ),
);

/**
 * An ISO date and time with an offset, in the future when saved. As stored and listed it is read back
 * as written, so a time saved before the calendar check (29 February of a common year) still reads.
 */
export const AssistantScheduleOnce = Schema.Struct({
  type: Schema.Literal("once"),
  runAt: TrimmedNonEmptyString.check(Schema.isPattern(INSTANT)),
});

/** A check can repeat until a final check at an exact instant, even between two ticks. */
export const AssistantCheckInterval = Schema.Struct({
  type: Schema.Literal("interval"),
  everyMs: Schema.Int.check(
    Schema.isBetween({ minimum: 60_000, maximum: 86_400_000 }),
    Schema.makeFilter((ms) => ms % 60_000 === 0 || "Use whole minutes."),
  ),
  until: Schema.optionalKey(Instant),
});

const Visible = TrimmedNonEmptyString.check(
  Schema.isMaxLength(200),
  Schema.makeFilter(
    (s) =>
      (!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Co}\u2800]/u.test(s) &&
        s.isWellFormed()) ||
      "Use one visible line.",
  ),
);
export const AssistantCheckRead = Schema.Struct({
  patch: Schema.optionalKey(Visible),
  server: Schema.optionalKey(McpServerName),
  tool: Visible,
}).check(
  Schema.makeFilter(
    ({ patch, server }) =>
      (patch !== undefined) !== (server !== undefined) || "Specify either a patch or a server.",
  ),
);
export const AssistantCheck = Schema.Struct({
  condition: Visible.annotate({ description: "When to wake, in one sentence for the person." }),
  reads: Schema.optionalKey(
    Schema.Array(AssistantCheckRead).check(Schema.isMaxLength(6)).annotate({
      description:
        "Declare each read as {server, tool} from list_schedule_tools or {patch, tool} with a stable patch id from find_patches. Only these reads are allowed.",
    }),
  ),
  question: Schema.optionalKey(
    Visible.annotate({
      description: "Optional fixed yes/no question for Watchman. Omit for a code-only check.",
    }),
  ),
  code: TrimmedNonEmptyString.check(
    Schema.isMaxLength(8000),
    Schema.makeFilter(
      (s) =>
        (!/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\p{Co}\u2800]/u.test(
          s.replaceAll(/[\r\n\t]/g, ""),
        ) &&
          !/[^\S\r\n\t ]/u.test(s) &&
          s.isWellFormed()) ||
        "Use visible JavaScript.",
    ),
  ).annotate({
    description:
      "Async JavaScript body. await tools.read({server, tool, args}) returns structured content, parsed JSON or text. For Patchy use const { result } = await tools.read_patch({patch, tool, args}). Await one read at a time. Request narrow results. Check expected fields and throw on unexpected data. Reported errors and partial reads hold the check. await watchman(evidence) answers question with 'yes', 'no' or 'unclear'. Return wake(data?) to run instruction with optional JSON, or return nothing. now is ISO UTC, due is true on final check. cursor starts null, checkpoint(string) saves it after success. No imports, shell, files, network or writes. At most 6 reads, 1 model check and 8 KB of wake data. Reads are repeated to verify freshness. Unchanged reads reuse the last answer, so handle time in code. The same observation wakes an interval once.",
  }),
});
export type AssistantCheck = typeof AssistantCheck.Type;

/** Bound on the server before Allow. No credentials, account tokens or source material. */
export const ApprovedAssistantCheck = Schema.Struct({
  ...AssistantCheck.fields,
  /** Only the name and origin leave the host. The keys pin the sign-in and tool contracts. */
  connections: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        server: McpServerName,
        origin: Schema.String,
        binding: Schema.optionalKey(Schema.String),
        tools: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      }),
    ),
  ),
  account: Schema.optionalKey(
    Schema.Struct({
      instanceUrl: Schema.String,
      person: Schema.String,
      company: Schema.String,
      binding: Schema.String,
    }),
  ),
  model: Schema.optionalKey(ModelSelection),
  /** The approved provider instance and account, without its credentials. */
  destination: Schema.optionalKey(Schema.String),
  /** Backend reported by the isolated CLI at approval. Older approvals lack this field. */
  apiProvider: Schema.optionalKey(TrimmedNonEmptyString),
  routeKey: Schema.optionalKey(Schema.String),
});
export type ApprovedAssistantCheck = typeof ApprovedAssistantCheck.Type;

export const AssistantCheckStatus = Schema.Struct({
  checkedAt: Schema.String,
  lastSuccessAt: Schema.NullOr(Schema.String),
  outcome: Schema.Literals(["quiet", "wake", "held"]),
  reason: Schema.String,
  modelCalls: Schema.Int,
  checks: Schema.Int,
});
export type AssistantCheckStatus = typeof AssistantCheckStatus.Type;

export const AssistantScheduleWhen = Schema.Union([
  AssistantScheduleDaily,
  AssistantScheduleOnce,
  AssistantCheckInterval,
]);
export type AssistantScheduleWhen = typeof AssistantScheduleWhen.Type;

/** When a create or an update sets: a once schedule's time must be a real instant. */
const AssistantScheduleWhenInput = Schema.Union([
  AssistantCheckInterval,
  AssistantScheduleDaily,
  Schema.Struct({ type: Schema.Literal("once"), runAt: Instant }),
]);

/**
 * How long a run may take from its start, waiting on an approval or a question included, before it
 * gives up. A run keeps the limit it started with.
 */
export const AssistantRunTimeoutMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: 5, maximum: 720 }),
);
export const DEFAULT_RUN_TIMEOUT_MINUTES = 60;

const SkillSlug = TrimmedNonEmptyString.check(
  Schema.isMaxLength(80),
  Schema.isPattern(/^[^/\\]+$/),
);
const Instruction = TrimmedNonEmptyString.check(Schema.isMaxLength(4000));
const Title = TrimmedNonEmptyString.check(Schema.isMaxLength(80));

/**
 * Occurrences that passed without a run because Patchy wasn't running then, coalesced since the
 * last run that started. The client words it; it never says why Patchy wasn't running.
 */
export const AssistantMissedRuns = Schema.Struct({
  /** The run record holding them (`status: "missed"`). */
  runId: AssistantRunId,
  firstAt: Schema.String,
  lastAt: Schema.String,
  count: Schema.Int,
});
export type AssistantMissedRuns = typeof AssistantMissedRuns.Type;

/**
 * Going: `running`, `waiting` (on an approval or a question), `stopping` (until the agent has).
 * Ended: `quiet` (nothing for the person), `attention` (something to read), `unreported`, `failed`,
 * `timed_out`, `cancelled` (by the person); `missed` holds occurrences that never ran.
 */
export const AssistantRunStatus = Schema.Literals([
  "running",
  "waiting",
  "stopping",
  "quiet",
  "attention",
  "unreported",
  "failed",
  "timed_out",
  "cancelled",
  "missed",
]);
export type AssistantRunStatus = typeof AssistantRunStatus.Type;

export const AssistantRun = Schema.Struct({
  id: AssistantRunId,
  scheduleId: AssistantScheduleId,
  assistantId: AssistantId,
  scheduleTitle: Schema.String,
  runThreadId: ThreadId,
  /** The base's run on that thread, which holds every run of the schedule; null for missed ones. */
  baseRunId: Schema.NullOr(RunId),
  /** `missed` for a record of missed occurrences. */
  trigger: Schema.Literals(["scheduled", "manual", "missed"]),
  status: AssistantRunStatus,
  /** When it started; for missed occurrences, the first of them. */
  startedAt: Schema.String,
  /** Since when it has waited on an approval or a question; null otherwise. */
  waitingSince: Schema.NullOr(Schema.String),
  /** Set while a usage limit has it stopped: when it carries on by itself. It is still `running`. */
  resumeAt: Schema.optionalKey(Schema.String),
  finishedAt: Schema.NullOr(Schema.String),
  /** What the run reported, in its own words. */
  summary: Schema.NullOr(Schema.String),
  /** Why it failed or gave up, in a few plain words. */
  error: Schema.NullOr(Schema.String),
  /** The time limit it started with, in minutes; null for missed ones. */
  timeLimitMinutes: Schema.NullOr(Schema.Int),
  /** Missed occurrences only: how many, and the last. */
  missedCount: Schema.NullOr(Schema.Int),
  missedLastAt: Schema.NullOr(Schema.String),
});
export type AssistantRun = typeof AssistantRun.Type;

export const AssistantSchedule = Schema.Struct({
  id: AssistantScheduleId,
  revision: Schema.optionalKey(Schema.Int),
  assistantId: AssistantId,
  title: Schema.String,
  when: AssistantScheduleWhen,
  check: Schema.optionalKey(ApprovedAssistantCheck),
  lastCheck: Schema.optionalKey(AssistantCheckStatus),
  /** The skill a run does (its folder under skills/); null when it follows `instruction`. */
  skill: Schema.NullOr(Schema.String),
  instruction: Schema.NullOr(Schema.String),
  timeoutMinutes: Schema.Int,
  enabled: Schema.Boolean,
  /** `done`: a once schedule whose time has come and gone. */
  state: Schema.Literals(["scheduled", "paused", "done"]),
  nextRunAt: Schema.NullOr(Schema.String),
  /** Where its runs happen. Open it read-only; never list it as a conversation. */
  runThreadId: Schema.NullOr(ThreadId),
  createdAt: Schema.String,
  missed: Schema.NullOr(AssistantMissedRuns),
  /**
   * Its newest run, going or ended (never a missed record, nor a check that couldn't start and has
   * worked since); null before it first runs. Absent from servers before it, which a client reads
   * as unknown.
   */
  lastRun: Schema.optionalKey(Schema.NullOr(AssistantRun)),
  /** Why its run thread or trigger couldn't be repaired, in a few plain words; null when fine. */
  problem: Schema.NullOr(Schema.String),
});
export type AssistantSchedule = typeof AssistantSchedule.Type;

export const AssistantScheduleList = Schema.Struct({
  schedules: Schema.Array(AssistantSchedule),
  /** The zone `timeOfDay` is read in. */
  timeZone: Schema.String,
});
export type AssistantScheduleList = typeof AssistantScheduleList.Type;

export const AssistantScheduleRef = Schema.Struct({ id: AssistantScheduleId });

/** Without an assistant, every assistant's schedules. */
export const ListAssistantSchedulesInput = Schema.Struct({
  assistantId: Schema.optionalKey(AssistantId),
});
export type ListAssistantSchedulesInput = typeof ListAssistantSchedulesInput.Type;

/**
 * Run now, as the person saw the schedule: refused (`invalid`) unless its newest run, in our
 * history and the base's, is still `ifLastRun`, or its open missed record is still exactly
 * `ifMissed` (the same record, its first and last occurrence and count) with no run of the schedule
 * after it, so a stale card can't start a run.
 */
export const RunAssistantScheduleNowInput = Schema.Struct({
  id: AssistantScheduleId,
  ifLastRun: Schema.optionalKey(AssistantRunId),
  ifMissed: Schema.optionalKey(
    Schema.Struct({ ...AssistantMissedRuns.fields, firstAt: Instant, lastAt: Instant }),
  ),
});
export type RunAssistantScheduleNowInput = typeof RunAssistantScheduleNowInput.Type;

/** Exactly one of `skill` and `instruction`. The title defaults to the skill's name or the instruction. */
export const CreateAssistantScheduleInput = Schema.Struct({
  assistantId: AssistantId,
  when: AssistantScheduleWhenInput,
  check: Schema.optionalKey(ApprovedAssistantCheck),
  title: Schema.optionalKey(Title),
  skill: Schema.optionalKey(SkillSlug),
  instruction: Schema.optionalKey(Instruction),
  timeoutMinutes: Schema.optionalKey(AssistantRunTimeoutMinutes),
  /** False makes it paused. */
  enabled: Schema.optionalKey(Schema.Boolean),
});
export type CreateAssistantScheduleInput = typeof CreateAssistantScheduleInput.Type;

/** Fields left out keep their value; a skill replaces the instruction and the other way round. */
export const UpdateAssistantScheduleInput = Schema.Struct({
  id: AssistantScheduleId,
  ifRevision: Schema.optionalKey(Schema.Int),
  when: Schema.optionalKey(AssistantScheduleWhenInput),
  title: Schema.optionalKey(Title),
  skill: Schema.optionalKey(SkillSlug),
  instruction: Schema.optionalKey(Instruction),
  timeoutMinutes: Schema.optionalKey(AssistantRunTimeoutMinutes),
});
export type UpdateAssistantScheduleInput = typeof UpdateAssistantScheduleInput.Type;

/**
 * Newest first. Without an assistant, every assistant's; `active` keeps only runs still going, every
 * one of them; `since` (an instant) keeps runs that started or ended then or later, every one.
 */
export const ListAssistantRunsInput = Schema.Struct({
  assistantId: Schema.optionalKey(AssistantId),
  scheduleId: Schema.optionalKey(AssistantScheduleId),
  active: Schema.optionalKey(Schema.Boolean),
  since: Schema.optionalKey(Instant),
  /** Default 10, or every run with `active` or `since`. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))),
});
export type ListAssistantRunsInput = typeof ListAssistantRunsInput.Type;

export const AssistantRunList = Schema.Struct({
  runs: Schema.Array(AssistantRun),
  /** Each schedule's missed occurrences since its last run, whatever `limit` cut. */
  missed: Schema.Array(
    Schema.Struct({ scheduleId: AssistantScheduleId, ...AssistantMissedRuns.fields }),
  ),
});
export type AssistantRunList = typeof AssistantRunList.Type;

export const AssistantRunRef = Schema.Struct({ id: AssistantRunId });

/**
 * A run the person should see, for the assistant's conversation: one that reported something to
 * read, failed, gave up or ended without reporting. Its id is its run's.
 */
export const AssistantCard = Schema.Struct({
  id: AssistantRunId,
  assistantId: AssistantId,
  scheduleId: AssistantScheduleId,
  scheduleTitle: Schema.String,
  /** Open read-only, at `baseRunId` when there is one. */
  runThreadId: ThreadId,
  baseRunId: Schema.NullOr(RunId),
  kind: Schema.Literals(["attention", "failed", "timed_out", "unreported"]),
  summary: Schema.NullOr(Schema.String),
  error: Schema.NullOr(Schema.String),
  ranAt: Schema.String,
  finishedAt: Schema.String,
  acknowledgedAt: Schema.NullOr(Schema.String),
});
export type AssistantCard = typeof AssistantCard.Type;

/** Newest first; acknowledged ones only when asked. */
export const ListAssistantCardsInput = Schema.Struct({
  assistantId: AssistantId,
  includeAcknowledged: Schema.optionalKey(Schema.Boolean),
});
export type ListAssistantCardsInput = typeof ListAssistantCardsInput.Type;

export const AssistantCardList = Schema.Struct({ cards: Schema.Array(AssistantCard) });
export type AssistantCardList = typeof AssistantCardList.Type;

/** What a reply to a card starts with, so every client words it the same. */
export const AssistantCardReplyContext = Schema.Struct({ text: Schema.String });
export type AssistantCardReplyContext = typeof AssistantCardReplyContext.Type;

/**
 * A reply to a card rides on the one message that replies: the composer adds a context record of
 * this kind whose payload is `CardReplyAsk`. The server swaps it for the run's report (what the agent
 * gets) with a reference at the message's start (a chip with the card's title), and marks the card
 * replied once the message is accepted.
 */
export const ASSISTANT_CARD_REPLY_KIND = "patchy-run";
export const CardReplyAsk = Schema.Struct({ cardId: AssistantRunId });
export type CardReplyAsk = typeof CardReplyAsk.Type;

/**
 * What a run did, read only, in order: what it said, each thing it did (a tool, a command, a file),
 * what it asked the person, and what went wrong. Its prompt, its thinking and the base's own
 * bookkeeping are left out.
 */
export const AssistantRunStep = Schema.Struct({
  kind: Schema.Literals(["said", "did", "asked", "error"]),
  text: Schema.String,
  failed: Schema.Boolean,
});
export type AssistantRunStep = typeof AssistantRunStep.Type;

export const AssistantRunSteps = Schema.Struct({ steps: Schema.Array(AssistantRunStep) });
export type AssistantRunSteps = typeof AssistantRunSteps.Type;

export const RunThreadList = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      assistantId: AssistantId,
      scheduleId: AssistantScheduleId,
    }),
  ),
});
export type RunThreadList = typeof RunThreadList.Type;

const errors = Schema.Union([PatchyAssistantError, EnvironmentAuthorizationError]);
const M = PATCHY_SCHEDULE_WS_METHODS;

export const PATCHY_SCHEDULE_RPCS = [
  Rpc.make(M.listAssistantSchedules, {
    payload: ListAssistantSchedulesInput,
    success: AssistantScheduleList,
    error: errors,
  }),
  Rpc.make(M.createAssistantSchedule, {
    payload: CreateAssistantScheduleInput,
    success: AssistantSchedule,
    error: errors,
  }),
  Rpc.make(M.updateAssistantSchedule, {
    payload: UpdateAssistantScheduleInput,
    success: AssistantSchedule,
    error: errors,
  }),
  Rpc.make(M.pauseAssistantSchedule, {
    payload: AssistantScheduleRef,
    success: AssistantSchedule,
    error: errors,
  }),
  Rpc.make(M.resumeAssistantSchedule, {
    payload: AssistantScheduleRef,
    success: AssistantSchedule,
    error: errors,
  }),
  Rpc.make(M.deleteAssistantSchedule, {
    payload: AssistantScheduleRef,
    success: Schema.Struct({}),
    error: errors,
  }),
  Rpc.make(M.runAssistantScheduleNow, {
    payload: RunAssistantScheduleNowInput,
    success: AssistantSchedule,
    error: errors,
  }),
  Rpc.make(M.listAssistantRuns, {
    payload: ListAssistantRunsInput,
    success: AssistantRunList,
    error: errors,
  }),
  Rpc.make(M.cancelAssistantRun, {
    payload: AssistantRunRef,
    success: AssistantRun,
    error: errors,
  }),
  Rpc.make(M.listAssistantCards, {
    payload: ListAssistantCardsInput,
    success: AssistantCardList,
    error: errors,
  }),
  Rpc.make(M.acknowledgeAssistantCard, {
    payload: AssistantRunRef,
    success: AssistantCard,
    error: errors,
  }),
  Rpc.make(M.getAssistantCardReplyContext, {
    payload: AssistantRunRef,
    success: AssistantCardReplyContext,
    error: errors,
  }),
  Rpc.make(M.getAssistantRunSteps, {
    payload: AssistantRunRef,
    success: AssistantRunSteps,
    error: errors,
  }),
  Rpc.make(M.listRunThreads, { payload: Schema.Struct({}), success: RunThreadList, error: errors }),
  /**
   * A number that moves whenever a schedule, a run or a card changes, now and then on each change;
   * a client asks again then, never on a timer.
   */
  Rpc.make(M.patchySubscribeActivity, {
    payload: Schema.Struct({}),
    success: Schema.Number,
    error: errors,
    stream: true,
  }),
] as const;
