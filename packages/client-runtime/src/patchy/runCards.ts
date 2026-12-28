// oxlint-disable effecttsgo/global-date -- words times in the person's own locale and clock.
// Patchy prototype: what scheduled runs put in their assistant's conversation. A run worth the
// person's time (a report, a failure, a timeout, no report) is a card, one waiting on them a card
// they answer; anything else is only logged. Each sits before the first message sent after it. The
// default assistant's proposals (a new assistant, its schedules) are cards of the same rows.
import type {
  AssistantCard,
  AssistantProposal,
  AssistantRun,
  AssistantSchedule,
} from "@patchy-desktop/contracts/patchy";

export type RunItem =
  | { readonly kind: "card"; readonly at: string; readonly card: AssistantCard }
  | { readonly kind: "waiting"; readonly at: string; readonly run: AssistantRun }
  | { readonly kind: "proposal"; readonly at: string; readonly proposal: AssistantProposal };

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
  ].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * The card a composer's reply goes with: the one it was armed with, while it can still take a reply.
 * A check that works takes its failed card away (`cards` no longer lists it), but not from under a
 * reply being written, unless its schedule went too. None until `cards` is read (null).
 */
export function replyCard(
  armed: AssistantCard | undefined,
  cards: ReadonlyArray<AssistantCard> | null,
  schedules: ReadonlyArray<Pick<AssistantSchedule, "id">>,
): AssistantCard | null {
  if (armed === undefined || cards === null) return null;
  const recovered =
    armed.kind === "failed" &&
    armed.baseRunId === null &&
    schedules.some((schedule) => schedule.id === armed.scheduleId);
  const card = cards.find((entry) => entry.id === armed.id) ?? (recovered ? armed : null);
  return card?.acknowledgedAt === null ? card : null;
}

/** A run item's key: the same run keeps it from waiting to its card. */
export const runItemId = (item: RunItem) =>
  item.kind === "proposal"
    ? `patchy-proposal:${item.proposal.id}`
    : `patchy-run:${item.kind === "card" ? item.card.id : item.run.id}`;

/** A conversation's proposal cards as items, oldest first. */
export const proposalItems = (
  proposals: ReadonlyArray<AssistantProposal>,
): ReadonlyArray<RunItem> =>
  proposals.map((proposal) => ({ kind: "proposal", at: proposal.createdAt, proposal }));

/**
 * `rows` with each item's row placed before the first row `sentAt` names that was sent after it
 * happened (the person's messages, for a run), or at the end. The rows' own order is kept.
 */
export function placeRunItems<Row, Item extends { readonly at: string }>(
  rows: ReadonlyArray<Row>,
  items: ReadonlyArray<Item>,
  personSentAt: (row: Row) => string | null,
  toRow: (item: Item) => Row,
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
