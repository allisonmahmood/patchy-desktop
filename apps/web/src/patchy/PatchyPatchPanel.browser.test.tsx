import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "./patchy.css";
import { render } from "../../test/render";
import { SidebarProvider } from "~/components/ui/sidebar";
import { ToastProvider } from "~/components/ui/toast";
import { PatchyPatchPanel } from "./PatchyPatchPanel";

const account = "sidebar-test";
const cleanup = { [Symbol.dispose]: () => localStorage.removeItem("patchy:sidebar:" + account) };

const patches = [
  "War Room",
  "Website Redesign",
  "Sales",
  "Roadmap",
  "Design",
  "Launch",
  "Pipeline",
  "Inbox",
  "Expenses",
  "Support",
  "Notes",
].map((title, i): PatchyPatch => ({
  id: title,
  title,
  name: title.toLowerCase(),
  address: "https://example.test/" + i,
  tier: title === "Notes" ? 1 : 2,
  description: "",
  owner: "Alex",
}));

function panel(account: string, onOpen = vi.fn(), catalog = patches) {
  return (
    <SidebarProvider>
      <ToastProvider>
        <div
          data-app-sidebar=""
          className="flex flex-col justify-end bg-sidebar text-sidebar-foreground"
          style={{ width: 250, height: 540 }}
        >
          <PatchyPatchPanel
            account={account}
            patches={catalog}
            unopened={new Set()}
            homeUrl="https://example.test"
            openUrl={undefined}
            onOpen={onOpen}
            onRefresh={vi.fn()}
            iconAction={() => null}
          />
        </div>
      </ToastProvider>
    </SidebarProvider>
  );
}

it("keeps pinned tools and pages in order across reconnects and restores an unpinned tile with Undo", async () => {
  await page.viewport(1024, 720);
  using _preferences = cleanup;
  const open = vi.fn();
  await using screen = await render(panel(account, open));
  const button = (name: string) => screen.getByRole("button", { name, exact: true });
  await button("Pin War Room").click();
  const divider = screen.getByRole("separator", { name: "Resize patch list" });
  const before = divider.element().getAttribute("aria-valuenow");
  await button("Pages").click();
  divider.element().focus();
  await userEvent.keyboard("[ArrowUp]");
  await button("Pin Notes").click();
  await expect.element(divider).toHaveAttribute("aria-valuenow", before!);
  const pins = screen.getByRole("list", { name: "Pinned patches" });
  await expect.element(pins.getByRole("button", { name: "Notes", exact: true })).toBeVisible();
  await expect.element(button("Pin Notes")).not.toBeInTheDocument();
  await button("Notes").click();
  expect(open).toHaveBeenCalledWith(patches.at(-1)?.address);
  button("War Room").element().focus();
  await userEvent.keyboard("[Space]");
  await expect.element(button("War Room")).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("[ArrowRight]");
  await userEvent.keyboard("[Space]");
  await expect.poll(() => pins.element().querySelector("button")?.ariaLabel).toBe("Notes");
  await button("Collapse patch list").click();
  await screen.rerender(panel("other"));
  await expect.element(pins).not.toBeInTheDocument();
  await screen.rerender(panel(account, open, patches.slice(1)));
  await expect.element(button("War Room")).not.toBeInTheDocument();
  await screen.rerender(panel(account, open));
  await expect.element(button("Expand patch list")).toBeVisible();
  await expect.element(button("War Room")).toBeVisible();
  await button("Notes").hover();
  await button("Unpin Notes").click();
  await expect.element(button("Notes")).not.toBeInTheDocument();
  await button("Expand patch list").click();
  await expect.element(screen.getByRole("list", { name: "Tools" })).toBeVisible();
  await page.getByRole("button", { name: "Undo" }).click();
  await expect.poll(() => pins.element().querySelector("button")?.ariaLabel).toBe("Notes");
});

it("wraps pins without horizontal overflow and remembers the resized list after remounting", async () => {
  await page.viewport(1024, 720);
  using _preferences = cleanup;
  let saved: string | null;
  {
    await using screen = await render(panel(account));
    for (const patch of patches.slice(0, 7)) {
      await screen.getByRole("button", { name: "Pin " + patch.title, exact: true }).click();
    }
    const grid = screen.getByRole("list", { name: "Pinned patches" }).element();
    expect(grid.scrollWidth).toBe(grid.clientWidth);
    expect(grid.firstElementChild!.getBoundingClientRect().top).toBeLessThan(
      grid.lastElementChild!.getBoundingClientRect().top,
    );
    const tile = (name: string) => screen.getByRole("button", { name, exact: true });
    await tile("War Room").hover();
    await commands.pointerDown();
    await tile("Website Redesign").hover();
    await tile("Sales").hover();
    await commands.pointerUp();
    await expect.poll(() => grid.querySelector("button")?.ariaLabel).toBe("Website Redesign");
    const divider = screen.getByRole("separator", { name: "Resize patch list" });
    const before = Number(divider.element().getAttribute("aria-valuenow"));
    await divider.hover();
    await commands.pointerDown();
    await tile("Website Redesign").hover();
    await commands.pointerUp();
    saved = divider.element().getAttribute("aria-valuenow");
    expect(Number(saved)).toBeLessThan(before);
    expect(Number(saved)).toBeGreaterThan(0);
  }
  await using screen = await render(panel(account));
  const divider = screen.getByRole("separator", { name: "Resize patch list" });
  await expect.element(divider).toHaveAttribute("aria-valuenow", saved!);
  const restored = screen.getByRole("list", { name: "Pinned patches" }).element();
  expect(restored.querySelector("button")?.ariaLabel).toBe("Website Redesign");
});
