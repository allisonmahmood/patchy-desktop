// oxlint-disable effecttsgo/global-date -- words times in the person's own locale and clock.
import { RunId } from "@patchy-desktop/contracts/baseSchemas";
import type { AssistantRun, AssistantSchedule } from "@patchy-desktop/contracts/patchy";
import {
  derivePendingThreadRequests,
  type ThreadPendingUserInput,
  type ThreadUserInputQuestion,
} from "../state/threadRequests.ts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  answerableId,
  answerableKey,
  failedSchedules,
  firstAnswerable,
  mayWait,
  approvalShown,
  missedLine,
  missedText,
  morningRuns,
  nextMidnight,
  oneClickQuestion,
  keepWaiting,
  resumesText,
  shownDescription,
  startOfDay,
} from "./today.ts";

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
  const schedule = (id: string, lastRun: AssistantRun | null) =>
    ({ id, assistantId: "assistant-a", title: id, lastRun }) as unknown as AssistantSchedule;

  it("is a schedule whose newest run failed or gave up, until it runs again", () => {
    const failed = run("failed", { status: "failed", startedAt: "2026-12-01T08:30:00Z" });
    const timedOut = run("timed-out", {
      status: "timed_out",
      startedAt: "2026-12-02T07:00:00Z",
      finishedAt: "2026-12-02T08:00:00Z",
    });
    expect(
      failedSchedules([schedule("a", failed), schedule("b", timedOut)]).map((entry) => entry.id),
    ).toEqual(["b", "a"]);
    // Run again: its newest run is then another, going or ended.
    for (const status of ["running", "quiet", "cancelled"] as const) {
      const again = run("again", { status, startedAt: "2026-12-02T09:00:00Z" });
      expect(failedSchedules([schedule("a", again)])).toEqual([]);
    }
    expect(failedSchedules([schedule("a", null)])).toEqual([]);
    const recovered = {
      ...schedule("a", { ...failed, baseRunId: null }),
      lastCheck: {
        outcome: "quiet" as const,
        checkedAt: "2026-12-01T08:31:00Z",
        lastSuccessAt: "2026-12-01T08:31:00Z",
        reason: "No change",
        checks: 2,
        modelCalls: 0,
      },
    };
    expect(failedSchedules([recovered])).toEqual([]);
    // A later blip, not yet worth a card, doesn't bring the old warning back.
    const blip = {
      ...recovered.lastCheck,
      outcome: "held" as const,
      checkedAt: "2026-12-01T08:46:00Z",
    };
    expect(failedSchedules([{ ...recovered, lastCheck: blip }])).toEqual([]);
    const stillFailing = { ...blip, lastSuccessAt: "2026-12-01T08:15:00Z" };
    expect(failedSchedules([{ ...recovered, lastCheck: stillFailing }])).toHaveLength(1);
    expect(
      failedSchedules([
        { ...recovered, lastRun: { ...failed, baseRunId: RunId.make("real-run") } },
      ]),
    ).toHaveLength(1);
  });

  // The same requests the conversation shows the person, from the same derivation.
  const at = DateTime.makeUnsafe(Date.parse("2026-12-02T08:00:00Z"));
  const request = (id: string, kind: string) => ({
    id,
    kind,
    status: "pending",
    createdAt: at,
    responseCapability: { type: "live" },
  });
  const questionItem = (requestId: string) => ({
    type: "user_input_request",
    requestId,
    questions: [{ id: "q", header: "Roundup", question: "Post it?", options: [] }],
  });
  const derive = (runtimeRequests: ReadonlyArray<unknown>, turnItems: ReadonlyArray<unknown>) =>
    firstAnswerable(
      derivePendingThreadRequests({ runtimeRequests, turnItems } as unknown as Parameters<
        typeof derivePendingThreadRequests
      >[0]),
    );

  it("leaves out a tool the agent runs itself, which the conversation doesn't ask about", () => {
    expect(derive([request("tool", "dynamic_tool_call")], [])).toBeNull();
  });

  it("finds a question behind a sign-in refresh, and the thread is read for it", () => {
    const found = derive(
      [request("auth", "auth_refresh"), request("ask", "user_input")],
      [questionItem("ask")],
    );
    expect(found?.kind).toBe("question");
    expect(found && answerableId(found)).toBe("ask");
    // The shell names the sign-in by no flag, but its run waits: the thread's details are read.
    const shell = {
      archivedAt: null,
      hasPendingApprovals: false,
      hasPendingUserInput: false,
      runtime: { status: "waiting" },
    } as unknown as Parameters<typeof mayWait>[0];
    expect(mayWait(shell)).toBe(true);
    expect(mayWait({ ...shell, archivedAt: "2026-12-02T09:00:00Z" })).toBe(false);
    expect(mayWait({ ...shell, runtime: null })).toBe(false);
  });

  it("is a new card when its request changes under the same id", () => {
    const shell = {};
    const asked = (prompt: string, options: ReadonlyArray<string>) => {
      const item = {
        type: "approval_request",
        requestId: "run",
        prompt,
        options: options.map((label) => ({ id: label, label })),
      };
      const waiting = derive([request("run", "command")], [item])!;
      return [{ shell, waiting, key: answerableKey(waiting) }];
    };
    const before = asked("git push origin main", ["Allow", "Deny"]);
    expect(keepWaiting(before, asked("git push origin main", ["Allow", "Deny"]))).toBe(before);
    // The same request id, now pushing elsewhere, or with other choices: not the card shown.
    const elsewhere = asked("git push --force origin main", ["Allow", "Deny"]);
    expect(keepWaiting(before, elsewhere)).toBe(elsewhere);
    expect(elsewhere[0]!.key).not.toBe(before[0]!.key);
    expect(asked("git push origin main", ["Deny"])[0]!.key).not.toBe(before[0]!.key);
  });

  it("answers the newest request, though the card shows the same", () => {
    const shell = {};
    const asked = (value: string) => {
      const options = [{ label: "Post it", description: "Post it now", value }];
      const input = {
        requestId: "r",
        createdAt: "2026-12-02T08:00:00Z",
        questions: [
          { id: "q", header: "Roundup", question: "Post it?", options, multiSelect: false },
        ],
        responseCapability: "live",
        dismissible: false,
      } as unknown as ThreadPendingUserInput;
      const waiting = { kind: "question", input } as const;
      return [{ shell, waiting, key: answerableKey(waiting) }];
    };
    const before = asked("post");
    const next = keepWaiting(before, asked("post-now"));
    // Same text, so the card stays mounted; its click reads the newest request and sends its value.
    expect(next[0]!.key).toBe(before[0]!.key);
    const choice =
      next[0]!.waiting.kind === "question" ? oneClickQuestion(next[0]!.waiting.input) : null;
    expect(choice?.options[0]?.value).toBe("post-now");
  });

  it("shows an approval before a question, one at a time", () => {
    const found = derive(
      [request("ask", "user_input"), request("run", "command")],
      [questionItem("ask")],
    );
    expect(found?.kind).toBe("approval");
    expect(found && answerableId(found)).toBe("run");
  });
});

