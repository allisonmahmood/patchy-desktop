import { describe, expect, it } from "vite-plus/test";

import { scheduleWhen, withRemembered } from "./patchyProfile.logic.ts";

describe("a schedule's wording", () => {
  const daily = (timeOfDay: string, weekdays?: ReadonlyArray<number>) =>
    ({ type: "fixed_time", timeOfDay, ...(weekdays ? { weekdays } : {}) }) as const;

  it("names every day, weekdays, weekends or the days themselves", () => {
    expect(scheduleWhen(daily("08:30"))).toBe("Every day at 8:30");
    expect(scheduleWhen(daily("08:30", [0, 1, 2, 3, 4, 5, 6]))).toBe("Every day at 8:30");
    expect(scheduleWhen(daily("08:30", [5, 1, 2, 3, 4]))).toBe("Weekdays at 8:30");
    expect(scheduleWhen(daily("10:00", [6, 0]))).toBe("Weekends at 10:00");
    expect(scheduleWhen(daily("17:00", [4, 1]))).toBe("Mon and Thu at 17:00");
    expect(scheduleWhen(daily("07:05", [1, 3, 5]))).toBe("Mon, Wed and Fri at 7:05");
  });

  it("gives a once schedule its date", () => {
    const once = { type: "once", runAt: "2026-12-03T09:00:00Z" } as const;
    expect(scheduleWhen(once, { locale: "en-GB", timeZone: "UTC" })).toBe(
      "Once, Thu 3 Dec at 9:00",
    );
  });
});

describe("adding something to remember", () => {
  it("lands as a list item at the end of MEMORY.md, on one line", () => {
    expect(withRemembered("", "Robin covers Fridays")).toBe("- Robin covers Fridays\n");
    expect(withRemembered("# People\n- Priya leads design", "Robin\ncovers  Fridays ")).toBe(
      "# People\n- Priya leads design\n- Robin covers Fridays\n",
    );
    expect(withRemembered("- one\n\n\n", "two")).toBe("- one\n- two\n");
  });
});
