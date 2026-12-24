// oxlint-disable effecttsgo/global-date -- words times in the person's own locale and clock.
// Patchy prototype: how an assistant's profile words its schedules and runs, and how a line the
// person adds lands in its MEMORY.md, as plain functions.
import { mSource as m, msg } from "gt-i18n";
import {
  type AssistantRun,
  type AssistantScheduleWhen,
  isInstant,
} from "@patchy-desktop/contracts/patchy";

import { type Clock, missedText, resumesText, timeOfDay } from "./today.ts";

export interface PicturePreview {
  readonly src: string | null;
  readonly saved?: string | null;
}

/** A save can finish before the index, then the thumbnail, arrive. A different edit wins. */
export function pendingPicture(
  preview: PicturePreview | null,
  refreshing: boolean,
  current: string | null,
  picture: string | null,
): PicturePreview | null {
  if (!preview || preview.saved === undefined || refreshing) return preview;
  return current === preview.saved && current !== null && picture === null ? preview : null;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** "Every day at 8:30", "Weekdays at 8:30", "Mon and Thu at 17:00", "Once, Thu 3 Dec at 9:00". */
export function scheduleWhen(when: AssistantScheduleWhen, clock: Clock = {}): string {
  if (when.type === "interval") {
    const interval = m(msg`Every ${{ minutes: when.everyMs / 60_000 }} min`);
    if (!when.until) return interval;
    const day = new Date(when.until).toLocaleDateString(clock.locale, {
      day: "numeric",
      month: "short",
      year: "numeric",
      timeZone: clock.timeZone,
    });
    return m(msg`${{ interval }} until ${{ day }} at ${{ time: timeOfDay(when.until, clock) }}`);
  }
  // A time stored before the calendar check (29 February of a common year) is shown as written,
  // never as the day a clock would roll it to.
  if (when.type === "once" && !isInstant(when.runAt)) return m(msg`Once, ${{ time: when.runAt }}`);
  if (when.type === "once") {
    const at = new Date(when.runAt);
    const zone = clock.timeZone === undefined ? {} : { timeZone: clock.timeZone };
    const day = at.toLocaleDateString(clock.locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
      ...zone,
    });
    return m(msg`Once, ${{ day }} at ${{ time: timeOfDay(when.runAt, clock) }}`);
  }
  const time = clockTime(when.timeOfDay, clock);
  const days = [...new Set(when.weekdays ?? [])].sort();
  if (days.length === 0 || days.length === 7) return m(msg`Every day at ${{ time }}`);
  if (days.join() === "1,2,3,4,5") return m(msg`Weekdays at ${{ time }}`);
  if (days.join() === "0,6") return m(msg`Weekends at ${{ time }}`);
  const names = days.map((day) => WEEKDAYS[day]!);
  const list =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${list} at ${time}`;
}

/** A time of day ("HH:MM", the computer's clock) as the app writes times: "8:30", "8:30 AM". */
function clockTime(timeOfDay: string, clock: Clock = {}): string {
  const [hour, minute] = timeOfDay.split(":").map(Number);
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(clock.locale, {
    hour: "numeric",
    minute: "2-digit",
    ...(clock.hour12 === undefined ? {} : { hour12: clock.hour12 }),
  });
}

/** A run's outcome in a few words, for the profile's list of recent runs. */
export function runResult(run: AssistantRun, clock: Clock = {}): string {
  switch (run.status) {
    case "running":
      return run.resumeAt === undefined
        ? m(msg("Running"))
        : resumesText(run.resumeAt, new Date(), clock);
    case "waiting":
      return m(msg("Waiting for you"));
    case "stopping":
      return m(msg("Stopping"));
    case "quiet":
      return m(msg("Nothing to say"));
    case "attention":
      return run.summary?.split("\n")[0]?.trim() || m(msg("Reported something"));
    case "unreported":
      return m(msg("Finished without a report"));
    case "failed":
      return run.error ?? m(msg("Failed"));
    case "timed_out":
      return run.timeLimitMinutes === null
        ? m(msg("Gave up"))
        : m(msg`Stopped after ${{ minutes: run.timeLimitMinutes }} minutes`);
    case "cancelled":
      return m(msg("Cancelled"));
    case "missed":
      return missedText(
        {
          firstAt: run.startedAt,
          lastAt: run.missedLastAt ?? run.startedAt,
          count: run.missedCount ?? 1,
        },
        clock,
      );
  }
}

/** MEMORY.md with one more line to remember, as a list item at its end. */
export function withRemembered(memory: string, line: string): string {
  const kept = memory.replace(/\s+$/, "");
  const item = `- ${line.replace(/\s+/g, " ").trim()}`;
  return kept === "" ? `${item}\n` : `${kept}\n${item}\n`;
}

/**
 * Editing its instructions or memory: a draft saves against the hash it was read with, and while a
 * save or an add is in flight its field is read-only; each response is applied only to the attempt
 * that sent it. A save refused because the file moved on asks: keep the draft or take the new text.
 */
export type FileEditor = { readonly attempt: number } & (
  | { readonly mode: "view" }
  | { readonly mode: "edit"; readonly draft: string; readonly baseHash: string }
  | { readonly mode: "saving"; readonly draft: string; readonly baseHash: string }
  | {
      readonly mode: "conflict";
      readonly draft: string;
      readonly baseHash: string;
      /** When the refusal came back: the choice waits for a read of the file made after it. */
      readonly refusedAt: number;
    }
  | { readonly mode: "adding"; readonly baseHash: string }
);

export type FileEditorEvent =
  | { readonly type: "open"; readonly content: string; readonly hash: string }
  | { readonly type: "type"; readonly draft: string }
  | { readonly type: "save" }
  | { readonly type: "keepMine"; readonly theirHash: string }
  | { readonly type: "add"; readonly hash: string }
  | { readonly type: "saved"; readonly attempt: number }
  | { readonly type: "refused"; readonly attempt: number; readonly at: number }
  | { readonly type: "failed"; readonly attempt: number }
  | { readonly type: "takeTheirs" }
  /** From a conflict whose newer text couldn't be read: back to editing the draft, still unsaved. */
  | { readonly type: "backToDraft" }
  | { readonly type: "cancel" };

export const FILE_VIEW: FileEditor = { mode: "view", attempt: 0 };

export function fileEditor(state: FileEditor, event: FileEditorEvent): FileEditor {
  const { attempt } = state;
  switch (event.type) {
    case "open":
      return state.mode === "view"
        ? { mode: "edit", attempt, draft: event.content, baseHash: event.hash }
        : state;
    case "type":
      // Only a draft that isn't being saved changes: what is in flight is what was sent.
      return state.mode === "edit" || state.mode === "conflict"
        ? { ...state, draft: event.draft }
        : state;
    case "save":
      return state.mode === "edit"
        ? { mode: "saving", attempt: attempt + 1, draft: state.draft, baseHash: state.baseHash }
        : state;
    case "keepMine":
      // Saved against the newer text the person was shown, never a hash fetched later.
      return state.mode === "conflict"
        ? { mode: "saving", attempt: attempt + 1, draft: state.draft, baseHash: event.theirHash }
        : state;
    case "add":
      return state.mode === "view"
        ? { mode: "adding", attempt: attempt + 1, baseHash: event.hash }
        : state;
    case "saved":
      return event.attempt === attempt && (state.mode === "saving" || state.mode === "adding")
        ? { mode: "view", attempt }
        : state;
    case "refused":
      if (event.attempt !== attempt) return state;
      if (state.mode === "saving") {
        return { ...state, mode: "conflict", refusedAt: event.at };
      }
      // A refused add shows the newer file; the line stays typed, to add again on purpose.
      return state.mode === "adding" ? { mode: "view", attempt } : state;
    case "failed":
      if (event.attempt !== attempt) return state;
      if (state.mode === "saving") return { ...state, mode: "edit" };
      return state.mode === "adding" ? { mode: "view", attempt } : state;
    case "takeTheirs":
      return state.mode === "conflict" ? { mode: "view", attempt } : state;
    case "backToDraft":
      return state.mode === "conflict"
        ? { mode: "edit", attempt, draft: state.draft, baseHash: state.baseHash }
        : state;
    case "cancel":
      return state.mode === "edit" ? { mode: "view", attempt } : state;
  }
}

/** Whether the conflict's choice can be shown: the file has been read again since the refusal. */
export const conflictReady = (state: FileEditor, readAt: number) =>
  state.mode === "conflict" && readAt >= state.refusedAt;
