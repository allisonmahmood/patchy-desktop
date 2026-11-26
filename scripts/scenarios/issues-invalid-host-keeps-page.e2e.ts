import { expect } from "e2e";

import { test, WEB } from "./patchy-desktop.ts";

test(
  "An invalid host filter keeps the Issues page open",
  WEB,
  async ({ patchyDesktop, app, browser }) => {
    await patchyDesktop.project("demo");
    await patchyDesktop.open("/issues?host=true");

    await app.screenshot("issues-invalid-host");
    await expect(browser.locator("h1")).toHaveText("Issues");
  },
);
