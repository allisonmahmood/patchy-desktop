import { assert, describe, it } from "vite-plus/test";

import { PATCHY_DESKTOP_PIERRE_ICONS } from "./pierre-icons";

describe("Pierre file icons", () => {
  it("ships every custom icon referenced by the extended resolver", () => {
    const customIconNames = new Set(
      [
        ...Object.values(PATCHY_DESKTOP_PIERRE_ICONS.byFileName),
        ...Object.values(PATCHY_DESKTOP_PIERRE_ICONS.byFileExtension),
      ].filter((name) => name.startsWith("patchy-desktop-")),
    );
    for (const iconName of customIconNames) {
      assert.include(PATCHY_DESKTOP_PIERRE_ICONS.spriteSheet, `id="${iconName}"`);
    }
  });
});
