import { describe, expect, it } from "vite-plus/test";

import {
  FILE_VIEW,
  fileEditor,
  type FileEditorEvent,
  saveHash,
  scheduleWhen,
  withRemembered,
} from "./patchyProfile.logic.ts";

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

describe("editing an assistant's file", () => {
  const apply = (events: ReadonlyArray<FileEditorEvent>) => events.reduce(fileEditor, FILE_VIEW);

  it("saves a draft against the hash it was read with, and asks when the file moved on", () => {
    // Opened at h1; the agent rewrites the file to h2 meanwhile; the save still sends h1.
    const editing = apply([
      { type: "open", content: "Old", hash: "h1" },
      { type: "type", draft: "Mine" },
    ]);
    expect(saveHash(editing)).toBe("h1");
    const conflict = fileEditor(editing, { type: "refused" });
    expect(conflict).toEqual({ mode: "conflict", draft: "Mine", baseHash: "h1" });
    // A refresh can't rebase it: opening or adding does nothing until the person chooses.
    expect(fileEditor(conflict, { type: "open", content: "New", hash: "h2" })).toBe(conflict);
    expect(fileEditor(conflict, { type: "add", hash: "h2" })).toBe(conflict);
    // Keep mine: saved against the newer text shown (h2); refused again if it moved again.
    const kept = fileEditor(conflict, { type: "keepMine", theirHash: "h2" });
    expect(kept).toEqual({ mode: "edit", draft: "Mine", baseHash: "h2" });
    expect(fileEditor(kept, { type: "refused" }).mode).toBe("conflict");
    // Take the new one: the draft goes.
    expect(fileEditor(conflict, { type: "takeTheirs" })).toEqual(FILE_VIEW);
  });

  it("never opens an edit while an add is unsettled, nor adds while editing", () => {
    const adding = apply([{ type: "add", hash: "h1" }]);
    expect(saveHash(adding)).toBe("h1");
    expect(fileEditor(adding, { type: "open", content: "Old", hash: "h1" })).toBe(adding);
    expect(fileEditor(adding, { type: "added" })).toEqual(FILE_VIEW);
    // A refused add shows the newer file; the line stays typed to add again on purpose.
    expect(fileEditor(adding, { type: "refused" })).toEqual(FILE_VIEW);
    const editing = apply([{ type: "open", content: "Old", hash: "h1" }]);
    expect(fileEditor(editing, { type: "add", hash: "h1" })).toBe(editing);
  });
});
