// oxlint-disable effecttsgo/global-date -- a wall clock's days and times, read with Intl.
// Patchy prototype: the profile's schedule form as plain functions: a draft from a schedule (or a new
// one), and the `when` a draft saves as. Times are the computer's own wall clock, in the zone the
// server reads them in (`AssistantScheduleList.timeZone`, the same computer): a repeating schedule
// keeps its time of day through clock changes, and a once schedule is one instant.
import type { AssistantSchedule, AssistantScheduleWhen } from "@patchy-desktop/contracts/patchy";
import { isInstant } from "@patchy-desktop/contracts/patchy";

export type ScheduleRepeat = "days" | "once" | "interval";

export interface ScheduleDraft {
  /** A skill's slug, or null for an instruction the person writes. */
  readonly skill: string | null;
  readonly instruction: string;
  readonly repeat: ScheduleRepeat;
  /** 0 (Sunday) to 6; at least one when it repeats. */
  readonly days: ReadonlyArray<number>;
  /** HH:MM on the computer's clock, as a time field gives it. */
  readonly time: string;
  /** YYYY-MM-DD, the day a once schedule runs. */
  readonly date: string;
  /** Only a checked schedule can repeat every few minutes. Preserve an exact cutoff on unrelated edits. */
  readonly minutes?: string;
  readonly shownMinutes?: number;
  readonly until?: string;
  /** The wall time first shown for an existing one-off. */
  readonly shownOnce?: { readonly date: string; readonly time: string };
}

const WEEKDAYS = [1, 2, 3, 4, 5] as const;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6] as const;
const DEFAULT_TIME = "09:00";
const INSTRUCTION_MAX_CHARS = 4000;
const TITLE_MAX_CHARS = 80;

/** The date, time and weekday `at` shows on a clock in `timeZone`. */
function wallClock(
  at: Date,
  timeZone: string,
): { readonly date: string; readonly time: string; readonly weekday: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    })
      .formatToParts(at)
      .map((part) => [part.type, part.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? ""),
  };
}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * The instant a clock in `timeZone` shows `date` at `time`: the earlier one when clocks go back and
 * the time comes twice, and null when clocks go forward past it, or for a date the calendar lacks.
 */
export function localInstant(date: string, time: string, timeZone: string): Date | null {
  const day = DATE.exec(date);
  const clock = TIME.exec(time);
  if (day === null || clock === null) return null;
  const asUtc = Date.UTC(
    Number(day[1]),
    Number(day[2]) - 1,
    Number(day[3]),
    Number(clock[1]),
    Number(clock[2]),
  );
  // Every offset the zone has within a day of it; each gives a candidate the clock must show back.
  const offsets = new Set(
    [-86_400_000, 0, 86_400_000].map((shift) => offsetAt(new Date(asUtc + shift), timeZone)),
  );
  const shown = [...offsets]
    .map((offset) => new Date(asUtc - offset))
    .filter((candidate) => {
      const back = wallClock(candidate, timeZone);
      return back.date === date && back.time === time;
    })
    .sort((a, b) => a.getTime() - b.getTime());
  return shown[0] ?? null;
}

/** How far `timeZone`'s clock is ahead of UTC at `at`, in milliseconds. */
function offsetAt(at: Date, timeZone: string): number {
  const { date, time } = wallClock(at, timeZone);
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = time.split(":").map(Number);
  const wall = Date.UTC(year!, month! - 1, day!, hour!, minute!);
  return wall - Math.floor(at.getTime() / 60_000) * 60_000;
}

const addDays = (date: string, days: number) => {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year!, month! - 1, day! + days)).toISOString().slice(0, 10);
};

/**
 * A new schedule: weekdays at 9:00, running the first skill when it has one. Switched to once, it
 * runs today at that time, or tomorrow once that time has passed today.
 */
export function newScheduleDraft(now: Date, timeZone: string, skill: string | null): ScheduleDraft {
  return {
    skill,
    instruction: "",
    repeat: "days",
    days: WEEKDAYS,
    time: DEFAULT_TIME,
    date: onceDate(now, DEFAULT_TIME, timeZone),
  };
}

/** The day a once schedule at `time` would run next: today if still ahead, else tomorrow. */
function onceDate(now: Date, time: string, timeZone: string): string {
  const today = wallClock(now, timeZone).date;
  const at = localInstant(today, time, timeZone);
  return at !== null && at.getTime() > now.getTime() ? today : addDays(today, 1);
}

