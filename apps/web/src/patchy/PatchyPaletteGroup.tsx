// Reuse the sidebar list. Tier 1 pages only join the palette once the person types.
// Enter opens a patch full-window, Cmd/Ctrl+Enter opens it beside the conversation.
import { useGT } from "gt-react";
import type { PatchyPatch } from "@patchy-desktop/contracts/patchy";
import { LayoutGridIcon, SquarePenIcon, SquarePlusIcon } from "lucide-react";

import {
  type CommandPaletteActionItem,
  type CommandPaletteGroup,
  ITEM_ICON_CLASS,
} from "~/components/CommandPalette.logic";

import { useOpenPatchyPage } from "./openPatchyPage";
import { PatchMark } from "./PatchyMark";
import { requestNewPatch } from "./PatchyNewPatchDialog";
import { usePatchyPatches, usePatchyStatus, useToolComputer } from "./patchyState";
import { useStartPatchyChat } from "./startPatchyChat";

const PATCHY_PALETTE_GROUP = "patchy";

export function usePatchyPaletteGroup(query: string): CommandPaletteGroup | null {
  const gt = useGT();
  const computer = useToolComputer();
  const status = usePatchyStatus(computer);
  const patches = usePatchyPatches(computer).data?.patches ?? [];
  const openPage = useOpenPatchyPage();
  const startChat = useStartPatchyChat();
  if (status?.connected !== true) return null;
  const typing = query.trim().length > 0;

  const patchItem = (patch: PatchyPatch): CommandPaletteActionItem => ({
    kind: "action",
    value: `patchy:patch:${patch.id}`,
    title: patch.title,
    searchTerms: [patch.title, patch.name, patch.description, patch.owner],
    icon: <PatchMark patch={patch} size={18} />,
    titleTrailingContent: (
      <span className="ms-auto shrink-0 ps-3 text-muted-foreground/70 text-xs">{patch.owner}</span>
    ),
    run: async () => openPage(patch.address),
    runAlternate: async () => openPage(patch.address, { besideChat: true }),
  });

  const items: Array<CommandPaletteActionItem> = [
    {
      kind: "action",
      value: "patchy:new-chat",
      title: gt`New chat`,
      searchTerms: ["new chat", "conversation", "ask"],
      icon: <SquarePenIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        startChat();
      },
    },
    {
      kind: "action",
      value: "patchy:new-patch",
      title: gt`New patch…`,
      searchTitle: gt`New patch`,
      searchTerms: ["new patch", "build", "tool", "create"],
      icon: <SquarePlusIcon className={ITEM_ICON_CLASS} />,
      run: async () => requestNewPatch(),
    },
    ...patches.filter((patch) => patch.tier >= 2).map(patchItem),
    ...(status?.homeUrl
      ? [
          {
            kind: "action" as const,
            value: "patchy:all-patches",
            title: gt`All patches`,
            searchTerms: ["all patches", "home", "portal", "tools", "pages"],
            icon: <LayoutGridIcon className={ITEM_ICON_CLASS} />,
            run: async () => openPage(status.homeUrl!),
            runAlternate: async () => openPage(status.homeUrl!, { besideChat: true }),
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
