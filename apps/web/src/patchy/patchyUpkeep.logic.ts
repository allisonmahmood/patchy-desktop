// Patchy prototype: conversations look after themselves. Where an assistant's conversation started
// fresh and how the line says why (PatchyFreshStart.tsx), how long before it does, and how long a
// finished chat stays in Recent (PatchyDeveloperModeSection.tsx).
import { msg } from "gt-react";
import { m } from "~/i18n/messages";
import type { AssistantReset, OrchestrationV2ThreadShell } from "@patchy-desktop/contracts";

/** A divider in an assistant's conversation, just before the message that started fresh. */
export interface FreshStartItem {
  readonly kind: "fresh";
  readonly at: string;
  readonly messageId: string;
  /** Why, once the server lists the reset (its run reached the agent); null until then. */
  readonly reset: AssistantReset | null;
}

/**
 * `rows` with a divider just before each message that started fresh, and that message with the
 * base's own marker taken off, so the line shows once. Placed after run cards and proposals, so a
 * card from before the fresh start sits above the line, with what the assistant no longer has.
 */
export function withFreshStarts<Row>(
  rows: Array<Row>,
  freshMessageId: (row: Row) => string | null,
  divider: (messageId: string, row: Row) => Row,
  unmark: (row: Row) => Row,
): Array<Row> {
  // Untouched when nothing started fresh, so the base's rows keep their identity.
  if (rows.every((row) => freshMessageId(row) === null)) return rows;
  return rows.flatMap((row) => {
    const messageId = freshMessageId(row);
    return messageId === null ? [row] : [divider(messageId, row), unmark(row)];
  });
}

const plural = (count: number, one: string, unit: string) =>
  count === 1 ? one : `${count} ${unit}s`;

/** A quiet gap in plain words: minutes under an hour, hours under two days, then days. */
export function quietGap(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return plural(minutes, "a minute", "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return plural(hours, "an hour", "hour");
  return `${Math.floor(hours / 24)} days`;
}

/** The divider's line: after a quiet gap, how long it was; asked for, or not yet known, plainly. */
export function freshStartLabel(reset: AssistantReset | null): string {
  if (reset?.reason !== "idle" || reset.idleSince === null) return m(msg("Started fresh"));
  return m(
    msg`Started fresh after ${{ gap: quietGap(Date.parse(reset.at) - Date.parse(reset.idleSince)) }}`,
  );
}

type ConversationShell = Pick<
  OrchestrationV2ThreadShell,
  | "latestRunId"
  | "status"
  | "activityRunStatus"
  | "pendingRuntimeRequest"
  | "pendingBackgroundTasks"
>;

const GOING = new Set(["preparing", "queued", "starting", "running", "waiting"]);

/**
 * Whether the screen offers Start fresh: the conversation has had a turn, and nothing runs or waits
 * on the person (the server's own rule, AssistantFreshStart.ts `conversationBusy`).
 */
export function canStartFresh(thread: ConversationShell): boolean {
  return (
    thread.latestRunId !== null &&
    thread.pendingRuntimeRequest === null &&
    (thread.activityRunStatus ?? null) === null &&
    !GOING.has(thread.status) &&
    (thread.pendingBackgroundTasks?.length ?? 0) === 0
  );
}

export interface Choice<V> {
  readonly value: V;
  readonly label: string;
}

/** A whole number of minutes in the largest unit that divides it: "1 minute", "6 hours", "2 days". */
export function minutesLabel(minutes: number): string {
  if (minutes % 1440 === 0) return plural(minutes / 1440, "1 day", "day");
  if (minutes % 60 === 0) return plural(minutes / 60, "1 hour", "hour");
  return plural(minutes, "1 minute", "minute");
}

/** How long an assistant's conversation sits quiet before it starts fresh, in the server's minutes. */
const IDLE_RESET_CHOICES: ReadonlyArray<Choice<number | null>> = [
  { value: 6 * 60, label: m(msg("6 hours")) },
  { value: 18 * 60, label: m(msg("18 hours")) },
  { value: 2 * 1440, label: m(msg("2 days")) },
  { value: null, label: m(msg("Never")) },
];

/** The choices, with the current one added in its place when it isn't one of them. */
export function idleResetChoices(current: number | null): ReadonlyArray<Choice<number | null>> {
  return withCurrent(IDLE_RESET_CHOICES, current, minutesLabel);
}

/** How long a finished chat stays in Recent, in the base's days (`sidebarAutoSettleAfterDays`). */
const RECENT_WINDOW_CHOICES: ReadonlyArray<Choice<number | null>> = [
  { value: 1, label: m(msg("After a day")) },
  { value: 2, label: m(msg("After two days")) },
  { value: null, label: m(msg("Never")) },
];

/** The choices, with a window set elsewhere (the base's own row) added so the two agree. */
export function recentWindowChoices(current: number | null): ReadonlyArray<Choice<number | null>> {
  return withCurrent(RECENT_WINDOW_CHOICES, current, (days) => `After ${days} days`);
}

function withCurrent(
  choices: ReadonlyArray<Choice<number | null>>,
  current: number | null,
  label: (value: number) => string,
): ReadonlyArray<Choice<number | null>> {
  if (current === null || choices.some((choice) => choice.value === current)) return choices;
  return [
    ...choices.filter((choice) => choice.value !== null && choice.value < current),
    {
      value: current,
      label: label(current),
    },
    ...choices.filter((choice) => choice.value === null || choice.value > current),
  ];
}

/** A choice's value as a toggle's or a select's string, and back. */
export const choiceKey = (value: number | null) => (value === null ? "never" : String(value));
export const choiceFromKey = (
  choices: ReadonlyArray<Choice<number | null>>,
  key: string | undefined,
) => choices.find((choice) => choiceKey(choice.value) === key);