/** A schedule as the form shows it for editing, in the zone its times are read in. */
export function draftOf(
  schedule: Pick<AssistantSchedule, "when" | "skill" | "instruction">,
  now: Date,
  timeZone: string,
): ScheduleDraft {
  const what = { skill: schedule.skill, instruction: schedule.instruction ?? "" };
  const { when } = schedule;
  if (when.type === "interval") {
    const end = when.until ? wallClock(new Date(when.until), timeZone) : null;
    return {
      ...what,
      repeat: "interval",
      minutes: String(when.everyMs / 60_000),
      shownMinutes: when.everyMs / 60_000,
      days: WEEKDAYS,
      date: end?.date ?? "",
      time: end?.time ?? "",
      ...(when.until && end ? { until: when.until, shownOnce: end } : {}),
    };
  }
  if (when.type === "fixed_time") {
    const days =
      when.weekdays === undefined || when.weekdays.length === 0 ? EVERY_DAY : when.weekdays;
    const time = when.timeOfDay.padStart(5, "0");
    return {
      ...what,
      repeat: "days",
      days: [...new Set(days)].sort(),
      time,
      date: onceDate(now, time, timeZone),
    };
  }
  // A time stored before the calendar check is shown as written.
  const shown = isInstant(when.runAt)
    ? wallClock(new Date(when.runAt), timeZone)
    : { date: when.runAt.slice(0, 10), time: when.runAt.slice(11, 16) };
  return {
    ...what,
    repeat: "once",
    days: WEEKDAYS,
    time: shown.time,
    date: shown.date,
    shownOnce: shown,
  };
}

export type DraftResult =
  | {
      readonly ok: true;
      /** Null: a once schedule whose day and time weren't changed keeps its stored instant. */
      readonly when: AssistantScheduleWhen | null;
      readonly skill: string | null;
      readonly instruction: string | null;
    }
  | { readonly ok: false; readonly problem: string };

/**
 * What a draft saves as, or the one thing to fix first. A repeating schedule is its time of day and
 * its days (none listed for every day); a once schedule is the instant the computer's clock shows
 * then, which must exist and be ahead.
 */
export function savedDraft(draft: ScheduleDraft, now: Date, timeZone: string): DraftResult {
  const instruction = draft.instruction.trim();
  if (draft.skill === null && instruction === "") {
    return { ok: false, problem: "Say what it should do." };
  }
  if (draft.skill === null && instruction.length > INSTRUCTION_MAX_CHARS) {
    return { ok: false, problem: "That's too long. Keep it under 4,000 characters." };
  }
  const what = {
    skill: draft.skill,
    instruction: draft.skill === null ? instruction : null,
  };
  if (draft.repeat === "interval") {
    const minutes = Number(draft.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440)
      return { ok: false, problem: "Use 1 to 1,440 whole minutes." };
    const when = { type: "interval", everyMs: minutes * 60_000 } as const;
    if (!draft.date && !draft.time) return { ok: true, ...what, when };
    const unchanged = draft.shownOnce?.date === draft.date && draft.shownOnce.time === draft.time;
    if (unchanged && draft.until && minutes === draft.shownMinutes)
      return { ok: true, ...what, when: null };
    const until =
      unchanged && draft.until
        ? draft.until
        : localInstant(draft.date, draft.time, timeZone)?.toISOString();
    if (!until || Date.parse(until) <= now.getTime())
      return { ok: false, problem: "Choose an end date and time in the future." };
    return { ok: true, ...what, when: { ...when, until } };
  }
  if (!TIME.test(draft.time)) return { ok: false, problem: "Pick a time." };
  if (draft.repeat === "days") {
    const days = [...new Set(draft.days)].filter((day) => day >= 0 && day <= 6).sort();
    if (days.length === 0) return { ok: false, problem: "Pick at least one day." };
    return {
      ok: true,
      ...what,
      when: {
        type: "fixed_time",
        timeOfDay: draft.time,
        ...(days.length === 7 ? {} : { weekdays: days }),
      },
    };
  }
  // Read back from the fields, the stored instant could move (its seconds, a repeated hour).
  if (draft.shownOnce?.date === draft.date && draft.shownOnce.time === draft.time) {
    return { ok: true, ...what, when: null };
  }
  if (!DATE.test(draft.date)) return { ok: false, problem: "Pick a day." };
  const at = localInstant(draft.date, draft.time, timeZone);
  if (at === null) {
    return { ok: false, problem: "The clocks change then, so that time doesn't happen that day." };
  }
  if (at.getTime() <= now.getTime()) return { ok: false, problem: "That time has passed." };
  return { ok: true, ...what, when: { type: "once", runAt: at.toISOString() } };
}

/** A schedule's name: its skill's, or its instruction's first line, as the server would give it. */
export function scheduleTitle(
  saved: { readonly skill: string | null; readonly instruction: string | null },
  skills: ReadonlyArray<{ readonly slug: string; readonly name: string }>,
): string {
  const name =
    saved.skill === null
      ? (saved.instruction?.split("\n")[0]?.trim() ?? "")
      : (skills.find((skill) => skill.slug === saved.skill)?.name ?? saved.skill);
  const points = Array.from(name.trim() || "Scheduled run");
  return points.length <= TITLE_MAX_CHARS
    ? points.join("")
    : `${points.slice(0, TITLE_MAX_CHARS - 1).join("")}…`;
}
