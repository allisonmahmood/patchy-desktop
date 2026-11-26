import { expect } from "e2e";

import { test, WEB } from "./patchy-desktop.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ patchyDesktop, app, screen }) => {
    const project = await patchyDesktop.project("demo");
    const thread = await patchyDesktop.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await patchyDesktop.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