describe("the day turning", () => {
  it("is the next calendar midnight across a night whose midnight a clock change skips", () => {
    const zone = process.env.TZ;
    // Havana skips 00:00 to 01:00 on 8 March 2026.
    process.env.TZ = "America/Havana";
    try {
      const gapDay = new Date(2026, 2, 8, 10, 0);
      expect(nextMidnight(gapDay).toString()).toContain("Mon Mar 09 2026 00:00:00");
      // The night of the gap: the day starts at its first instant, 01:00.
      const eve = new Date(2026, 2, 7, 23, 0);
      expect(nextMidnight(eve).toString()).toContain("Sun Mar 08 2026 01:00:00");
      expect(startOfDay(gapDay).getTime()).toBe(nextMidnight(eve).getTime());
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });

  it("is the next local midnight, a millisecond after the day's last", () => {
    const late = new Date(2026, 11, 2, 23, 59, 59, 999);
    const midnight = nextMidnight(late);
    expect(midnight.getTime() - late.getTime()).toBe(1);
    expect(startOfDay(midnight).getTime()).toBe(midnight.getTime());
    expect(startOfDay(new Date(midnight.getTime() - 1)).getTime()).toBe(startOfDay(late).getTime());
    const early = new Date(2026, 11, 3, 0, 0, 0, 0);
    expect(nextMidnight(early).getDate()).toBe(4);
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

  it("say Patchy wasn't running, never that the computer was off", () => {
    // Late on Sunday in Los Angeles is already Monday in UTC: the day is the person's.
    const missed = { firstAt: "2026-11-30T06:30:00Z", lastAt: "2026-11-30T06:30:00Z", count: 1 };
    expect(missedLine(missed, { locale: "en-GB", timeZone: "America/Los_Angeles" })).toBe(
      "Missed Sun 29 while Patchy wasn't running",
    );
  });
});

describe("an approval answered in place", () => {
  it("can't be answered until it shows what it approves", () => {
    expect(approvalShown({})).toBe(false);
    expect(approvalShown({ detail: "rm -rf build" })).toBe(true);
    expect(approvalShown({ options: [] })).toBe(true);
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

  it("opens the conversation for a preview under a choice, or an answer already begun", () => {
    const withQuestion = (fields: Partial<ThreadUserInputQuestion>) =>
      input({ questions: [{ ...question, ...fields }] });
    const preview = { ...question.options[0]!, preview: "Draft:\n- Kestrel Health" };
    expect(oneClickQuestion(withQuestion({ options: [preview, question.options[1]!] }))).toBe(null);
    expect(oneClickQuestion(withQuestion({ initialAnswer: "Post it" }))).toBe(null);
    // A written answer allowed, or the flag left unset, hides nothing about the choices shown.
    expect(oneClickQuestion(withQuestion({ allowCustomAnswer: true }))?.id).toBe("q");
    expect(oneClickQuestion(withQuestion({ allowCustomAnswer: false }))?.id).toBe("q");
  });

  it("shows each choice's description, unless it only repeats the label", () => {
    expect(shownDescription(question.options[0]!)).toBe("Post it now");
    expect(shownDescription({ label: "Post it", description: "Post it" })).toBe(null);
  });

  it("is a card keyed by what it shows: a change the person wouldn't see keeps it", () => {
    const key = (fields: Partial<ThreadPendingUserInput>) =>
      answerableKey({ kind: "question", input: input(fields) });
    const shown = key({});
    // The values sent and whether an answer is required aren't drawn.
    const quiet = { ...question, options: question.options.map((o) => ({ ...o, value: "x" })) };
    expect(key({ questions: [{ ...quiet, required: true }] })).toBe(shown);
    // A description is.
    const reworded = { ...question.options[0]!, description: "Post it to #sales now" };
    expect(
      key({ questions: [{ ...question, options: [reworded, question.options[1]!] }] }),
    ).not.toBe(shown);
  });
});

describe("resumesText", () => {
  it("names the day only when a usage limit lifts on another one", () => {
    const clock = { locale: "en-US", timeZone: "UTC" };
    const now = new Date("2026-11-26T08:30:00Z");
    // ICU writes a narrow no-break space before AM and PM.
    const text = (at: string) => resumesText(at, now, clock).replace(/\u202f/g, " ");
    expect(text("2026-11-26T13:00:00Z")).toBe("Resumes at 1:00 PM");
    expect(text("2026-11-28T13:00:00Z")).toBe("Resumes Sat 28 at 1:00 PM");
  });
});
