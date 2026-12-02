// Patchy prototype: how an assistant's profile words its schedules and runs, and how a line the
// person adds lands in its MEMORY.md, as plain functions.
import type { AssistantRun, AssistantScheduleWhen } from "@patchy-desktop/contracts";

import { type Clock, missedText } from "./patchyToday.logic";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

/** "Every day at 8:30", "Weekdays at 8:30", "Mon and Thu at 17:00", "Once, Thu 3 Dec at 9:00". */
export function scheduleWhen(when: AssistantScheduleWhen, clock: Clock = {}): string {
  if (when.type === "once") {
    const at = new Date(when.runAt);
    const zone = clock.timeZone === undefined ? {} : { timeZone: clock.timeZone };
    const day = at.toLocaleDateString(clock.locale, {
      weekday: "short",
      day: "numeric",
      month: "short",
      ...zone,
    });
    const time = at.toLocaleTimeString(clock.locale, {
      hour: "numeric",
      minute: "2-digit",
      ...zone,
    });
    return `Once, ${day} at ${time}`;
  }
  const time = when.timeOfDay.replace(/^0(?=\d:)/, "");
  const days = [...new Set(when.weekdays ?? [])].toSorted();
  if (days.length === 0 || days.length === 7) return `Every day at ${time}`;
  if (days.join() === "1,2,3,4,5") return `Weekdays at ${time}`;
  if (days.join() === "0,6") return `Weekends at ${time}`;
  const names = days.map((day) => WEEKDAYS[day]!);
  const list =
    names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  return `${list} at ${time}`;
}

/** A run's outcome in a few words, for the profile's list of recent runs. */
export function runResult(run: AssistantRun, clock: Clock = {}): string {
  switch (run.status) {
    case "running":
      return "Running";
    case "waiting":
      return "Waiting for you";
    case "stopping":
      return "Stopping";
    case "quiet":
      return "Nothing to say";
    case "attention":
      return run.summary?.split("\n")[0]?.trim() || "Reported something";
    case "unreported":
      return "Finished without a report";
    case "failed":
      return run.error ?? "Failed";
    case "timed_out":
      return run.timeLimitMinutes === null
        ? "Gave up"
        : `Stopped after ${run.timeLimitMinutes} minutes`;
    case "cancelled":
      return "Cancelled";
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
 * Editing IDENTITY.md or MEMORY.md: a draft saves against the hash it was read with, so a file that
 * moved on refuses it; the person then sees the newer text and keeps theirs or takes the new one,
 * never a silent rebase. An add saves against the hash shown, and never overlaps an edit.
 */
export type FileEditor =
  | { readonly mode: "view" }
  | { readonly mode: "edit"; readonly draft: string; readonly baseHash: string }
  | { readonly mode: "conflict"; readonly draft: string; readonly baseHash: string }
  | { readonly mode: "adding"; readonly baseHash: string };

export type FileEditorEvent =
  | { readonly type: "open"; readonly content: string; readonly hash: string }
  | { readonly type: "type"; readonly draft: string }
  | { readonly type: "refused" }
  | { readonly type: "saved" }
  | { readonly type: "keepMine"; readonly theirHash: string }
  | { readonly type: "takeTheirs" }
  | { readonly type: "cancel" }
  | { readonly type: "add"; readonly hash: string }
  | { readonly type: "added" };

export const FILE_VIEW: FileEditor = { mode: "view" };

export function fileEditor(state: FileEditor, event: FileEditorEvent): FileEditor {
  switch (event.type) {
    case "open":
      return state.mode === "view"
        ? { mode: "edit", draft: event.content, baseHash: event.hash }
        : state;
    case "type":
      return state.mode === "edit" || state.mode === "conflict"
        ? { ...state, draft: event.draft }
        : state;
    case "refused":
      // An add that was refused leaves nothing to keep: the newer file is shown, the line stays typed.
      return state.mode === "edit" ? { ...state, mode: "conflict" } : FILE_VIEW;
    case "keepMine":
      // Saved next against the newer text the person was shown, never a hash fetched later.
      return state.mode === "conflict"
        ? { mode: "edit", draft: state.draft, baseHash: event.theirHash }
        : state;
    case "add":
      return state.mode === "view" ? { mode: "adding", baseHash: event.hash } : state;
    case "saved":
    case "takeTheirs":
    case "cancel":
    case "added":
      return FILE_VIEW;
  }
}

/** The hash a save sends: the draft's own, or the add's; none while nothing is being saved. */
export const saveHash = (state: FileEditor) => (state.mode === "view" ? null : state.baseHash);
