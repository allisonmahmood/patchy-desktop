import type { RuntimeMode } from "@patchy-desktop/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "./patchy.css";
import { render } from "../../test/render";
import { resolveRuntimeModeOptions } from "~/components/chat/runtimeModeConfig";
import { BackgroundPermissions } from "./BackgroundPermissions";

function Picker({ chat, restricted }: { chat: RuntimeMode; restricted?: boolean }) {
  const [choice, setChoice] = useState<RuntimeMode | null>(null);
  return (
    <BackgroundPermissions
      choice={choice}
      chat={chat}
      differentProvider
      plan={false}
      options={resolveRuntimeModeOptions(
        ["approval-required", "auto", "full-access"],
        undefined,
        undefined,
        restricted ? [{ mode: "auto", reason: "project-settings" }] : [],
      )}
      disabled={false}
      onChange={setChoice}
    />
  );
}

it("lets jobs use Auto, reflects a narrower chat, and can follow chat again", async () => {
  await using screen = await render(<Picker chat="full-access" />);
  const button = (mode: string) =>
    screen.getByRole("button", { name: "Background permissions: " + mode });
  const choice = (name: string) => page.getByRole("menuitemradio", { name });
  await button("Follow chat").click();
  await choice("Auto").click();
  await expect.element(button("Auto")).toBeVisible();
  await screen.rerender(<Picker chat="full-access" restricted />);
  await button("Supervised").click();
  await expect
    .element(choice("Auto This project's Claude settings turn auto mode off."))
    .toHaveAttribute("aria-disabled", "true");
  await button("Supervised").click();
  await screen.rerender(<Picker chat="approval-required" />);
  await button("Supervised").click();
  await expect
    .element(choice("Full access Limited by chat"))
    .toHaveAttribute("aria-disabled", "true");
  await expect.element(choice("Auto Limited by chat")).toHaveAttribute("aria-checked", "true");
  await choice("Follow chat Supervised").click();
  await expect.element(button("Follow chat")).toBeVisible();
  await screen.rerender(<Picker chat="auto" />);
  await button("Supervised").click();
  await expect.element(choice("Auto Limited by chat")).toHaveAttribute("aria-disabled", "true");
});
