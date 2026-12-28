import type { AssistantCard, AssistantRun } from "@patchy-desktop/contracts/patchy";
import { describe, expect, it } from "vite-plus/test";

import { givesUpAt, placeRunItems, replyCard, runItemId, runItems } from "./runCards.ts";

const run = (id: string, fields: Partial<AssistantRun>): AssistantRun =>
  ({
    id,
    scheduleId: "schedule-a",
    assistantId: "assistant-a",
    scheduleTitle: "Morning check",
    runThreadId: "thread-run",
    baseRunId: null,
    trigger: "scheduled",
    status: "running",
    startedAt: "2026-12-07T08:30:00Z",
    waitingSince: null,
    finishedAt: null,
    summary: null,
    error: null,
    timeLimitMinutes: 60,
    missedCount: null,
    missedLastAt: null,
    ...fields,
  }) as AssistantRun;

const card = (id: string, finishedAt: string): AssistantCard =>
  ({
    id,
    assistantId: "assistant-a",
    scheduleId: "schedule-a",
    scheduleTitle: "Morning check",
    runThreadId: "thread-run",
    baseRunId: null,
    kind: "attention",
    summary: "Two deals need you.",
    error: null,
    ranAt: finishedAt,
    finishedAt,
    acknowledgedAt: null,
  }) as AssistantCard;

describe("what a run puts in the conversation", () => {
  it("is a card, or a run waiting on the person; anything else is only logged", () => {
    const items = runItems(
      [card("found", "2026-12-07T08:32:00Z")],
      [
        run("working", { status: "running" }),
        run("waiting", { status: "waiting", waitingSince: "2026-12-07T08:31:00Z" }),
        run("stopping", { status: "stopping" }),
      ],
    );
    expect(items.map(runItemId)).toEqual(["patchy-run:waiting", "patchy-run:found"]);
  });

  it("is the finished card when a run is read as waiting and as ended at once", () => {
    const items = runItems(
      [card("asked", "2026-12-07T08:40:00Z")],
      [run("asked", { status: "waiting", waitingSince: "2026-12-07T08:31:00Z" })],
    );
    expect(items.map((item) => item.kind)).toEqual(["card"]);
  });

  it("sits before the first message the person sent after it, or at the end", () => {
    type Row = { readonly id: string; readonly sent: string | null };
    const rows: ReadonlyArray<Row> = [
      { id: "you-1", sent: "2026-12-07T08:00:00Z" },
      { id: "answer-1", sent: null },
      { id: "you-2", sent: "2026-12-07T09:00:00Z" },
      { id: "answer-2", sent: null },
    ];
    const items = runItems(
      [card("early", "2026-12-07T08:32:00Z"), card("late", "2026-12-07T09:30:00Z")],
      [],
    );
    const placed = placeRunItems(
      rows,
      items,
      (row) => row.sent,
      (item) => ({ id: runItemId(item), sent: null }),
    );
    expect(placed.map((row) => row.id)).toEqual([
      "you-1",
      "answer-1",
      "patchy-run:early",
      "you-2",
      "answer-2",
      "patchy-run:late",
    ]);
  });

  it("says a waiting run gives up at its limit from when it started, waiting included", () => {
    expect(givesUpAt(run("waiting", { status: "waiting", timeLimitMinutes: 5 }))).toBe(
      "2026-12-07T08:35:00.000Z",
    );
  });
});

describe("the card a reply goes with", () => {
  const report = card("report", "2026-12-07T08:31:00Z");
  const check = { ...report, id: "check", kind: "failed" } as AssistantCard;
  const schedules = [{ id: "schedule-a" }];
  const replied = (one: AssistantCard) => ({ ...one, acknowledgedAt: "2026-12-07T08:40:00Z" });

  it("is the armed one until it is replied to", () => {
    expect(replyCard(undefined, [report], schedules)).toBeNull();
    expect(replyCard(report, [check, report], schedules)).toBe(report);
    expect(replyCard(report, [replied(report)], schedules)).toBeNull();
    expect(replyCard(check, [replied(check)], schedules)).toBeNull();
  });

  it("stays when a check works again and its card goes, but not when the schedule goes", () => {
    expect(replyCard(check, [], schedules)).toBe(check);
    expect(replyCard(check, [], [])).toBeNull();
    // Only a failed check's card goes by itself; any other was deleted.
    expect(replyCard(report, [], schedules)).toBeNull();
    // Not read yet: it may already have been replied to.
    expect(replyCard(check, null, schedules)).toBeNull();
  });
});
