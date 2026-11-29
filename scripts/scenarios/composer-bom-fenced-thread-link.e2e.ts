/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./patchy-desktop.ts";

test(
  "A BOM-prefixed paste keeps its fenced thread link literal and chips the link after it",
  WEB,
  async ({ patchyDesktop, app, browser, screen }) => {
    const project = await patchyDesktop.project("demo");
    const linked = await patchyDesktop.thread({
      project,
      title: "Release notes",
      messages: ["Draft the notes"],
    });
    const thread = await patchyDesktop.thread({
      project,
      title: "Follow-up",
      messages: ["Start a follow-up"],
    });
    await patchyDesktop.open(thread);
    const composer = screen.getByRole("textbox");
    await composer.tap();
    await browser.evaluate((threadId: string) => {
      const environmentId = decodeURIComponent(window.location.pathname.split("/")[1]!);
      const link = `<patchy-desktop-thread://v2/${environmentId}/${threadId}>`;
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", `\uFEFF~~~\n${link}\n~~~\n${link}`);
      const editor = document.activeElement;
      if (!editor?.matches('[contenteditable="true"]')) throw new Error("Composer is not focused");
      return editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
      );
    }, linked.threadId);
    await composer.getByText("Plain text", { exact: true }).waitFor();
    await app.screenshot("pasted-bom-fence");
    await expect(composer.getByText(/^<patchy-desktop-thread:\/\/v2\//)).toBeVisible();
    await expect(composer.getByText("Release notes", { exact: true })).toBeVisible();
  },
);
