import type { RuntimeMode } from "@patchy-desktop/contracts/providerPolicy";
import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import "./patchy.css";
import { render } from "../../test/render";
import { resolveRuntimeModeOptions } from "~/components/chat/runtimeModeConfig";
import { BackgroundPermissions } from "./BackgroundPermissions";

function Picker({
  chat,
  restricted,
  noAuto,
  plan,
}: {
  chat: RuntimeMode;
  restricted?: boolean;
  noAuto?: boolean;
  plan?: boolean;
}) {
  const [choice, setChoice] = useState<RuntimeMode | null>(null);
  return (
    <BackgroundPermissions
      choice={choice}
      chat={chat}
      differentProvider
      plan={!!plan}
      options={resolveRuntimeModeOptions(
        noAuto
          ? ["approval-required", "full-access"]
          : ["approval-required", "auto", "full-access"],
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

it("shows a saved Auto choice when the provider lacks it and respects Plan", async () => {
  await using screen = await render(<Picker chat="full-access" />);
  const button = (mode: string) =>
    screen.getByRole("button", { name: "Background permissions: " + mode });
  await button("Follow chat").click();
  await page.getByRole("menuitemradio", { name: "Auto" }).click();
  await screen.rerender(<Picker chat="full-access" noAuto />);
  await button("Supervised").click();
  const saved = page.getByRole("menuitemradio", { name: "Auto Unavailable on this provider" });
  await expect.element(saved).toHaveAttribute("aria-checked", "true");
  await expect.element(saved).toHaveAttribute("aria-disabled", "true");
  await button("Supervised").click();
  await screen.rerender(<Picker chat="full-access" plan />);
  await expect.element(button("Supervised")).toBeVisible();
  await screen.rerender(<Picker chat="full-access" />);
  await expect.element(button("Auto")).toBeVisible();
});
