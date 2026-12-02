import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { ListAssistantRunsInput } from "./patchySchedules.ts";

describe("a window of runs", () => {
  const decode = Schema.decodeUnknownOption(ListAssistantRunsInput);

  it("starts at a real instant, with any offset", () => {
    expect(Option.isSome(decode({ since: "2026-12-02T00:00:00.000Z" }))).toBe(true);
    expect(Option.isSome(decode({ since: "2026-12-02T05:30+05:30" }))).toBe(true);
    expect(Option.isSome(decode({ since: "2024-02-29T23:59:59Z" }))).toBe(true);
    expect(Option.isSome(decode({ since: "2000-02-29T00:00:00Z" }))).toBe(true);
  });

  it("refuses a date the calendar doesn't have, or a time or offset out of range", () => {
    for (const since of [
      "2026-02-30T00:00:00Z",
      "2025-02-29T00:00:00Z",
      "1900-02-29T00:00:00Z",
      "2026-13-01T00:00:00Z",
      "2026-12-02T24:00:00Z",
      "2026-12-02T10:61:00Z",
      "2026-12-02T10:00:00+25:00",
      "2026-12-02",
      "yesterday",
    ]) {
      expect(Option.isNone(decode({ since })), since).toBe(true);
    }
  });
});
