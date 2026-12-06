import { expect } from "e2e";

import { test, WEB } from "./patchy-desktop.ts";

test(
  "Composer arrow keys recall prompts across timeline pages",
  WEB,
  async ({ patchyDesktop, app, screen }) => {
    const project = await patchyDesktop.project("prompt-history");
    const thread = await patchyDesktop.thread({
      project,
      title: "Prompt history",
      messages: ["Start"],
    });
    await patchyDesktop.open(thread);

    const composer = screen.getByTestId("composer-editor");
    const submit = screen.getByRole("button", { name: "Submit message", exact: true });
    const prompts = Array.from({ length: 12 }, (_, index) => `Prompt ${index + 1}`);
    for (const prompt of prompts) {
      await composer.fill(prompt);
      await expect(submit).toBeEnabled();
      await composer.press("Enter");
      await expect(submit).toBeDisabled();
    }

    await patchyDesktop.open(thread);
    try {
      for (const prompt of prompts.toReversed()) {
        await composer.press("ArrowUp");
        await expect(composer).toHaveText(prompt);
      }
    } finally {
      await app.screenshot("prompt-history");
    }
    for (const prompt of [...prompts.slice(1), ""]) {
      await composer.press("ArrowDown");
      await expect(composer).toHaveText(prompt);
    }
  },
);
