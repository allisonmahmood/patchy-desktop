// Patchy prototype: Patchy's group in the command palette, ahead of the base app's groups. With an empty
// query: New chat, New patch…, the company's tools (tier 2) and All patches; pages (tier 1) join
// once the person types. A patch matches by name, description or owner. Enter opens it beside the
// conversation (full-window when none is open); the palette's primary modifier with Enter opens it
// full-window. The patches are the list the sidebar already fetched.
import type { PatchyPatch } from "@patchy-desktop/contracts";
import { LayoutGridIcon, SquarePenIcon, SquarePlusIcon } from "lucide-react";

import {
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  ITEM_ICON_CLASS,
} from "~/components/CommandPalette.logic";

import { useOpenPatchyPage } from "./openPatchyPage";
import { PatchMark } from "./PatchyMark";
import { requestNewPatch } from "./PatchyNewPatchDialog";
import { usePatchyPatches, usePatchyStatus } from "./patchyState";
import { useStartPatchyChat } from "./startPatchyChat";

export const PATCHY_PALETTE_GROUP = "patchy";

export function usePatchyPaletteGroup(query: string): CommandPaletteGroup | null {
  const status = usePatchyStatus();
  const patches = usePatchyPatches().data?.patches ?? [];
  const openPage = useOpenPatchyPage();
  const startChat = useStartPatchyChat();
  if (status?.connected !== true) return null;
  const typing = query.trim().length > 0;

  const patchItem = (patch: PatchyPatch): CommandPaletteActionItem => ({
    kind: "action",
    value: `patchy:patch:${patch.id}`,
    title: patch.title,
    searchTerms: [patch.title, patch.name, patch.description, patch.owner],
    icon: <PatchMark name={patch.name} />,
    titleTrailingContent: (
      <span className="ms-auto shrink-0 ps-3 text-muted-foreground/70 text-xs">{patch.owner}</span>
    ),
    run: async () => openPage(patch.address),
    runAlternate: async () => openPage(patch.address, { fullWindow: true }),
  });

  const items: Array<CommandPaletteActionItem> = [
    {
      kind: "action",
      value: "patchy:new-chat",
      title: "New chat",
      searchTerms: ["new chat", "conversation", "ask"],
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        startChat();
      },
    },
    {
      kind: "action",
      value: "patchy:new-patch",
      title: "New patch…",
      searchTitle: "New patch",
      searchTerms: ["new patch", "build", "tool", "create"],
      icon: <SquarePlusIcon className={ITEM_ICON_CLASS} />,
      run: async () => requestNewPatch(),
    },
    ...patches.filter((patch) => patch.tier >= 2).map(patchItem),
    ...(status.homeUrl
      ? [
          {
            kind: "action" as const,
            value: "patchy:all-patches",
            title: "All patches",
            searchTerms: ["all patches", "home", "portal", "tools", "pages"],
            icon: <LayoutGridIcon className={ITEM_ICON_CLASS} />,
            run: async () => openPage(status.homeUrl!),
            runAlternate: async () => openPage(status.homeUrl!, { fullWindow: true }),
          },
        ]
      : []),
    ...(typing ? patches.filter((patch) => patch.tier < 2).map(patchItem) : []),
  ];
  return { value: PATCHY_PALETTE_GROUP, label: "Patchy", items };
}

/** Patchy's group first; recent conversations right after it, then the base app's actions. */
export function withPatchyPaletteGroup(
  patchyGroup: CommandPaletteGroup | null,
  rootGroups: ReadonlyArray<CommandPaletteGroup>,
): Array<CommandPaletteGroup> {
  if (patchyGroup === null) return [...rootGroups];
  return [
    patchyGroup,
    ...rootGroups.filter((group) => group.value === "recent-threads"),
    ...rootGroups.filter((group) => group.value !== "recent-threads"),
  ];
}
