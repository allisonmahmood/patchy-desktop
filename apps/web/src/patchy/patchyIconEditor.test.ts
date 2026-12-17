import { describe, expect, it } from "vite-plus/test";

import { finishedIconEdit, iconEditorUrl } from "./patchyIconEditor";

const instance = "https://office.example";
const patch = {
  name: "sales-board",
  address: `${instance}/brightline/sales-board`,
  canEditIcon: true,
};
const editor = `${instance}/patches/sales-board/icon`;

describe("the Cloud icon picker", () => {
  it("only opens a manageable patch on the connected instance", () => {
    expect(iconEditorUrl(patch, instance)).toBe(editor);
    expect(iconEditorUrl({ ...patch, canEditIcon: false }, instance)).toBeNull();
    expect(iconEditorUrl({ ...patch, name: ".." }, instance)).toBeNull();
    expect(iconEditorUrl(patch, "https://other.example")).toBeNull();
    expect(iconEditorUrl(patch, null)).toBeNull();
  });

  it("returns from the direct picker only for the same patch's settings", () => {
    const saved = new URL("/patches/sales-board/settings?updated=1", instance);
    expect(finishedIconEdit(editor, saved)).toBe(true);
    expect(finishedIconEdit(editor, new URL(editor))).toBe(false);
    expect(finishedIconEdit(editor, new URL("/patches/other/settings", instance))).toBe(false);
    expect(finishedIconEdit(editor, new URL(saved.pathname, "https://other.example"))).toBe(false);
    expect(finishedIconEdit(patch.address, saved)).toBe(false);
  });
});
