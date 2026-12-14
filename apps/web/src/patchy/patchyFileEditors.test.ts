import { describe, expect, it } from "vite-plus/test";

import {
  fileEditorKey,
  forgetFileEditors,
  readFileEditor,
  sendFileEditor,
  setFileEditorLine,
} from "./patchyFileEditors.ts";

describe("a file's editor, outside its page", () => {
  it("takes a refusal that comes back after the page closed, and shows it on return", () => {
    const key = fileEditorKey("env", "assistant-a", "MEMORY.md");
    sendFileEditor(key, { type: "open", content: "Old", hash: "h1" });
    sendFileEditor(key, { type: "type", draft: "Mine" });
    sendFileEditor(key, { type: "save" });
    const { attempt } = readFileEditor(key).editor;
    // The page closes here; nothing it held is needed for the answer to land.
    sendFileEditor(key, { type: "refused", attempt, at: 100 });
    // Coming back: the draft and the conflict to settle.
    expect(readFileEditor(key).editor).toMatchObject({ mode: "conflict", draft: "Mine" });
  });

  it("keeps each assistant's file apart, and a line typed to add", () => {
    const memory = fileEditorKey("env", "assistant-b", "MEMORY.md");
    const instructions = fileEditorKey("env", "assistant-b", "IDENTITY.md");
    setFileEditorLine(memory, "Jordan prefers short answers");
    sendFileEditor(instructions, { type: "open", content: "Be brief.", hash: "h1" });
    expect(readFileEditor(memory)).toMatchObject({
      editor: { mode: "view" },
      line: "Jordan prefers short answers",
    });
    expect(readFileEditor(instructions)).toMatchObject({ editor: { mode: "edit" }, line: "" });
    expect(readFileEditor(fileEditorKey("other-host", "assistant-b", "MEMORY.md")).line).toBe("");
    expect(readFileEditor(fileEditorKey("env", "assistant-c", "MEMORY.md")).editor.mode).toBe(
      "view",
    );
  });

  it("goes with its assistant when the person deletes it, and no other's does", () => {
    const gone = fileEditorKey("env", "assistant-d", "MEMORY.md");
    const kept = fileEditorKey("env", "assistant-d2", "MEMORY.md");
    sendFileEditor(gone, { type: "open", content: "Old", hash: "h1" });
    sendFileEditor(kept, { type: "open", content: "Old", hash: "h1" });
    setFileEditorLine(fileEditorKey("env", "assistant-d", "IDENTITY.md"), "typed");
    forgetFileEditors("env", "assistant-d");
    expect(readFileEditor(gone).editor.mode).toBe("view");
    expect(readFileEditor(fileEditorKey("env", "assistant-d", "IDENTITY.md")).line).toBe("");
    expect(readFileEditor(kept).editor.mode).toBe("edit");
  });
});
