import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { describe, expect, it } from "vite-plus/test";

import { arrangePatches, movePin } from "./patchPanel.ts";

const patch = (id: string, tier = 2): PatchyPatch => ({
  id,
  name: id,
  title: id,
  address: `https://example.test/${id}`,
  tier,
  description: "",
  owner: "Alex",
});
const ids = (patches: ReadonlyArray<PatchyPatch>) => patches.map(({ id }) => id);

describe("the patches at the foot of the sidebar", () => {
  it("lists pins in the person's order, once, and skips one they no longer have", () => {
    const { pins, tools, pages } = arrangePatches(
      [patch("sales"), patch("spend"), patch("notes", 1), patch("wiki", 1)],
      ["notes", "gone", "sales"],
    );
    expect(ids(pins)).toEqual(["notes", "sales"]);
    expect(ids(tools)).toEqual(["spend"]);
    expect(ids(pages)).toEqual(["wiki"]);
  });

  it("moves a pin either way, past one that is missing now", () => {
    expect(movePin(["a", "gone", "b", "c"], "a", "b")).toEqual(["gone", "b", "a", "c"]);
    expect(movePin(["a", "gone", "b", "c"], "b", "a")).toEqual(["b", "a", "gone", "c"]);
    expect(movePin(["a", "b"], "a", "unpinned")).toEqual(["a", "b"]);
  });
});
