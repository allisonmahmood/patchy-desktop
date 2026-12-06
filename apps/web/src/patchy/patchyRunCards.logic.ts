// Patchy prototype: what scheduled runs put in their assistant's conversation. A run worth the
// person's time (a report, a failure, a timeout, no report) is a card, one waiting on them a card
// they answer; anything else is only logged. Each sits before the first message sent after it.
import type { AssistantCard, AssistantRun } from "@patchy-desktop/contracts";

export type RunItem =
  | { readonly kind: "card"; readonly at: string; readonly card: AssistantCard }
  | { readonly kind: "waiting"; readonly at: string; readonly run: AssistantRun };

/**
 * The conversation's run items, oldest first: every card, and every run waiting on the person. The
 * two lists are read apart, so a run can briefly be in both: its card wins.
 */
export function runItems(
  cards: ReadonlyArray<AssistantCard>,
  activeRuns: ReadonlyArray<AssistantRun>,
): ReadonlyArray<RunItem> {
  const carded = new Set(cards.map((card) => card.id));
  return [
    ...cards.map((card) => ({ kind: "card" as const, at: card.finishedAt, card })),
    ...activeRuns
      .filter((run) => run.status === "waiting" && !carded.has(run.id))
      .map((run) => ({ kind: "waiting" as const, at: run.waitingSince ?? run.startedAt, run })),
  ].toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** A run item's key: the same run keeps it from waiting to its card. */
export const runItemId = (item: RunItem) =>
  `patchy-run:${item.kind === "card" ? item.card.id : item.run.id}`;

/**
 * `rows` with each item's row placed before the first of the person's messages sent after it
 * happened (`personSentAt` names them), or at the end. The rows' own order is kept.
 */
export function placeRunItems<Row>(
  rows: ReadonlyArray<Row>,
  items: ReadonlyArray<RunItem>,
  personSentAt: (row: Row) => string | null,
  toRow: (item: RunItem) => Row,
): Array<Row> {
  const placed: Array<Row> = [];
  let next = 0;
  for (const row of rows) {
    const sent = personSentAt(row);
    if (sent !== null) {
      while (next < items.length && Date.parse(items[next]!.at) < Date.parse(sent)) {
        placed.push(toRow(items[next]!));
        next += 1;
      }
    }
    placed.push(row);
  }
  for (const item of items.slice(next)) placed.push(toRow(item));
  return placed;
}

/** When a run gives up: its time limit runs from its start, waiting included. */
export function givesUpAt(
  run: Pick<AssistantRun, "startedAt" | "timeLimitMinutes">,
): string | null {
  return run.timeLimitMinutes === null
    ? null
    : new Date(Date.parse(run.startedAt) + run.timeLimitMinutes * 60_000).toISOString();
}
