import type { AssistantReset } from "@patchy-desktop/contracts/patchy";
import { describe, expect, it } from "vite-plus/test";

import { placeRunItems } from "@patchy-desktop/client-runtime/patchy/runCards";
import {
  canStartFresh,
  choiceFromKey,
  choiceKey,
  freshStartLabel,
  idleResetChoices,
  recentWindowChoices,
  withFreshStarts,
} from "./patchyUpkeep.logic.ts";

const reset = (fields: Partial<AssistantReset>): AssistantReset => ({
  messageId: "message-b",
  runId: "run-b",
  reason: "idle",
  at: "2026-12-06T09:00:00Z",
  idleSince: "2026-12-04T09:00:00Z",
  ...fields,
});

describe("where the fresh-start line lands", () => {
  type Row = { readonly id: string; readonly at?: string; readonly fresh?: boolean };
  const message = (id: string, at: string, fresh = false): Row => ({ id, at, fresh });

  // As the timeline hook composes them: run cards first, then the lines.
  const place = (rows: Array<Row>, cards: ReadonlyArray<{ id: string; at: string }>) =>
    withFreshStarts(
      placeRunItems(
        rows,
        cards,
        (row) => row.at ?? null,
        (card) => ({ id: card.id }),
      ),
      (row) => (row.fresh === true ? row.id : null),
      (messageId) => ({ id: `line:${messageId}` }),
      (row) => ({ ...row, fresh: false }),
    ).map((row) => row.id);

  it("sits just before the message that started fresh, under a card from the quiet spell", () => {
    expect(
      place(
        [message("a", "2026-12-04T09:00:00Z"), message("b", "2026-12-06T09:00:00Z", true)],
        [{ id: "card", at: "2026-12-05T08:30:00Z" }],
      ),
    ).toEqual(["a", "card", "line:b", "b"]);
  });

  it("marks each fresh message once and leaves a timeline without one as it was", () => {
    const rows = [message("a", "2026-12-04T09:00:00Z"), message("b", "2026-12-06T09:00:00Z")];
    expect(place(rows, [])).toEqual(["a", "b"]);
    const unchanged = withFreshStarts(
      rows,
      () => null,
      () => ({ id: "line" }),
      (row) => row,
    );
    expect(unchanged).toBe(rows);
    const twice = withFreshStarts(
      [message("a", "x", true), message("b", "y", true)],
      (row) => (row.fresh === true ? row.id : null),
      (messageId) => ({ id: `line:${messageId}` }),
      (row) => ({ ...row, fresh: false }),
    );
    expect(twice).toEqual([
      { id: "line:a" },
      { id: "a", at: "x", fresh: false },
      { id: "line:b" },
      { id: "b", at: "y", fresh: false },
    ]);
  });
});

describe("what the line says", () => {
  it("says how long the conversation sat quiet", () => {
    const after = (idleSince: string) => freshStartLabel(reset({ idleSince }));
    expect(after("2026-12-06T08:59:20Z")).toBe("Started fresh after a minute");
    expect(after("2026-12-06T08:15:00Z")).toBe("Started fresh after 45 minutes");
    expect(after("2026-12-06T07:30:00Z")).toBe("Started fresh after an hour");
    expect(after("2026-12-05T15:00:00Z")).toBe("Started fresh after 18 hours");
    expect(after("2026-12-04T10:00:00Z")).toBe("Started fresh after 47 hours");
    expect(after("2026-12-04T09:00:00Z")).toBe("Started fresh after 2 days");
  });

  it("says only that it started fresh when the person asked, or before the reason is known", () => {
    expect(freshStartLabel(reset({ reason: "asked", idleSince: null }))).toBe("Started fresh");
    expect(freshStartLabel(null)).toBe("Started fresh");
  });
});

describe("when Start fresh is offered", () => {
  const quiet = {
    latestRunId: "run-a",
    status: "completed",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
  } as unknown as Parameters<typeof canStartFresh>[0];

  it("is after a turn, while nothing runs or waits on the person", () => {
    expect(canStartFresh(quiet)).toBe(true);
    expect(canStartFresh({ ...quiet, latestRunId: null })).toBe(false);
    expect(canStartFresh({ ...quiet, status: "running" } as typeof quiet)).toBe(false);
    expect(canStartFresh({ ...quiet, status: "waiting" } as typeof quiet)).toBe(false);
    expect(
      canStartFresh({
        ...quiet,
        pendingRuntimeRequest: {} as NonNullable<typeof quiet.pendingRuntimeRequest>,
      }),
    ).toBe(false);
  });
});

describe("the profile's choice of when it starts fresh", () => {
  const labels = (current: number | null) =>
    idleResetChoices(current).map((choice) => [choice.value, choice.label]);

  it("maps each choice to the server's minutes, Never to null", () => {
    expect(labels(18 * 60)).toEqual([
      [360, "6 hours"],
      [1080, "18 hours"],
      [2880, "2 days"],
      [null, "Never"],
    ]);
    expect(choiceFromKey(idleResetChoices(1080), choiceKey(null))?.value).toBeNull();
    expect(choiceFromKey(idleResetChoices(1080), choiceKey(2880))?.value).toBe(2880);
  });

  it("shows a limit set elsewhere as its own choice, in order", () => {
    expect(labels(1)[0]).toEqual([1, "1 minute"]);
    expect(labels(12 * 60).map(([, label]) => label)).toEqual([
      "6 hours",
      "12 hours",
      "18 hours",
      "2 days",
      "Never",
    ]);
    expect(labels(7 * 1440).at(-2)).toEqual([10080, "7 days"]);
  });
});

describe("the Recent row", () => {
  const values = (current: number | null) =>
    recentWindowChoices(current).map((choice) => choice.value);

  it("offers a day, two days or never, in the base's days", () => {
    expect(recentWindowChoices(1).map((choice) => choice.label)).toEqual([
      "After a day",
      "After two days",
      "Never",
    ]);
    expect(values(null)).toEqual([1, 2, null]);
  });

  it("shows whatever the base's own row set, so the two agree", () => {
    expect(recentWindowChoices(7).find((choice) => choice.value === 7)?.label).toBe("After 7 days");
    expect(values(7)).toEqual([1, 2, 7, null]);
    expect(choiceFromKey(recentWindowChoices(7), choiceKey(7))?.value).toBe(7);
  });
});
