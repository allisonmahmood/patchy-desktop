// Start fresh applies to the person's next message: a command leaves it for the one after, and a
// message that only opens with a path is an ordinary message.
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { freshStartFor } from "./AssistantFreshStart.ts";

const now = DateTime.makeUnsafe("2026-12-06T12:00:00Z");

const quiet = {
  latestRunId: "run-1",
  status: "idle",
  activityRunStatus: null,
  pendingRuntimeRequest: null,
  pendingBackgroundTasks: [],
  latestUserMessageAt: now,
  latestRunRequestedAt: null,
  latestRunStartedAt: null,
  latestRunCompletedAt: null,
  archivedAt: null,
  deletedAt: null,
} as unknown as Parameters<typeof freshStartFor>[0]["thread"];

const armedMessage = (text: string) =>
  freshStartFor({
    message: {
      threadId: "thread-1",
      messageId: "message-1",
      text,
      createdBy: "user",
      dispatchMode: { type: "start_immediately" },
    },
    thread: quiet,
    idleResetMinutes: null,
    armed: true,
    now,
  });

describe("freshStartFor", () => {
  it("leaves an armed fresh start for the message after a command", () => {
    assert.isNull(armedMessage("/compact"));
    assert.isNull(armedMessage("  /review the last answer"));
  });

  it("starts fresh on a message that opens with a path", () => {
    assert.deepStrictEqual(armedMessage("/tmp/report.txt is the file I want reviewed"), {
      reason: "asked",
      idleSince: null,
    });
  });
});
