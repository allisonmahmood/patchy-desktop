import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  AssistantCheckRead,
  AssistantScheduleWhen,
  CreateAssistantScheduleInput,
  ListAssistantRunsInput,
  RunAssistantScheduleNowInput,
} from "./patchySchedules.ts";

const decodeRuns = Schema.decodeUnknownOption(ListAssistantRunsInput);
const decodeCreate = Schema.decodeUnknownOption(CreateAssistantScheduleInput);
const decodeWhen = Schema.decodeUnknownOption(AssistantScheduleWhen);
const decodeRunNow = Schema.decodeUnknownOption(RunAssistantScheduleNowInput);

it("identifies each approved tool by exactly one visible patch or connection", () => {
  const valid = Schema.is(AssistantCheckRead);
  expect(valid({ patch: "pilot", tool: "latest" })).toBe(true);
  expect(valid({ server: "mail", tool: "search_threads" })).toBe(true);
  expect(valid({ tool: "latest" })).toBe(false);
  expect(valid({ patch: "pilot", server: "mail", tool: "latest" })).toBe(false);
  expect(valid({ server: "mail", tool: "search\u202ethreads" })).toBe(false);
});

describe("a window of runs", () => {
  it("starts at a real instant, with any offset a zone can have", () => {
    for (const since of [
      "2026-12-02T00:00:00.000Z",
      "2026-12-02T05:30+05:30",
      "2026-12-02T10:00:00+14:00",
      "2024-02-29T23:59:59Z",
      "2000-02-29T00:00:00Z",
    ]) {
      expect(Option.isSome(decodeRuns({ since })), since).toBe(true);
    }
  });

  it("refuses a date the calendar doesn't have, or a time or offset out of range", () => {
    for (const since of [
      "2026-02-30T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-02T24:00:00Z",
      "2026-12-02T10:61:00Z",
      "2026-12-02T10:00:00+15:00",
      "2026-12-02T10:00:00+14:59",
      "2026-12-02T10:00:00-14:30",
      "2026-12-02",
      "yesterday",
    ]) {
      expect(Option.isSome(decodeRuns({ since })), since).toBe(false);
    }
  });
});

describe("a once schedule's time", () => {
  const once = (runAt: string) => ({ type: "once", runAt });

  it("must be a real instant to be set, and is read back as written once stored", () => {
    const set = (runAt: string) =>
      Option.isSome(
        decodeCreate({
          assistantId: "11111111-1111-4111-8111-111111111111",
          when: once(runAt),
          instruction: "Send the digest.",
        }),
      );
    expect(set("2027-03-01T09:00:00Z")).toBe(true);
    expect(set("2027-02-29T09:00:00Z")).toBe(false);
    // Saved by an older version: listed as it is.
    expect(Option.isSome(decodeWhen(once("2027-02-29T09:00:00Z")))).toBe(true);
  });
});

describe("Run now on a missed card", () => {
  const ifMissed = (firstAt: string) => ({
    id: "22222222-2222-4222-8222-222222222222",
    ifMissed: {
      runId: "33333333-3333-4333-8333-333333333333",
      firstAt,
      lastAt: "2026-12-01T08:00:00.000Z",
      count: 1,
    },
  });

  it("carries the record's occurrences as instants", () => {
    expect(Option.isSome(decodeRunNow(ifMissed("2026-12-01T08:00:00.000Z")))).toBe(true);
    expect(Option.isSome(decodeRunNow(ifMissed("soon")))).toBe(false);
  });
});
