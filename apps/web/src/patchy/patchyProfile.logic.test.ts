import { describe, expect, it } from "vite-plus/test";

import {
  conflictReady,
  FILE_VIEW,
  type FileEditor,
  fileEditor,
  type FileEditorEvent,
  pendingPicture,
  scheduleWhen,
  withRemembered,
} from "./patchyProfile.logic.ts";

it("keeps a local picture through a slow refresh and yields to another computer's edit", () => {
  const change = { src: "thumbnail", saved: "new" };
  expect(pendingPicture(change, true, "old", "old thumbnail")).toBe(change);
  expect(pendingPicture(change, false, "new", null)).toBe(change);
  expect(pendingPicture(change, false, "new", "thumbnail")).toBeNull();
  expect(pendingPicture(change, false, "different", null)).toBeNull();

  // Remove immediately after adding. The first refresh can still be on its way.
  const removal = { src: null, saved: null };
  expect(pendingPicture(removal, true, null, null)).toBe(removal);
  expect(pendingPicture(removal, true, "new", "thumbnail")).toBe(removal);
  expect(pendingPicture(removal, false, null, null)).toBeNull();
  expect(pendingPicture(removal, false, "new", "thumbnail")).toBeNull();
});

describe("a schedule's wording", () => {
  const daily = (timeOfDay: string, weekdays?: ReadonlyArray<number>) =>
    ({ type: "fixed_time", timeOfDay, ...(weekdays ? { weekdays } : {}) }) as const;

  it("names every day, weekdays, weekends or the days themselves", () => {
    const gb = { locale: "en-GB" };
    expect(scheduleWhen(daily("08:30"), gb)).toBe("Every day at 8:30");
    expect(scheduleWhen(daily("08:30", [0, 1, 2, 3, 4, 5, 6]), gb)).toBe("Every day at 8:30");
    expect(scheduleWhen(daily("08:30", [5, 1, 2, 3, 4]), gb)).toBe("Weekdays at 8:30");
    expect(scheduleWhen(daily("10:00", [6, 0]), gb)).toBe("Weekends at 10:00");
    expect(scheduleWhen(daily("17:00", [4, 1]), gb)).toBe("Mon and Thu at 17:00");
    expect(scheduleWhen(daily("07:05", [1, 3, 5]), gb)).toBe("Mon, Wed and Fri at 7:05");
    // As the app's timestamp setting writes times.
    expect(scheduleWhen(daily("17:00", [4, 1]), { locale: "en-GB", hour12: true })).toBe(
      "Mon and Thu at 5:00 pm",
    );
  });

  it("gives a once schedule its date", () => {
    const once = { type: "once", runAt: "2026-12-03T09:00:00Z" } as const;
    expect(scheduleWhen(once, { locale: "en-GB", timeZone: "UTC" })).toBe(
      "Once, Thu 3 Dec at 9:00",
    );
    // Stored before the calendar check: as written, not the day it would roll to.
    expect(scheduleWhen({ type: "once", runAt: "2027-02-29T09:00:00Z" })).toBe(
      "Once, 2027-02-29T09:00:00Z",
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
  const apply = (events: ReadonlyArray<FileEditorEvent>, from: FileEditor = FILE_VIEW) =>
    events.reduce(fileEditor, from);

  it("keeps what was sent while a save is in flight, and closes only on that save's answer", () => {
    // Type A, Save, then try to type B before the answer: the draft stays A (the field is read-only).
    const saving = apply([
      { type: "open", content: "Old", hash: "h1" },
      { type: "type", draft: "A" },
      { type: "save" },
      { type: "type", draft: "AB" },
    ]);
    expect(saving).toMatchObject({ mode: "saving", draft: "A", baseHash: "h1" });
    // An answer for another attempt changes nothing; this save's closes the editor.
    expect(fileEditor(saving, { type: "saved", attempt: saving.attempt - 1 })).toBe(saving);
    expect(fileEditor(saving, { type: "saved", attempt: saving.attempt }).mode).toBe("view");
  });

  it("never lets a late answer close an editor opened after it", () => {
    // Save, refused, the person takes the new text and opens a new draft; the first save's answer
    // arrives again late: the new draft stays open.
    const first = apply([
      { type: "open", content: "Old", hash: "h1" },
      { type: "type", draft: "Mine" },
      { type: "save" },
    ]);
    const reopened = apply(
      [
        { type: "refused", attempt: first.attempt, at: 100 },
        { type: "takeTheirs" },
        { type: "open", content: "New", hash: "h2" },
        { type: "type", draft: "Mine again" },
      ],
      first,
    );
    expect(fileEditor(reopened, { type: "saved", attempt: first.attempt })).toBe(reopened);
    expect(fileEditor(reopened, { type: "refused", attempt: first.attempt, at: 200 })).toBe(
      reopened,
    );
  });

  it("asks only once the file was read again, and keeps the draft over the text shown", () => {
    const conflict = apply([
      { type: "open", content: "Old", hash: "h1" },
      { type: "type", draft: "Mine" },
      { type: "save" },
      { type: "refused", attempt: 1, at: 100 },
    ]);
    expect(conflict).toMatchObject({ mode: "conflict", draft: "Mine", baseHash: "h1" });
    // The read on screen is from before the refusal: the choice waits for the refreshed one.
    expect(conflictReady(conflict, 90)).toBe(false);
    expect(conflictReady(conflict, 120)).toBe(true);
    // Nothing else opens or adds until the person chooses.
    expect(fileEditor(conflict, { type: "open", content: "New", hash: "h2" })).toBe(conflict);
    expect(fileEditor(conflict, { type: "add", hash: "h2" })).toBe(conflict);
    const kept = fileEditor(conflict, { type: "keepMine", theirHash: "h2" });
    expect(kept).toMatchObject({ mode: "saving", draft: "Mine", baseHash: "h2" });
    expect(fileEditor(kept, { type: "refused", attempt: kept.attempt, at: 300 }).mode).toBe(
      "conflict",
    );
    expect(fileEditor(conflict, { type: "takeTheirs" }).mode).toBe("view");
  });

  it("goes back to the draft when the newer text couldn't be read, still unsaved", () => {
    const conflict = apply([
      { type: "open", content: "Old", hash: "h1" },
      { type: "type", draft: "Mine" },
      { type: "save" },
      { type: "refused", attempt: 1, at: 100 },
    ]);
    // Cancel: the draft is in the field again, to copy or save; saving it is refused once more.
    const back = fileEditor(conflict, { type: "backToDraft" });
    expect(back).toMatchObject({ mode: "edit", draft: "Mine", baseHash: "h1" });
    expect(fileEditor(back, { type: "backToDraft" })).toBe(back);
  });

  it("never opens an edit while an add is in flight, and an old add's answer is ignored", () => {
    const adding = apply([{ type: "add", hash: "h1" }]);
    expect(adding).toMatchObject({ mode: "adding", baseHash: "h1" });
    expect(fileEditor(adding, { type: "open", content: "Old", hash: "h1" })).toBe(adding);
    // The first add lands; a second is asked; the first's answer arrives again late.
    const second = apply(
      [
        { type: "saved", attempt: adding.attempt },
        { type: "add", hash: "h2" },
      ],
      adding,
    );
    expect(fileEditor(second, { type: "refused", attempt: adding.attempt, at: 1 })).toBe(second);
    expect(fileEditor(second, { type: "refused", attempt: second.attempt, at: 1 }).mode).toBe(
      "view",
    );
    const editing = apply([{ type: "open", content: "Old", hash: "h1" }]);
    expect(fileEditor(editing, { type: "add", hash: "h1" })).toBe(editing);
  });
});
