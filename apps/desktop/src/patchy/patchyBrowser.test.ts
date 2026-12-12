import { describe, expect, it } from "vite-plus/test";

import { patchyBrowserCommand } from "./patchyBrowser.ts";

describe("the browser a link opens in", () => {
  it("is a run's own command only when it names one by absolute path", () => {
    expect(patchyBrowserCommand("/tmp/run/open-browser.sh")).toBe("/tmp/run/open-browser.sh");
    expect(patchyBrowserCommand("  /tmp/run/open-browser.sh  ")).toBe("/tmp/run/open-browser.sh");
    for (const value of [undefined, "", "  ", "open-browser.sh", "./open-browser.sh"]) {
      expect(patchyBrowserCommand(value)).toBeUndefined();
    }
  });
});
