import type { AssistantRun } from "@patchy-desktop/contracts";
import type { ThreadPendingUserInput } from "@patchy-desktop/client-runtime/state/thread-requests";
import { describe, expect, it } from "vite-plus/test";

import { failedRuns, missedText, morningRuns, oneClickQuestion } from "./patchyToday.logic.ts";

const run = (
  id: string,
  fields: Partial<AssistantRun> & Pick<AssistantRun, "status" | "startedAt">,
): AssistantRun =>
  ({
    id,
    scheduleId: "schedule-a",
    assistantId: "assistant-a",
    scheduleTitle: "Morning check",
    runThreadId: "thread-a",
    baseRunId: null,
    trigger: "scheduled",
    waitingSince: null,
    finishedAt: null,
    summary: null,
    error: null,
    timeLimitMinutes: 60,
    missedCount: null,
    missedLastAt: null,
    ...fields,
  }) as AssistantRun;

describe("what waits on the person", () => {
  it("is a schedule whose newest run failed or gave up, until it runs again", () => {
    const failed = run("failed", { status: "failed", startedAt: "2026-12-01T08:30:00Z" });
    const timedOut = run("timed-out", {
      scheduleId: "schedule-b",
      status: "timed_out",
      startedAt: "2026-12-02T07:00:00Z",
      finishedAt: "2026-12-02T08:00:00Z",
    });
    expect(failedRuns([failed, timedOut]).map((entry) => entry.id)).toEqual([
      "timed-out",
      "failed",
    ]);

    // Run again: a newer run of the same schedule, going or ended, replaces the failure.
    for (const status of ["running", "quiet", "cancelled"] as const) {
      const again = run("again", { status, startedAt: "2026-12-02T09:00:00Z" });
      expect(failedRuns([again, failed]).map((entry) => entry.id)).toEqual([]);
    }
  });

  it("isn't a missed record, which is offered as Run now instead", () => {
    const failed = run("failed", { status: "failed", startedAt: "2026-12-01T08:30:00Z" });
    const missed = run("missed", { status: "missed", startedAt: "2026-12-02T08:30:00Z" });
    expect(failedRuns([missed, failed]).map((entry) => entry.id)).toEqual(["failed"]);
  });
});

describe("what This morning folds", () => {
  const since = new Date("2026-12-02T00:00:00Z");
  const ended = (id: string, status: AssistantRun["status"], finishedAt: string) =>
    run(id, { status, startedAt: finishedAt, finishedAt });

  it("shows today's reports and folds today's quiet runs, newest first", () => {
    const runs = [
      ended("yesterday", "attention", "2026-12-01T23:59:00Z"),
      ended("report", "attention", "2026-12-02T08:30:00Z"),
      ended("no-report", "unreported", "2026-12-02T09:00:00Z"),
      ended("quiet-early", "quiet", "2026-12-02T06:00:00Z"),
      ended("quiet-late", "quiet", "2026-12-02T07:00:00Z"),
      ended("failed", "failed", "2026-12-02T07:30:00Z"),
      ended("cancelled", "cancelled", "2026-12-02T07:45:00Z"),
      run("going", { status: "running", startedAt: "2026-12-02T09:30:00Z" }),
    ];
    const { reports, quiet } = morningRuns(runs, since);
    expect(reports.map((entry) => entry.id)).toEqual(["no-report", "report"]);
    expect(quiet.map((entry) => entry.id)).toEqual(["quiet-late", "quiet-early"]);
  });
});

describe("missed runs", () => {
  const clock = { locale: "en-GB", timeZone: "UTC" };

  it("name the days when there are one or two, and count them past that", () => {
    const first = "2026-11-26T08:30:00Z";
    expect(missedText({ firstAt: first, lastAt: first, count: 1 }, clock)).toBe("Missed Thu 26");
    expect(missedText({ firstAt: first, lastAt: "2026-11-27T08:30:00Z", count: 2 }, clock)).toBe(
      "Missed Thu 26 and Fri 27",
    );
    expect(missedText({ firstAt: first, lastAt: "2026-11-30T08:30:00Z", count: 3 }, clock)).toBe(
      "Missed 3 times since Thu 26",
    );
  });
});

describe("a question answered in place", () => {
  const question = {
    id: "q",
    header: "Roundup",
    question: "Post it, or send it to you first?",
    options: [
      { label: "Post it", description: "Post it now" },
      { label: "Send it to me first", description: "Send it first" },
    ],
    multiSelect: false,
  };
  const input = (fields: Partial<ThreadPendingUserInput> = {}): ThreadPendingUserInput => ({
    requestId: "r" as ThreadPendingUserInput["requestId"],
    createdAt: "2026-12-02T08:00:00Z",
    questions: [question],
    responseCapability: "live",
    dismissible: false,
    ...fields,
  });

  it("is one live question picked from its options", () => {
    expect(oneClickQuestion(input())).toBe(question);
  });

  it("opens the conversation for anything more", () => {
    expect(oneClickQuestion(input({ questions: [question, { ...question, id: "q2" }] }))).toBe(
      null,
    );
    expect(oneClickQuestion(input({ questions: [{ ...question, multiSelect: true }] }))).toBe(null);
    expect(oneClickQuestion(input({ questions: [{ ...question, options: [] }] }))).toBe(null);
    expect(oneClickQuestion(input({ responseCapability: "not_resumable" }))).toBe(null);
    expect(oneClickQuestion(input({ responseMode: "message", dismissible: true }))).toBe(null);
  });
});
