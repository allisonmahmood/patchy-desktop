// oxlint-disable effecttsgo/global-date -- a wall clock's days and times, read with Intl.
import { describe, expect, it } from "vite-plus/test";

import {
  draftOf,
  localInstant,
  newScheduleDraft,
  savedDraft,
  type ScheduleDraft,
} from "./schedules.ts";

const LONDON = "Europe/London";
const draft = (fields: Partial<ScheduleDraft>): ScheduleDraft => ({
  skill: null,
  instruction: "Check the pipeline.",
  repeat: "days",
  days: [1, 2, 3, 4, 5],
  time: "08:30",
  date: "2026-12-07",
  ...fields,
});

describe("a repeating schedule", () => {
  it("keeps its time of day and its days as the clock shows them, whatever the season", () => {
    const now = new Date("2026-12-06T12:00:00Z");
    expect(savedDraft(draft({ time: "00:15", days: [5, 1, 1] }), now, LONDON)).toMatchObject({
      ok: true,
      when: { type: "fixed_time", timeOfDay: "00:15", weekdays: [1, 5] },
    });
    // Every day is no list at all; no day is refused.
    expect(savedDraft(draft({ days: [0, 1, 2, 3, 4, 5, 6] }), now, LONDON)).toMatchObject({
      ok: true,
      when: { type: "fixed_time", timeOfDay: "08:30" },
    });
    expect(savedDraft(draft({ days: [] }), now, LONDON)).toEqual({
      ok: false,
      problem: "Pick at least one day.",
    });
  });
});

describe("an interval check", () => {
  it("keeps the approved instant when editing the cadence across the second 1:30", () => {
    const now = new Date("2027-10-28T12:00:00Z");
    const until = "2027-10-31T01:30:25Z";
    const form = draftOf(
      {
        when: { type: "interval", everyMs: 300_000, until },
        instruction: "Prepare the options.",
        skill: null,
      },
      now,
      LONDON,
    );
    expect(form).toMatchObject({ minutes: "5", time: "01:30", date: "2027-10-31" });
    expect(
      savedDraft(
        { ...form, instruction: "Only summarize." },
        new Date("2027-11-01T10:00:00Z"),
        LONDON,
      ),
    ).toMatchObject({
      ok: true,
      when: null,
      instruction: "Only summarize.",
    });
    expect(savedDraft({ ...form, minutes: "10" }, now, LONDON)).toMatchObject({
      ok: true,
      when: { type: "interval", everyMs: 600_000, until },
    });
    expect(savedDraft({ ...form, minutes: "0" }, now, LONDON).ok).toBe(false);
    expect(savedDraft({ ...form, date: "" }, now, LONDON).ok).toBe(false);
    expect(savedDraft({ ...form, date: "", time: "" }, now, LONDON)).toMatchObject({
      ok: true,
      when: { type: "interval", everyMs: 300_000 },
    });
  });
});

describe("a once schedule", () => {
  it("is the instant the clock shows, and refuses a time the clocks skip", () => {
    const now = new Date("2027-03-01T12:00:00Z");
    // London's clocks go forward at 1:00 on 28 March 2027: 1:30 never happens that day.
    expect(localInstant("2027-03-28", "01:30", LONDON)).toBeNull();
    expect(
      savedDraft(draft({ repeat: "once", date: "2027-03-28", time: "01:30" }), now, LONDON),
    ).toEqual({
      ok: false,
      problem: "The clocks change then, so that time doesn't happen that day.",
    });
    expect(localInstant("2027-03-28", "02:30", LONDON)?.toISOString()).toBe(
      "2027-03-28T01:30:00.000Z",
    );
    // They go back at 2:00 on 31 October: 1:30 comes twice, and it runs at the first.
    expect(localInstant("2027-10-31", "01:30", LONDON)?.toISOString()).toBe(
      "2027-10-31T00:30:00.000Z",
    );
  });

  it("is edited on the day the person's clock shows, not the day in UTC", () => {
    const now = new Date("2026-12-01T00:00:00Z");
    // Half past midnight UTC on the 7th is the evening of the 6th in Los Angeles.
    const schedule = {
      when: { type: "once" as const, runAt: "2026-12-07T00:30:00.000Z" },
      skill: null,
      instruction: "Send the recap.",
    };
    const shown = draftOf(schedule, now, "America/Los_Angeles");
    expect(shown).toMatchObject({ repeat: "once", date: "2026-12-06", time: "16:30" });
    // Moved to the next evening there, it is that instant.
    expect(savedDraft({ ...shown, date: "2026-12-07" }, now, "America/Los_Angeles")).toMatchObject({
      ok: true,
      when: { runAt: "2026-12-08T00:30:00.000Z" },
    });
  });

  it("keeps its stored instant when an edit leaves its day and time alone", () => {
    const now = new Date("2027-01-01T00:00:00Z");
    const edited = (runAt: string) => {
      const shown = draftOf(
        { when: { type: "once", runAt }, skill: null, instruction: "Old." },
        now,
        LONDON,
      );
      return savedDraft({ ...shown, instruction: "New." }, now, LONDON);
    };
    // Seconds the fields can't show, and the second 1:30 of the night London's clocks go back:
    // both would move if read back from the fields, so neither is sent.
    expect(edited("2027-01-07T08:30:15.000Z")).toMatchObject({ ok: true, when: null });
    expect(edited("2027-10-31T01:30:00.000Z")).toMatchObject({ ok: true, when: null });
    // A changed time is read from the fields as usual.
    const shown = draftOf(
      {
        when: { type: "once", runAt: "2027-01-07T08:30:15.000Z" },
        skill: null,
        instruction: "Old.",
      },
      now,
      LONDON,
    );
    expect(savedDraft({ ...shown, time: "09:00" }, now, LONDON)).toMatchObject({
      ok: true,
      when: { type: "once", runAt: "2027-01-07T09:00:00.000Z" },
    });
  });

  it("runs today at its time, tomorrow once that time has passed, and never in the past", () => {
    const zone = "America/New_York";
    // 23:50 on 31 December in New York: 9:00 is tomorrow, in the next year.
    const lateNight = new Date("2027-01-01T04:50:00Z");
    expect(newScheduleDraft(lateNight, zone, null).date).toBe("2027-01-01");
    // 8:00 in the morning: 9:00 is still today.
    expect(newScheduleDraft(new Date("2026-12-31T13:00:00Z"), zone, null).date).toBe("2026-12-31");
    expect(
      savedDraft(draft({ repeat: "once", date: "2026-12-31", time: "23:40" }), lateNight, zone),
    ).toEqual({ ok: false, problem: "That time has passed." });
  });
});
